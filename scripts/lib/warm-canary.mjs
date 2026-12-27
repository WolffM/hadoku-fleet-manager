/**
 * warm-canary — the decision half of `fleet warm-canary` (P4.5, issue #7).
 *
 * WHY THIS EXISTS
 * ---------------
 * `jit-canary.yml` proves the ephemeral dispatcher can actually SERVE A JOB,
 * because "idle" and "broken" render identically from outside for a JIT mint.
 * The warm cache has the exact same blind spot and, until issue #7, nothing
 * was watching it: every fill failed for as long as the cache existed and the
 * first anyone noticed was a tracker session reading `pm2 logs` by hand.
 *
 * UNLIKE jit-canary, THIS DOES NOT NEED A JOB
 * --------------------------------------------
 * A warm listener is a STANDING registration, so its existence is itself
 * observable without waiting for GitHub to schedule anything onto it —
 * `check-warm-canary.mjs` ssh's the eligible nodes directly and asks systemd,
 * the same question `currentWarmSlot()` (src/runners/ephemeral-exec.ts) asks
 * in-process. Reading the NODE, never mgmt-api's memory, is this repo's rule
 * for every fact in this workstream (§12.8, B9) — a canary that trusted its
 * own writer's bookkeeping could not fail.
 *
 * ELIGIBLE is the same rule the dispatcher enforces: ephemeral, not drained,
 * not the backstop, and MEASURED usable memory (the CI line: `ciCeilingMb` less the tenants'
 * `tenantMb`) whose warm
 * half holds one busy listener — a job's worth — while the other half stays
 * reserved for cold mints, AND a concurrency cap with a whole JIT slot beside
 * it — see `warmListenerSlots`/`warmCacheEligible` in src/lib/warm-eligibility.ts, imported here rather than re-typed so there is
 * exactly one implementation of the threshold to drift from.
 *
 * THE DENOMINATOR IS EVERY ELIGIBLE NODE, whatever that rule admits. If it
 * ever admits more nodes, each one is another node that must be HOLDING a
 * listener for this to pass — a newly eligible node that cannot hold one is a
 * failure, never a wider denominator for the warm ones to average into.
 *
 * This module is PURE: it takes per-node measurements already collected by
 * `check-warm-canary.mjs` (ssh + gh live) and turns them into one verdict, the
 * same split every I/O-vs-decision pair in this workstream keeps.
 */

import { ciCeilingMb, ciLineMb } from '../../dist/lib/node-resources.js';

/**
 * @typedef {object} WarmCanaryMeasurement
 * @property {string} node
 * @property {boolean} reachable
 * @property {number|null} totalMb - `free -m`'s total column, or null if unreachable.
 * @property {number} minFreeMb - the node's floor
 * @property {number} [tenantMb] - memory the node's hosting slices hold; 0 when absent
 * @property {number} jobMb - one job's worth on this node, the unit a mint and
 *   a busy listener both occupy — see `WarmEligibilityInput.jobMb`.
 * @property {string} [role] - the manifest's role; the backstop is never eligible.
 * @property {string|null} activeRepo - the repo an ACTIVE warm-* unit is
 *   currently registered for on this node, or null if none.
 */

/**
 * @typedef {object} WarmCanaryVerdict
 * @property {boolean} ok
 * @property {string|null} reason - why it failed; null when ok.
 * @property {string[]} eligible - candidate nodes with enough measured capacity.
 * @property {{node: string, repo: string}[]} warm - eligible nodes actually
 *   holding an active warm listener.
 * @property {string[]} unreachable - candidate nodes that could not be measured.
 * @property {string} [notJudged] - set, with `ok: true`, when nothing was left
 *   to judge only because the dispatcher itself set every other node aside —
 *   see NOT JUDGED below. Absent on every other verdict.
 */

/**
 * @param {WarmCanaryMeasurement[]} measurements - one entry per candidate node
 *   (ephemeral, not drained) — see check-warm-canary.mjs for how the
 *   candidate set itself is derived.
 * @param {{ warmListenerSlots: (i: { usableMb: number, jobMb: number, role?: unknown, maxConcurrent?: number | null }) => number,
 *           warmCacheEligible: (slots: number) => boolean }} fns
 *   the library functions this reuses — injected so this module never
 *   imports `dist/` directly, which would make it untestable against a
 *   checkout that has not been built.
 * @param {{ setAside?: string[] }} [opts] - nodes taken out of the candidate
 *   set BEFORE measuring because the warm cache holds no listener there by its
 *   own decision: running or marked for a heavy job, yielded to the queue, or
 *   held empty by the tick. See NOT JUDGED.
 * @returns {WarmCanaryVerdict}
 *
 * NOT JUDGED (fleet-manager#90). When every node that COULD hold a listener has
 * been set aside by the dispatcher, the candidates left over are the ones that
 * never could (claw-1/claw-3 capped at one slot, the 8 GB claws), and "none has
 * room" is read off them. It is true and it is about nothing: the warm cache did
 * what it was told on every node that matters. 2026-11-08..14: 121 runs failed
 * this way, and every one had measured only 2 or 3 of the 8 non-slow claws, so
 * 5 or 6 had been set aside. The healthy run beside them measured 4 eligible
 * (claw-4/8/9/10), the claws cardtable's Forge matrix holds. A red that meant
 * "busy" hid any real not-warm finding.
 *
 * So "nothing eligible" is `ok` with `notJudged` saying why ONLY when at least
 * one node was set aside. With nothing set aside it is still a failure: then no
 * node can EVER hold a listener, which is a fleet that lost its warm cache.
 */
