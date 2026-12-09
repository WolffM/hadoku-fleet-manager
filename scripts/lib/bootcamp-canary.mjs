/**
 * `fleet bootcamp --prove`'s workload canary — split out of
 * scripts/bootcamp.mjs (wave 5p lane D) so the CLI stays under the 800-line
 * ceiling. Takes the CLI's flags and run-scoped state through `ctx`; never
 * imports the CLI.
 */
import process from 'node:process';
import { canaryPlan, OWN_DRAIN_REASON_PREFIX } from './proof-drain.mjs';
import { DRAIN_TIMEOUT_MS, busyCount, waitUntilDrained } from './drain-wait.mjs';
import { createLiveDeps } from './refresh-cycle-live.mjs';
import { spawnJsonToFile } from './spawn-json.mjs';
import { capability } from '../../dist/lib/capability-registry.js';
import {
	WORKLOAD_PROOF_DUE_DAYS,
	workloadGatedCapabilities,
} from '../../dist/lib/workload-gate.js';
import { readProof } from '../../dist/lib/measured-proof.js';
import { stateDir } from '../../dist/lib/fleet-paths.js';
import { qualifiesForCanary } from './toolchain-floor.mjs';
import { TRIAL_RUNS } from '../../dist/runners/label-trial.js';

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
 * One `fleet prove-job` run on a node this run has drained and waited out.
 * `trial`: measured only, never `$proof` (lib/bootcamp-trial.mjs).
 */
async function proveOnce(ctx, name, id, trial) {
	// STDOUT TO A FILE, NEVER A PIPE (F6, #33): `fleet prove-job`'s `evidence`
	// and `findings` arrays are long enough that the old `execFileSync` pipe
	// capture here measurably lost data on a large doc (reproduced: a plain
	// 1,000,000-byte child write landed as 146,176 through a pipe, intact
	// through a file). `spawnJsonToFile` also drops the throw/catch dance:
	// `prove-job.mjs` exits non-zero for everything but a pass and ALWAYS
	// prints its one JSON document first, and parseable stdout wins over the
	// exit code regardless of how the child ended.
	const run = await spawnJsonToFile(
		process.execPath,
		[
			ctx.PROVE_JOB_SCRIPT,
			'--node',
			name,
			'--capability',
			id,
			'--json',
			'--under-own-drain',
			// A trial run measures; it never writes `$proof` (lib/bootcamp-trial.mjs).
			...(trial ? ['--no-record'] : []),
		],
		{
			timeoutMs: Math.max(1, Math.min(CANARY_TIMEOUT_MS, ctx.deadline.ms - Date.now())),
			onChild: (child) => ctx.stop.track(child),
		}
	);
	const doc = run.doc;
	if (doc === null) {
		return {
			node: name,
			capability: id,
			status: 'error',
			reason: `fleet prove-job did not produce JSON: ${run.why}`,
		};
	}
	// An inconclusive canary (it never ran on the node) recorded nothing and
	// is NOT a fail — see `proofConclusive` in src/runners/prove-job.ts.
	if (doc.proofInconclusive) {
		return {
			node: name,
			capability: id,
			status: 'inconclusive',
			runId: doc.runId ?? null,
			reason: doc.proofInconclusive,
		};
	}
	const verdict = doc.proofRecord?.verdict ?? (doc.ok ? 'pass' : 'fail');
	return {
		node: name,
		capability: id,
		status: verdict,
		runId: doc.runId ?? null,
		why: doc.proofRecord?.why ?? doc.findings?.map((f) => f.message).join('; ') ?? null,
	};
}

/**
 * `fleet bootcamp --prove`'s node/capability attempt: drain, wait for
 * quiet, run the REAL canary through `fleet prove-job` (which records
 * `$proof` itself — see that script's own header), undrain on every path.
 *
 * SHELLS OUT rather than calling `proveJob` in-process, the same way
 * `refresh-cycle.mjs`'s `drainCli` and `benchmark-fleet.mjs`'s cadence already
 * shell out to `drain-node.mjs`: `scripts/prove-job.mjs` already owns the
 * mint/dispatch/teardown orchestration, the in-process host install it needs,
 * and the `$proof` write — reimplementing that here would be a second,
 * untested copy of all three.
 *
 * `runs` canaries in a row under that one drain (1 for a proof), stopping at
 * the first that is not a pass. Always an array of outcomes.
 */
