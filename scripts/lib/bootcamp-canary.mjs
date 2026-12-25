/**
 * `fleet bootcamp --prove`'s workload canary — split out of
 * scripts/bootcamp.mjs (wave 5p lane D) so the CLI stays under the 800-line
 * ceiling. Takes the CLI's flags and run-scoped state through `ctx`; never
 * imports the CLI.
 */
import { DRAIN_TIMEOUT_MS } from './drain-wait.mjs';
import { canaryFor, canarySkip, holdsLabel } from './qualify-canary.mjs';
import { liveDeps } from './qualify-live.mjs';
import { QUALIFY_WINDOW_MINUTES } from './qualify-registry.mjs';
import { runQualification } from './qualify-runner.mjs';
import { capability } from '../../dist/lib/capability-registry.js';
import {
	settledChanges,
	WORKLOAD_PROOF_DUE_DAYS,
	workloadGatedCapabilities,
	workloadProofOf,
} from '../../dist/lib/workload-gate.js';
import { readProof, readProofsForCapability } from '../../dist/lib/measured-proof.js';
import { stateDir } from '../../dist/lib/fleet-paths.js';

/** The ceiling on one `fleet prove-job` canary, its own timeout. */
export const CANARY_TIMEOUT_MS = 45 * 60_000;

/**
 * The least time before the deadline a canary is STARTED with (#198). The 2026-12-03 avx2
 * and jdk21 canaries took 3-32 min each from drain to undrain; one started
 * with less than this would most likely be cut short by the deadline, which
 * records a finding and proves nothing.
 */
export const CANARY_MIN_MS = 20 * 60_000;

/** Of a canary's remaining time, what the drain wait leaves for the proof itself. */
const PROOF_MIN_MS = 10 * 60_000;

/** What the run still does after its last canary: the report and the `$capabilities` write. */
export const KILL_MARGIN_MS = 5 * 60_000;

/**
 * The prove pass's deadline from the caller's kill time (`HADOKU_KILL_AT_MS`,
 * epoch ms), or none. `{ ms, killAt }`: `ms` is when the last canary must be
 * done, `killAt` the kill time itself, for the wording. Unset, empty or not a
 * time: `{ ms: Infinity, killAt: null }`, the pass unbounded as before.
 *
 * @param {string|undefined} raw
 */
export function deadlineOf(raw) {
	const killAt = raw === undefined || raw === '' ? NaN : Number(raw);
	if (!Number.isFinite(killAt) || killAt <= 0) return { ms: Infinity, killAt: null };
	return { ms: killAt - KILL_MARGIN_MS, killAt: new Date(killAt).toISOString() };
}

/**
 * One window's answer as this pass's outcome. The statuses are a contract:
 * mgmt-api's `ci:bootcamp` counts fail, error, inconclusive and deferred.
 *
 * @param {{ status: string, reason: string|null, results: object[], undrainFailed?: string }} out
 */
export function outcomeOf(node, id, out) {
	const o = (status, rest) => ({
		node,
		capability: id,
		status,
		...rest,
		...(out.undrainFailed ? { undrainFailed: out.undrainFailed } : {}),
	});
	if (out.status === 'refused') return o('skipped', { reason: out.reason });
	const r = out.results[0];
	// The window never opened: the drain was refused, or the node never went quiet.
	if (out.status !== 'ran') return o('deferred', { reason: out.reason });
	const run = { runId: r.metrics.runId ?? null };
	if (r.status === 'skipped') return o('skipped', { reason: r.reason });
	if (r.status === 'could-not-look')
		return o(r.metrics.outcome ?? 'error', { ...run, reason: r.reason });
	return o(r.status, { ...run, why: r.reason });
}

/**
 * One due canary: the catalogue's own test (qualify-canary.mjs) in a window of
 * its own, inside the run's deadline. The drain wait leaves the proof
 * PROOF_MIN_MS, and the proof gets what is left, never past it.
 */