export function warmCanaryVerdict(measurements, fns, { setAside = [] } = {}) {
	const { warmListenerSlots, warmCacheEligible } = fns;
	const notJudged = (why) => ({
		ok: true,
		reason: null,
		notJudged:
			`${why}; ${setAside.length} node(s) set aside by the warm cache's own decision ` +
			`(${setAside.join(', ')}) — nothing left that could hold a listener, so nothing to judge`,
		eligible: [],
		warm: [],
		unreachable: [],
	});

	if (!measurements.length) {
		if (setAside.length) return notJudged('no other candidate node');
		return {
			ok: false,
			reason:
				'no candidate node exists to check — every ephemeral node is either ' +
				'undeclared or drained, so the warm cache has nothing to prove itself against',
			eligible: [],
			warm: [],
			unreachable: [],
		};
	}

	const unreachable = measurements.filter((m) => !m.reachable).map((m) => m.node);
	const measured = measurements.filter((m) => m.reachable);

	// "I COULD NOT LOOK" MUST NEVER RENDER AS "NOTHING IS WRONG" — CLAUDE.md.
	// Every candidate refused to answer, so this run cannot vouch for anything,
	// including whether the cache is broken.
	if (!measured.length) {
		return {
			ok: false,
			reason: `could not reach any candidate node to measure its capacity: ${unreachable.join(', ')}`,
			eligible: [],
			warm: [],
			unreachable,
		};
	}

	const eligible = measured.filter(
		(m) =>
			m.totalMb !== null &&
			warmCacheEligible(
				// BOTH halves, the rule the warm tick places by. Memory alone scored
				// claw-1 and claw-3 not-warm on every run after their caps went to 1
				// (fleet-manager#79): the tick may never place a listener there.
				warmListenerSlots({
					usableMb: ciLineMb(ciCeilingMb(m, m.totalMb), m.tenantMb ?? 0),
					jobMb: m.jobMb,
					role: m.role,
					maxConcurrent: m.maxConcurrent,
				})
			)
	);

	const warm = eligible
		.filter((m) => m.activeRepo)
		.map((m) => ({ node: m.node, repo: m.activeRepo }));
	const warmNodeNames = new Set(warm.map((w) => w.node));
	const eligibleNodeNames = eligible.map((m) => m.node);

	// "I COULD NOT LOOK" MUST NEVER RENDER AS "NOTHING IS WRONG", part two — a
	// candidate that did not answer might have been eligible and warm, or
	// eligible and broken; this run cannot tell which, so it must not pass on
	// the strength of the nodes it COULD reach. Checked before the capacity and
	// per-node checks below on purpose: NO GATE MAY GET EASIER TO PASS THE
	// WORSE THE FAILURE GETS, and a node going unreachable is a strictly worse
	// failure than one that answered and was simply cold — collapsing it into
	// "one fewer candidate to satisfy" is exactly that bug in a new place.
	if (unreachable.length) {
		return {
			ok: false,
			reason:
				`${unreachable.length} candidate node(s) unreachable (${unreachable.join(', ')}) — ` +
				`cannot vouch for the cache while any candidate could not be measured`,
			eligible: eligibleNodeNames,
			warm,
			unreachable,
		};
	}

	if (!eligible.length) {
		if (setAside.length)
			return notJudged(`${measured.length} other candidate node(s) measured, none eligible`);
		return {
			ok: false,
			reason:
				`${measured.length} candidate node(s) measured, none has room for a busy warm ` +
				`listener beside the 50% mint reserve — the cache has nothing to prove itself against`,
			eligible: [],
			warm: [],
			unreachable,
		};
	}

	// PER ELIGIBLE NODE, not "at least one" — a fleet with five eligible nodes
	// and one warm listener is 80% broken, and until this changed that read as
	// `ok: true` for six hours straight (issue #17). Every node this canary can
	// vouch for as eligible must be holding a listener, or the gate says so.
	const notWarm = eligibleNodeNames.filter((n) => !warmNodeNames.has(n));
	if (notWarm.length) {
		return {
			ok: false,
			reason:
				`${notWarm.length} of ${eligible.length} eligible node(s) not holding a warm ` +
				`listener: ${notWarm.join(', ')}`,
			eligible: eligibleNodeNames,
			warm,
			unreachable,
		};
	}

	return {
		ok: true,
		reason: null,
		eligible: eligibleNodeNames,
		warm,
		unreachable,
	};
}

