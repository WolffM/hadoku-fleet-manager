#!/usr/bin/env node
/**
 * check-warm-canary — proves the warm cache of one can actually HOLD a
 * listener, the way `jit-canary.yml` proves the ephemeral dispatcher can
 * actually mint one (P4.5, issue #7).
 *
 * WHY THIS EXISTS
 * ---------------
 * The warm cache had never filled a single slot for as long as it existed
 * (issue #7): every fill failed, on every eligible node, every minute, and
 * nothing noticed until a tracker session read `pm2 logs` by hand. On an idle
 * fleet a healthy cache and a broken one look identical from outside — no
 * fills either way — which is exactly the ambiguity `jit-canary.yml` exists to
 * remove for the JIT path. This is that guarantee for the warm path.
 *
 * WHY THIS DOES NOT NEED A JOB, UNLIKE jit-canary
 * ------------------------------------------------
 * `jit-canary` forces a job onto a `jit-canary`-labelled runner because a JIT
 * mint has no other observable trace until GitHub schedules something onto
 * it. A warm listener is the opposite: it is a STANDING registration, so its
 * existence is itself observable without waiting for traffic. This script
 * ssh's every ELIGIBLE candidate node directly and asks systemd whether an
 * active `warm-*` unit is running — the same question `currentWarmSlot()`
 * (src/runners/ephemeral-exec.ts) asks in-process on every tick. Reading the
 * NODE, never mgmt-api's own bookkeeping, is this repo's rule for every fact
 * in this workstream (§12.8, B9): a verifier that trusted its own writer's
 * memory could not fail.
 *
 * ELIGIBLE is the dispatcher's own rule, reused rather than re-typed:
 * ephemeral, not drained, not the backstop, not running a heavy-kind job
 * (#102.4, read with the fleet's own probe, or placed there within the
 * dispatcher's heavy mark and its refill, `heavy-marks.ts`: the mark only sets
 * a node aside, never vouches that one is warm), and MEASURED usable memory whose warm
 * half holds one busy listener (a job's worth, `jobReserve`'s node answer)
 * beside the 50% mint reserve, and a concurrency cap with a whole JIT slot
 * left beside it — `warmListenerSlots`/`warmCacheEligible`, the rule the warm
 * tick places by, are imported from the BUILT package (`dist/lib/warm-eligibility.js`), the same
 * pattern `fleet-exec.mjs` already uses for `isLocalNode`, so there is exactly
 * one implementation of the threshold to drift from.
 *
 * WIRING (cross-repo, out of scope for this checkout)
 * -----------------------------------------------------
 * `jit-canary` is wired into hadoku_site's own `.github/workflows/` and its
 * `ci:audit-gates` GATES table lives in that repo's `audit-gates.ts`.
 * MIGRATED (wave 5f lane B): `ci:audit-gates` now runs this one with `--json`
 * and judges it by the `GateDoc` below rather than a regex over
 * stdout+stderr — see `src/lib/job-registry.ts`'s `coversSubs` entry
 * (`contract: 'json'`) and `scripts/lib/json-contract.mjs`'s derivation of
 * `JSON_CONTRACT` from it. `audit-gates.ts` falls back to the old
 * exit-code+evidence rule when stdout is not a `GateDoc` (an older
 * fleet-manager), so the two repos can land in either order.
 *
 * @guards src/runners/ephemeral.ts
 */