async function runCanary(ctx, name, machine, id) {
	const leftMs = () => ctx.deadline.ms - Date.now();
	const state = { held: null };
	const deps = liveDeps({
		waitMs: () => Math.min(DRAIN_TIMEOUT_MS, leftMs() - PROOF_MIN_MS),
		scriptMs: () => Math.min(CANARY_TIMEOUT_MS, leftMs()),
		onChild: (child) => ctx.stop.track(child),
	});
	// A run stopped by a signal lifts this drain on its way out (#198).
	const offStop = ctx.stop.onStop(() => state.held && deps.undrain(state.held));
	try {
		const out = await runQualification({
			node: name,
			machine,
			manifest: ctx.manifest,
			tests: [canaryFor(id)],
			windowMinutes: QUALIFY_WINDOW_MINUTES,
			earned: ctx.report[name].earned,
			log: ctx.log,
			state,
			deps,
		});
		return outcomeOf(name, id, out);
	} finally {
		offStop();
	}
}

/**
 * Every (node, capability) this run's fresh `earned` set makes a CANDIDATE
 * for a workload canary, skipping anything the CPU pre-filter or an
 * already-fresh pass rules out. Returns one outcome per candidate; empty,
 * always, when `--prove` was not given.
 */
export async function proveWorkloads(ctx) {
	if (!ctx.PROVE) return [];
	const { nodes, report, DUE_DAYS } = ctx;
	const outcomes = [];
	const due = [];
	for (const [name, m] of nodes) {
		const r = report[name];
		if (!r) continue; // this run could not reach it at all
		for (const id of workloadGatedCapabilities()) {
			if (!holdsLabel(capability(id), m, r.earned)) continue;
			const skip = canarySkip(id, m, ctx.manifest);
			if (skip) {
				outcomes.push({ node: name, capability: id, status: 'skipped', reason: skip });
				continue;
			}
			// A VERDICT ABOUT THE NODE waits out `--due`: a pass is re-proved and a
			// FAIL retried on the same cadence, so a scheduled `--prove` does not
			// drain a failing node every night. Anything else (error, lost-race,
			// timeout, refused, teardown-failed) says nothing about the node and is
			// retried at once: claw-9's canary was skipped by the workflow on
			// 2026-11-07, recorded `error`, and must not then wait 25 days.
			const existing = readProof(name, id, { dir: stateDir() });
			const ageDays = existing ? (Date.now() - Date.parse(existing.at)) / 86_400_000 : NaN;
			if (existing && (existing.verdict === 'pass' || existing.verdict === 'fail')) {
				if (Number.isFinite(ageDays) && ageDays <= DUE_DAYS) {
					outcomes.push({
						node: name,
						capability: id,
						status: 'not-due',
						reason: `last ${existing.verdict} ${existing.at} (${ageDays.toFixed(1)}/${DUE_DAYS}d)`,
					});
					continue;
				}
			}
			due.push({
				name,
				machine: m,
				id,
				passAgeDays: existing?.verdict === 'pass' ? ageDays : null,
			});
		}
	}
	// MOST URGENT FIRST, AND NONE PAST THE CALLER'S KILL (#198). A new
	// workload-gated label (avx2, 2026-12-02) made its proof due on every node
	// at once: seven serial canaries ran past the window and the caller's kill.
	// So a pass nearest its expiry goes first, then everything else in fleet
	// order, and a canary starts only with CANARY_MIN_MS left before the
	// deadline (`deadlineOf`). The rest are postponed to the next run, which
	// starts them first if they are then the most urgent. A postponed proof is
	// a finding only when its pass lapses before the next nightly run could
	// renew it.
	// A shadow proof gates nothing, so it takes only the time the enforced ones leave.
	const quiet = (d) => (workloadProofOf(capability(d.id))?.budget?.shadow ? 1 : 0);
	due.sort((a, b) => quiet(a) - quiet(b) || (b.passAgeDays ?? -1) - (a.passAgeDays ?? -1));
	for (const { name, machine, id, passAgeDays } of due) {
		const leftMs = ctx.deadline.ms - Date.now();
		if (leftMs < CANARY_MIN_MS) {
			outcomes.push({
				node: name,
				capability: id,
				status: 'postponed',
				reason:
					`killed at ${ctx.deadline.killAt} (HADOKU_KILL_AT_MS): ` +
					`${Math.max(0, Math.round(leftMs / 60_000))} min left after the run's own ` +
					`${KILL_MARGIN_MS / 60_000}, a canary starts with ${CANARY_MIN_MS / 60_000}; ` +
					'proved on a later run',
				lapsing: passAgeDays !== null && passAgeDays >= WORKLOAD_PROOF_DUE_DAYS - 1,
			});
			continue;
		}
		outcomes.push(await runCanary(ctx, name, machine, id));
	}
	return outcomes.map(shadowed);
}