/**
 * Candidates the warm path will NEVER give a listener, because the speed model
 * puts them in the slow tier (wave 3w, #83: a warm listener takes work with zero
 * queue, which would bypass the spill gate, so `ephemeral-tick.ts` evicts a
 * slow node's listener and never re-fills it).
 *
 * The canary used to count such a node as eligible and then fail because it was
 * not warm: `ci:audit-gates` reported "claw-5 not holding a warm listener", which
 * is the warm path doing exactly what it was told. Like a drained node, a
 * slow-tier node is taken out of the candidate set BEFORE measuring and reported
 * beside the verdict, never silently dropped.
 *
 * `buildSpeedModel` is injected (the shipped one from `dist/`, in the script) so
 * this module never imports `dist/` and stays testable unbuilt. An empty or
 * unreadable history yields no slow node: every node then reads `unknown`, the
 * canary keeps demanding a listener on all of them, and that is the strict
 * direction, never an easier pass.
 *
 * @param {readonly object[]} records - job-history records
 * @param {readonly string[]} nodeNames - the declared node roster
 * @param {(records: readonly object[], opts: {nowMs: number, nodes: readonly string[], cpuScores?: Record<string, number|null>}) => {tierOf: (n: string) => string, describe: (n: string) => {p25: number|null}}} buildSpeedModel
 * @param {number} nowMs
 * @param {Record<string, number|null>} [cpuScores] - the benchmark scores placement rates a
 *   thin-history claw by (`speedModelScores`). Without them a claw placement holds as slow
 *   reads `unknown` here and the canary demands the listener it withholds (fleet-manager#358).
 * @returns {{node: string, p25: number|null}[]}
 */
export function slowTierCandidates(records, nodeNames, buildSpeedModel, nowMs, cpuScores = {}) {
	const model = buildSpeedModel(records, { nowMs, nodes: nodeNames, cpuScores });
	return nodeNames
		.filter((n) => model.tierOf(n) === 'slow')
		.map((n) => ({ node: n, p25: model.describe(n).p25 }));
}

/**
 * Nodes the warm cache withholds a listener from because they are RUNNING a
 * heavy-kind job right now (#102.4, `dispatch-warm-cache.ts`'s
 * `runningHeavyNow`). The canary scored them "not warm" and paged: on
 * 2026-11-02 claw-4, claw-8 and claw-9 each went red minutes after the warm
 * cache evicted their listener for a heavy job, which is that rule working.
 *
 * Judged on the SAME observation the warm cache reads: the node probe's
 * per-repo `busyRepos` and the heavy model's repo-level `isHeavyRepo`. A
 * node whose probe could not be read, or that reported no repo attribution
 * (`busyRepos: null`), stays a candidate: not knowing is never a reason to
 * stop demanding a listener.
 *
 * @param {ReadonlyMap<string, {busyRepos: ReadonlyMap<string, number> | null} | null>} probes - node -> parsed probe
 * @param {{isHeavyRepo: (repo: string) => boolean}} heavyModel
 * @returns {{node: string, repos: string[]}[]}
 */
export function heavyBusyCandidates(probes, heavyModel) {
	const out = [];
	for (const [node, probe] of probes) {
		const repos = [...(probe?.busyRepos ?? [])]
			.filter(([repo, n]) => n > 0 && heavyModel.isHeavyRepo(repo))
			.map(([repo]) => repo);
		if (repos.length) out.push({ node, repos });
	}
	return out;
}

/**
 * Nodes the warm cache is still withholding because of a HEAVY MARK: the
 * dispatcher placed or saw a heavy job there within the mark plus its refill
 * window (`heavy-marks.ts`). This is the other half of `runningHeavyNow`
 * (`dispatch-warm-cache.ts`): the probe half above sees only a Worker
 * already running, so a heavy job minted but not started, the gap between
 * two heavy shards, and the two minutes after the last one ends all scored
 * "not warm" — seven reds on 2026-11-05, every one refilled unaided.
 *
 * `marks` null (the file would not parse) excludes nothing: not knowing is
 * never a reason to stop demanding a listener.
 *
 * @param {readonly string[]} nodes - the candidates still in play
 * @param {Readonly<Record<string, number>> | null} marks
 * @param {number} nowMs
 * @param {(marks: Readonly<Record<string, number>>, node: string, nowMs: number) => number | null} withholds
 *   `heavyMarkWithholds`, injected for the same reason `warmCanaryVerdict`'s fns are
 * @returns {{node: string, markAgeSec: number}[]}
 */
export function heavyMarkedCandidates(nodes, marks, nowMs, withholds) {
	if (!marks) return [];
	const out = [];
	for (const node of nodes) {
		const age = withholds(marks, node, nowMs);
		if (age !== null) out.push({ node, markAgeSec: Math.round(age / 1000) });
	}
	return out;
}