import process from 'node:process';

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isBackstopNode } from '../dist/lib/node-role.js';
import { loadManifest, runOnSync, selectMachines } from './lib/fleet-exec.mjs';
import { stateDir } from '../dist/lib/fleet-paths.js';
import { createEmitter } from './lib/emit.mjs';
import { buildGateDoc } from './lib/gate-doc.mjs';
import {
	warmCanaryVerdict,
	slowTierCandidates,
	heavyBusyCandidates,
	heavyMarkedCandidates,
} from './lib/warm-canary.mjs';
import { deferralFor, deferralNote, readDrains } from './lib/expected-down.mjs';
import { knownDownNodes, knownDownNote } from './lib/known-down.mjs';
// The BUILT copy, deliberately — see the header note above and
// scripts/lib/fleet-exec.mjs's own note on importing isLocalNode the same way.
// unitMemoryMaxMb/jobReserve from lib/job-reserve.js, warmCacheEligible/
// warmListenerSlots from lib/warm-eligibility.js, and warmRunnerName from
// lib/jit-naming.js — not runners/ephemeral.js (wave clean-2 lane C, cut
// (iii) layer debt): this file is observation, ephemeral.ts is
// ci-scheduling, and observation may not import a ci-scheduling file
// directly. All three source modules are config, the stratum below every
// domain; ephemeral.ts re-exports the exact same names unchanged.
import { unitMemoryMaxMb, jobReserve } from '../dist/lib/job-reserve.js';
import {
	ciCeilingMb,
	nodeFloorMb,
	takeTier1Min,
	tier1HeldMb,
	TIER1_MIN_PROBE,
} from '../dist/lib/node-resources.js';
import { warmCacheEligible, warmListenerSlots } from '../dist/lib/warm-eligibility.js';
import { warmRunnerName } from '../dist/lib/jit-naming.js';
import { readHostingDoc, sharedMbOn } from '../dist/runners/hosting-record.js';
import { buildSpeedModel } from '../dist/runners/speed-tier.js';
import { speedModelScores } from '../dist/runners/speed-benchmark-scores.js';
import { buildHeavyModel } from '../dist/runners/heavy-model.js';
import { PROBE_CMD, parseProbe } from '../dist/lib/node-probe.js';
import {
	readHeavyMarks,
	heavyMarkWithholds,
	HEAVY_MARKS_FILE,
} from '../dist/runners/heavy-marks.js';
import {
	readWarmYields,
	warmYieldWithholds,
	WARM_YIELDS_FILE,
} from '../dist/runners/warm-yields.js';
import { readWarmHolds, warmHoldWithholds, WARM_HOLDS_FILE } from '../dist/runners/warm-holds.js';

const JSON_OUT = process.argv.includes('--json');
const out = createEmitter({ argv: process.argv });

if (process.argv.includes('--help') || process.argv.includes('-h')) {
	out.log('fleet warm-canary — proves the warm cache of one can hold a listener');
	out.log('');
	out.log('  --json    machine-readable verdict');
	out.log('');
	out.log("ssh's every eligible ephemeral, non-drained node (same rule the dispatcher");
	out.log('enforces) and asks systemd whether an active warm-* unit is registered there.');
	out.log('Fails if no candidate node exists, none could be reached, none has enough');
	out.log('measured capacity, or none is actually holding a listener.');
	process.exit(0);
}

/**
 * The persisted job history, for the speed model. A missing file or an
 * unparsable line yields fewer records, never an error: with less history no
 * node reads as slow, so the canary keeps demanding a listener on every
 * candidate (the strict direction).
 */
function readJobHistory() {
	const path = join(stateDir(), 'job-history.jsonl');
	if (!existsSync(path)) return [];
	const records = [];
	for (const line of readFileSync(path, 'utf8').split('\n')) {
		const t = line.trim();
		if (!t) continue;
		try {
			records.push(JSON.parse(t));
		} catch {
			// a truncated final line costs one record, by the writer's design
		}
	}
	return records;
}

/** Shared hosting slices: the warm tick plans around installed memory less each one. */
const HOSTING_DOC = readHostingDoc(stateDir());