/**
 * A SHADOW proof's outcome (`JobProofBudget.shadow`) is reported and never a
 * finding: `fail` becomes `shadow-fail`, and so on. Neither `printProveResults`
 * nor mgmt-api's `ci:bootcamp` (which counts fail, error, inconclusive and
 * deferred) treats a `shadow-` status as one, and a lapsing pass of a proof
 * that gates nothing does not page either.
 */
const SHADOWED = new Set(['fail', 'error', 'inconclusive', 'deferred', 'postponed']);
export function shadowed(o) {
	if (!workloadProofOf(capability(o.capability))?.budget?.shadow || !SHADOWED.has(o.status))
		return o;
	return { ...o, status: `shadow-${o.status}`, lapsing: false };
}

/** Prints `--prove`'s outcomes and counts a finding for each non-passing one. */
export function printProveResults(ctx, proveResults) {
	const { log } = ctx;
	if (!proveResults.length) return;
	log('\n── workload canaries (--prove) ──');
	for (const p of proveResults) {
		if (p.undrainFailed) {
			ctx.finding(
				p.node,
				'still-drained',
				`STILL DRAINED after ${p.capability}: ${p.undrainFailed}`
			);
			log(`   STILL DRAINED: ${p.node} — ${p.undrainFailed}`);
		}
		if (p.status === 'pass') log(`   PASS: ${p.capability}@${p.node} — ${p.why ?? ''}`);
		else if (p.status === 'fail') {
			ctx.finding(p.node, 'canary-fail', `${p.capability}: ${p.why ?? 'no reason given'}`);
			log(`   FAIL: ${p.capability}@${p.node} — ${p.why ?? 'no reason given'}`);
		} else if (p.status === 'error') {
			ctx.finding(p.node, 'canary-error', `${p.capability}: ${p.reason}`);
			log(`   ERROR: ${p.capability}@${p.node} — ${p.reason}`);
		} else if (p.status === 'deferred') {
			// DUE and not run: the node could not be drained or never went quiet.
			// A finding, because the label expires 30 days after its last pass
			// whether or not anyone got round to re-proving it.
			ctx.finding(
				p.node,
				'canary-deferred',
				`${p.capability}: ${p.reason}; the proof is due and was not re-run`
			);
			log(
				`   DEFERRED: ${p.capability}@${p.node} — ${p.reason}; the proof is due and was not re-run`
			);
		} else if (p.status === 'postponed') {
			// Not run: too close to the caller's kill. Said, and a finding only once the pass it
			// would renew lapses before another run could renew it.
			if (p.lapsing)
				ctx.finding(p.node, 'canary-postponed', `${p.capability}: ${p.reason}; its pass lapses`);
			log(
				`   POSTPONED: ${p.capability}@${p.node} — ${p.reason}${p.lapsing ? '; its pass lapses' : ''}`
			);
		} else if (p.status === 'inconclusive') {
			// Nothing recorded, and nothing proven: a finding, never a quiet pass.
			ctx.finding(
				p.node,
				'canary-inconclusive',
				`${p.capability}: ${p.reason} (no $proof written)`
			);
			log(`   INCONCLUSIVE: ${p.capability}@${p.node} — ${p.reason} (no $proof written)`);
		} else log(`   ${p.status}: ${p.capability}@${p.node} — ${p.reason ?? p.why ?? ''}`);
	}
}

/**
 * The recorded verdicts that change once every claw's run is counted
 * (`settledChanges`, workload-gate.ts). Shadow: said, in the log and the
 * document, and never a finding.
 */
export function settleProofs(ctx) {
	if (!ctx.PROVE) return [];
	const changes = workloadGatedCapabilities().flatMap((id) =>
		settledChanges(capability(id), readProofsForCapability(id, { dir: stateDir() }))
	);
	for (const c of changes)
		ctx.log(
			`   shadow, judged with every claw in: ${c.capability}@${c.node} ${c.recorded} -> ${c.settled} — ${c.why}`
		);
	return changes;
}