async function runCanary(ctx, name, id, { trial = false, runs = 1 } = {}) {
	const live = createLiveDeps();
	let alreadyDrained;
	try {
		alreadyDrained = await live.isDrained(name);
	} catch {
		alreadyDrained = null;
	}
	let busy;
	try {
		busy = busyCount(name);
	} catch {
		busy = null;
	}
	// Busy is a reason to drain and wait, never to skip — see lib/proof-drain.mjs.
	const plan = canaryPlan({ alreadyDrained, busy });
	if (plan.action === 'skip') {
		return [{ node: name, capability: id, status: 'skipped', reason: plan.reason }];
	}
	let drained;
	try {
		drained = live.drain(name, {
			kind: 'training',
			reason: `${OWN_DRAIN_REASON_PREFIX} ${id} ${trial ? 'trial run' : 'workload canary'}`,
		});
	} catch (e) {
		return [
			{ node: name, capability: id, status: 'deferred', reason: `drain failed: ${e.message}` },
		];
	}
	if (drained?.ok === false) {
		return [
			{
				node: name,
				capability: id,
				status: 'deferred',
				reason: `drain refused: ${drained.reason}`,
			},
		];
	}
	// A run stopped by a signal lifts this drain on its way out (#198).
	const offStop = ctx.stop.onStop(() => live.undrain(name));
	try {
		// Both waits end by the run's deadline: the drain wait leaves the proof
		// PROOF_MIN_MS, and the proof gets what is left, never past it.
		const wait = await waitUntilDrained({
			node: name,
			busy: busyCount,
			clock: { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
			timeoutMs: Math.min(DRAIN_TIMEOUT_MS, ctx.deadline.ms - Date.now() - PROOF_MIN_MS),
		});
		if (!wait.drained) {
			return [
				{
					node: name,
					capability: id,
					status: 'deferred',
					reason: `never went quiet: ${wait.reason ?? 'timed out'}`,
				},
			];
		}
		// A trial's runs go back to back under this one drain: a claw takes the
		// runs it lacks in one night, inside the history window that judges them
		// (lib/bootcamp-trial.mjs), and waits out the drain once, not per run.
		const outcomes = [];
		for (let i = 0; i < runs; i++) {
			if (i > 0 && ctx.deadline.ms - Date.now() < CANARY_MIN_MS) {
				outcomes.push({
					node: name,
					capability: id,
					status: 'postponed',
					reason: `killed at ${ctx.deadline.killAt}; the next run carries on`,
				});
				break;
			}
			const o = await proveOnce(ctx, name, id, trial);
			outcomes.push(o);
			if (o.status !== 'pass') break;
		}
		return outcomes;
	} finally {
		offStop();
		try {
			live.undrain(name);
		} catch {
			// Best effort; a drain this process could not lift expires on its own
			// (`fleet drain` is dated), and the outcome above still names what
			// happened — an undrain failure is not a reason to hide the result.
		}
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
	/** Every pair past the repo and CPU filters, with its `$proof` as read: the trial's candidates. */
	const eligible = new Map();
	for (const [name, m] of nodes) {
		const r = report[name];
		if (!r) continue; // this run could not reach it at all
		for (const id of workloadGatedCapabilities()) {
			if (!r.earned.includes(id)) continue; // tool not earned here, this run
			// A node that declines the canary's own repo (`excludeRepos`) would
			// never be routed the workload, so a proof there means nothing, and the
			// canary would drain it for nothing. claw-1/3/5 decline cardtable.
			const canaryRepo = capability(id)?.jobProof?.repo;
			if (canaryRepo && canaryRepo in (m.excludeRepos ?? {})) {
				outcomes.push({
					node: name,
					capability: id,
					status: 'skipped',
					reason: `${canaryRepo} is excluded on this node`,
				});
				continue;
			}
			if (!qualifiesForCanary(id, m)) {
				outcomes.push({
					node: name,
					capability: id,
					status: 'skipped',
					reason: `CPU floor not met for the canary (cores=${m.cores ?? 'unmeasured'})`,
				});
				continue;
			}
			// A VERDICT ABOUT THE NODE waits out `--due`: a pass is re-proved and a
			// FAIL retried on the same cadence, so a scheduled `--prove` does not
			// drain a failing node every night. Anything else (error, lost-race,
			// timeout, refused, teardown-failed) says nothing about the node and is
			// retried at once: claw-9's canary was skipped by the workflow on
			// 2026-11-07, recorded `error`, and must not then wait 25 days.
			const existing = readProof(name, id, { dir: stateDir() });
			eligible.set(`${name}\u0000${id}`, existing);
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
			due.push({ name, id, passAgeDays: existing?.verdict === 'pass' ? ageDays : null });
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
	due.sort((a, b) => (b.passAgeDays ?? -1) - (a.passAgeDays ?? -1));
	for (const { name, id, passAgeDays } of due) {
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
		outcomes.push(...(await runCanary(ctx, name, id)));
	}
	outcomes.push(...(await runTrials(ctx, eligible, due, outcomes)));
	return outcomes;
}

/**
 * THE ACTIVE TRIAL (lib/bootcamp-trial.mjs): after every due proof, each
 * claw still short of TRIAL_RUNS canary runs of a label is handed the runs it
 * lacks, back to back under one drain, the pair nearest its five first, until
 * the deadline. Depth first, never a round: the 2 h nightly fits about five
 * canaries, and one run per pair per round would take some 25 nights to give
 * each of the 26 pairs (2026-12-09) its five, past the 14-day window that
 * judges them. Only a pair whose `$proof` passes (as read, or by this run's
 * proof), and a pair stops at its first run that is not a pass: a trial counts
 * successes, and a node failing its canary is not drained again tonight.
 */
async function runTrials(ctx, eligible, due, proofOutcomes) {
	const out = [];
	if (!ctx.trials?.ok) return out;
	const queue = [];
	for (const t of ctx.trials.proof) {
		const k = `${t.node}\u0000${t.capability}`;
		if (!eligible.has(k) || t.need <= 0) continue;
		const proved = due.some((d) => d.name === t.node && d.id === t.capability)
			? proofOutcomes.find((o) => o.node === t.node && o.capability === t.capability)
			: null;
		// This run's proof IS a canary run when it passed; one that did not ends the trial tonight.
		if (proved && proved.status !== 'pass') continue;
		if (!proved && eligible.get(k)?.verdict !== 'pass') continue;
		const runs = t.runs + (proved ? 1 : 0);
		if (runs < TRIAL_RUNS) queue.push({ node: t.node, id: t.capability, runs });
	}
	queue.sort((a, b) => b.runs - a.runs);
	for (const q of queue) {
		const run = (i) => `${q.runs + i + 1}/${TRIAL_RUNS}`;
		const base = { node: q.node, capability: q.id, status: 'trial' };
		if (ctx.deadline.ms - Date.now() < CANARY_MIN_MS) {
			out.push({
				...base,
				run: run(0),
				result: 'postponed',
				reason: `killed at ${ctx.deadline.killAt}; the next run carries on`,
			});
			continue;
		}
		const got = await runCanary(ctx, q.node, q.id, { trial: true, runs: TRIAL_RUNS - q.runs });
		got.forEach((o, i) =>
			out.push({
				...base,
				run: run(i),
				result: o.status,
				runId: o.runId ?? null,
				why: o.why ?? o.reason ?? null,
			})
		);
	}
	return out;
}

/** Prints `--prove`'s outcomes and counts a finding for each non-passing one. */
export function printProveResults(ctx, proveResults) {
	const { log } = ctx;
	if (!proveResults.length) return;
	log('\n── workload canaries (--prove) ──');
	for (const p of proveResults) {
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
		} else if (p.status === 'trial') {
			// Never a finding: the trial is shadow (lib/bootcamp-trial.mjs).
			log(`   TRIAL ${p.run}: ${p.capability}@${p.node} — ${p.result}${p.why ? `: ${p.why}` : ''}`);
		} else log(`   ${p.status}: ${p.capability}@${p.node} — ${p.reason ?? p.why ?? ''}`);
	}
}