function measure(node, m) {
	const minFreeMb = nodeFloorMb(m);
	// The verdict plans inside the CI line, below the tenants' slices and
	// Garage's guarantee, as the warm tick does; the per-unit cap below does
	// not, as the minter's does not.
	let tenantMb = sharedMbOn(HOSTING_DOC, node);
	const unmeasured = {
		node,
		reachable: false,
		totalMb: null,
		minFreeMb,
		tenantMb,
		jobMb: 0,
		role: m.role,
		maxConcurrent: m.maxConcurrent,
	};
	const mem = runOnSync(node, `free -m | awk '/^Mem:/{print $2}'; ${TIER1_MIN_PROBE}`, {
		as: 'admin',
	});
	if (!mem.ok) return { ...unmeasured, activeRepo: null };
	const { rest, holds } = takeTier1Min(mem.stdout);
	tenantMb += tier1HeldMb(holds);
	const totalMb = Number(rest.trim());
	if (!Number.isFinite(totalMb) || totalMb <= 0) return { ...unmeasured, activeRepo: null };
	// A MINT's worth, derived exactly as the warm tick derives it — see the
	// eligibility call in dispatchWarmCache.
	const jobMb = jobReserve({
		nodeJobP95Mb: m.jobP95Mb,
		capMb: unitMemoryMaxMb({
			requestedMb: m.slice?.unitMaxMb,
			sliceCeilingMb: ciCeilingMb(m, totalMb),
		}),
	}).mb;

	// The marker `warm-provision.sh` writes at mint time — see currentWarmSlot()
	// in src/runners/ephemeral-exec.ts for the same read, in-process.
	const marker = runOnSync(node, 'f="$HOME/.hadoku/warm/repo"; [ -f "$f" ] && cat "$f" || true', {
		as: 'ci',
	});
	const repo = marker.ok ? marker.stdout.trim() : '';
	let activeRepo = null;
	if (repo) {
		const unit = warmRunnerName(node, repo);
		const active = runOnSync(
			node,
			`XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user is-active ${unit} 2>/dev/null || true`,
			{ as: 'ci' }
		);
		// A marker with no live unit behind it is STALE, not evidence of a warm
		// listener — same rule currentWarmSlot() applies in-process.
		if (active.ok && active.stdout.trim().startsWith('active')) activeRepo = repo;
	}
	return {
		node,
		reachable: true,
		totalMb,
		minFreeMb,
		tenantMb,
		jobMb,
		role: m.role,
		maxConcurrent: m.maxConcurrent,
		activeRepo,
	};
}

function main() {
	const manifest = loadManifest();
	/**
	 * THE BACKSTOP IS NOT A CANDIDATE, BY ROLE — not by happening to lack a key.
	 *
	 * The warm cache is general capacity, and the backstop is not: it is minted
	 * for per job only when it is the right home, so it never holds a warm
	 * listener. It declares no `ephemeral` key today, but one manifest edit
	 * should not be all that stands between this and a sweep that measures it.
	 * Every backstop is listed in `skippedByRole` so the skip is said out loud.
	 */
	const selected = selectMachines(manifest, {
		where: (m) => m.ephemeral === true && !isBackstopNode(m),
	});
	const skippedByRole = selectMachines(manifest, { where: isBackstopNode }).map(([node]) => ({
		node,
		role: 'backstop',
		why: 'the emergency backstop is minted for on demand and never holds a warm listener',
	}));

	/**
	 * A node drained for maintenance cannot hold a warm listener BY DESIGN — the
	 * dispatcher it mirrors (`ephemeral-tick.ts`'s `drainedNodes` set, consumed
	 * by `ephemeral.ts`'s eligibility refusal) excludes EVERY drained node,
	 * ANY `kind`, with NO age limit. Candidacy here has to match that exactly,
	 * not `deferralFor`'s narrower rule: a `training` drain is reachable,
	 * eligible by measured memory, and — correctly, by the dispatcher's own
	 * design — holds no listener, so measuring it and feeding that into
	 * `warmCanaryVerdict`'s per-node check produces "N of M eligible node(s)
	 * not holding a warm listener" for a node that was never going to hold one.
	 * That is a false `@here` with the wrong reason, the opposite of what this
	 * lane exists to fix.
	 *
	 * This still replaced a raw read of `fleet-drain.json` — one of the six
	 * duplicate readers `lib/expected-down.mjs`'s header names — with the
	 * canonical `readDrains()`, which is the real fix: one fewer place this
	 * file re-opens that JSON by hand. The exclusion RULE itself (any row,
	 * any kind, any age) was correct all along; what changed is only which
	 * function reads the file. `deferralFor` is used purely for the PRINTED
	 * reason below — kind and age are worth saying even when they are not
	 * what decided candidacy.
	 */
	const drains = readDrains();
	const hasDrainRow = (name) => Boolean(drains?.[name]);
	const drainedCandidates = selected.filter(([name]) => hasDrainRow(name));
	// Already paged as down by runner-health's own offline alert (observed,
	// never a declaration — see lib/known-down.mjs). Checked only for a
	// candidate that is not already drained, so the two never double-count one
	// machine. Excluded from candidacy the same way a drained or slow-tier
	// node is: there is no point ssh'ing a box runner-health has already
	// announced offline.
	const _knownDown = knownDownNodes();
	const knownDownCandidates = selected.filter(
		([name]) => !hasDrainRow(name) && _knownDown.has(name)
	);
	const isKnownDown = (name) => _knownDown.has(name);
	// The slow tier never holds a warm listener (#83); see slowTierCandidates.
	const history = readJobHistory();
	const slowTier = slowTierCandidates(
		history,
		Object.keys(manifest.machines ?? {}),
		buildSpeedModel,
		Date.now(),
		speedModelScores(stateDir())
	);
	const isSlow = (name) => slowTier.some((s) => s.node === name);
	const notDrainedOrSlow = selected.filter(
		([name]) => !hasDrainRow(name) && !isSlow(name) && !isKnownDown(name)
	);
	// A node RUNNING a heavy-kind job holds no listener by design (#102.4): the
	// warm cache evicts it and withholds the refill. Read with the fleet's own
	// probe, as `ci` like the fast loop, so this judges the observation the warm
	// cache acted on. See heavyBusyCandidates for why an unread probe stays in.
	const probes = new Map(
		notDrainedOrSlow.map(([name]) => {
			const r = runOnSync(name, PROBE_CMD, { as: 'ci' });
			return [name, r.ok ? parseProbe(r.stdout) : null];
		})
	);
	const heavyBusy = heavyBusyCandidates(probes, buildHeavyModel(history));
	const isHeavyBusy = (name) => heavyBusy.some((h) => h.node === name);
	// The other half of the warm cache's heavy rule: the dispatcher's mark,
	// which covers what the probe cannot see yet (see heavyMarkedCandidates).
	const heavyMarks = readHeavyMarks(stateDir());
	const heavyMarked = heavyMarkedCandidates(
		notDrainedOrSlow.map(([name]) => name).filter((name) => !isHeavyBusy(name)),
		heavyMarks,
		Date.now(),
		heavyMarkWithholds
	);
	const isHeavyMarked = (name) => heavyMarked.some((h) => h.node === name);
	// A node whose listener YIELDED its slot to the queue (warm-yield) holds none
	// by design until the queue for it drains, plus its refill window. The same
	// shape as the heavy mark: the dispatcher's own record, on disk.
	const warmYields = readWarmYields(stateDir());
	const yielded = heavyMarkedCandidates(
		notDrainedOrSlow
			.map(([name]) => name)
			.filter((name) => !isHeavyBusy(name) && !isHeavyMarked(name)),
		warmYields,
		Date.now(),
		warmYieldWithholds
	).map((h) => ({ node: h.node, yieldedAgoSec: h.markAgeSec }));
	const isYielded = (name) => yielded.some((h) => h.node === name);
	// A node the warm tick ITSELF held empty for a heavy job or a drain, within
	// its refill window (`warm-holds.ts`, fleet-manager#79): this process sees
	// the job already ended or the drain already lifted at :00, while the tick
	// has not yet come round to refill. The tick's own word, on disk.
	const warmHolds = readWarmHolds(stateDir());
	const heldByTick = heavyMarkedCandidates(
		notDrainedOrSlow
			.map(([name]) => name)
			.filter((name) => !isHeavyBusy(name) && !isHeavyMarked(name) && !isYielded(name)),
		warmHolds,
		Date.now(),
		warmHoldWithholds
	).map((h) => ({ node: h.node, reason: warmHolds?.[h.node]?.reason, heldAgoSec: h.markAgeSec }));
	const isHeldByTick = (name) => heldByTick.some((h) => h.node === name);
	const active = notDrainedOrSlow.filter(
		([name]) =>
			!isHeavyBusy(name) && !isHeavyMarked(name) && !isYielded(name) && !isHeldByTick(name)
	);

	const measurements = active.map(([name, m]) => measure(name, m));
	const setAside = [
		...heavyBusy.map((h) => h.node),
		...heavyMarked.map((h) => h.node),
		...yielded.map((h) => h.node),
		...heldByTick.map((h) => h.node),
	];
	const verdict = warmCanaryVerdict(
		measurements,
		{ warmListenerSlots, warmCacheEligible },
		{ setAside }
	);
	const drained = drainedCandidates.map(([name]) => name);

	if (JSON_OUT) {
		// GateDoc (wave 5f lane B). `unreachable` is "I could not look" — never
		// folded into a per-node finding, and it BLOCKS judging the rest: a
		// candidate that did not answer might have been warm or broken, so the
		// eligible ones are not scored for "not warm" while any are unreachable
		// (same reasoning warmCanaryVerdict itself already applies to `ok`).
		const unreadable = verdict.unreachable.map((node) => ({
			node,
			why: 'could not reach this node to measure warm-cache capacity',
		}));
		const findings = [];
		if (!verdict.unreachable.length) {
			for (const node of verdict.eligible) {
				if (!verdict.warm.some((w) => w.node === node)) {
					findings.push({
						node,
						kind: 'not-warm',
						reason: `${node} is eligible for a warm listener but is not holding one`,
					});
				}
			}
		}
		// A whole-fleet refusal with no single node to blame (no candidate
		// exists at all, or none is eligible) still needs ONE finding — a
		// GateDoc with ok:false and both arrays empty says nothing to a reader.
		if (!verdict.ok && !findings.length && !unreadable.length) {
			findings.push({ node: null, kind: 'warm-canary-refused', reason: verdict.reason });
		}
		// Alongside the verdict, never inside `eligible`: a node this run chose not
		// to look at is not a node it measured and found wanting.
		out.emit({
			...verdict,
			skippedByRole,
			drained,
			// ADDITIVE (wave gates1 lane A): already paged down by runner-health's
			// own per-node offline alert, not a candidate here at all — see
			// lib/known-down.mjs.
			knownDown: knownDownCandidates.map(([name]) => _knownDown.get(name)),
			slowTier,
			heavyBusy,
			heavyMarked,
			heavyMarksUnreadable: heavyMarks === null,
			yielded,
			warmYieldsUnreadable: warmYields === null,
			heldByTick,
			warmHoldsUnreadable: warmHolds === null,
			...buildGateDoc({
				findings,
				unreadable,
				ok: verdict.ok,
				why: verdict.ok ? undefined : verdict.reason,
			}),
		});
	} else if (verdict.ok) {
		for (const s of skippedByRole) out.log(`  · ${s.node} [skipped: backstop] — ${s.why}`);
		for (const [name] of drainedCandidates)
			out.log(`  · ${deferralNote(name, deferralFor(name, drains))} — not probed`);
		for (const [name] of knownDownCandidates)
			out.log(`  · ${knownDownNote(_knownDown.get(name))} — not probed`);
		for (const s of slowTier)
			out.log(
				`  · ${s.node} [slow tier, p25 ${s.p25}] — never holds a warm listener (#83), not probed`
			);
		for (const h of heavyBusy)
			out.log(
				`  · ${h.node} [running heavy: ${h.repos.join(', ')}] — the warm cache withholds its listener (#102.4), not scored`
			);
		for (const h of heavyMarked)
			out.log(
				`  · ${h.node} [heavy job placed or seen ${h.markAgeSec}s ago] — the warm cache withholds its listener until the mark lapses and it refills, not scored`
			);
		for (const y of yielded)
			out.log(
				`  · ${y.node} [yielded its warm slot to the queue ${y.yieldedAgoSec}s ago] — refilled once the queue for it drains, not scored`
			);
		for (const h of heldByTick)
			out.log(
				`  · ${h.node} [warm tick held it empty (${h.reason}) ${h.heldAgoSec}s ago] — not yet due a refill, not scored`
			);
		if (warmHolds === null)
			out.log(
				`  · ${WARM_HOLDS_FILE} would not parse — every node scored as if the tick held none`
			);
		if (warmYields === null)
			out.log(`  · ${WARM_YIELDS_FILE} would not parse — every node scored as if none had yielded`);
		if (heavyMarks === null)
			out.log(
				`  · ${HEAVY_MARKS_FILE} would not parse — every node scored as if no heavy job had been placed`
			);
		if (verdict.notJudged) out.log(`  · not judged: ${verdict.notJudged}`);
		out.log(
			`✓ warm cache canary: ${verdict.warm.map((w) => `${w.node} (${w.repo})`).join(', ')} ` +
				`— ${verdict.eligible.length} eligible node(s) checked` +
				(verdict.unreachable.length ? `, ${verdict.unreachable.join(', ')} unreachable` : '') +
				(skippedByRole.length ? `, ${skippedByRole.length} backstop(s) skipped by role` : '')
		);
	} else {
		for (const s of skippedByRole) console.error(`  · ${s.node} [skipped: backstop] — ${s.why}`);
		for (const [name] of drainedCandidates)
			console.error(`  · ${deferralNote(name, deferralFor(name, drains))} — not probed`);
		for (const [name] of knownDownCandidates)
			console.error(`  · ${knownDownNote(_knownDown.get(name))} — not probed`);
		for (const s of slowTier)
			console.error(
				`  · ${s.node} [slow tier, p25 ${s.p25}] — never holds a warm listener (#83), not probed`
			);
		for (const h of heavyBusy)
			console.error(
				`  · ${h.node} [running heavy: ${h.repos.join(', ')}] — the warm cache withholds its listener (#102.4), not scored`
			);
		for (const h of heavyMarked)
			console.error(
				`  · ${h.node} [heavy job placed or seen ${h.markAgeSec}s ago] — the warm cache withholds its listener until the mark lapses and it refills, not scored`
			);
		for (const y of yielded)
			console.error(
				`  · ${y.node} [yielded its warm slot to the queue ${y.yieldedAgoSec}s ago] — refilled once the queue for it drains, not scored`
			);
		for (const h of heldByTick)
			console.error(
				`  · ${h.node} [warm tick held it empty (${h.reason}) ${h.heldAgoSec}s ago] — not yet due a refill, not scored`
			);
		if (warmHolds === null)
			console.error(
				`  · ${WARM_HOLDS_FILE} would not parse — every node scored as if the tick held none`
			);
		if (warmYields === null)
			console.error(
				`  · ${WARM_YIELDS_FILE} would not parse — every node scored as if none had yielded`
			);
		if (heavyMarks === null)
			console.error(
				`  · ${HEAVY_MARKS_FILE} would not parse — every node scored as if no heavy job had been placed`
			);
		console.error(`✗ warm cache canary: ${verdict.reason}`);
	}
	process.exit(verdict.ok ? 0 : 1);
}

main();
