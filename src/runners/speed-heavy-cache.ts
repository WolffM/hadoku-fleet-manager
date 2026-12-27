import { statSync } from 'node:fs';

import { historyFile, jobRecords } from '../job-history-store.js';
import { logger, stateDir } from '../host.js';
import { historyRowOf } from '../job-history-index.js';
import { buildSpeedModel, type SpeedModel } from './speed-tier.js';
import { buildHeavyModel, type HeavyModel } from './heavy-model.js';
import { describeKindFailure, failingKinds } from './kind-failures.js';
import { describeHeavyHold, heavyHoldShadow } from './baseline-placement.js';
import { readNodeBaselines } from '../node-baselines-read.js';
import { readFacetFile } from '../lib/measured.js';
import { subCadence, __resetSubCadenceKeyForTesting } from '../lib/every.js';

/**
 * How often the speed model (#83, `speed-tier.ts`) rebuilds from job history.
 *
 * NOT every 15s dispatch tick — `buildSpeedModel` is pure and cheap, but the
 * tier it computes changes on the scale of days of job history, not seconds,
 * and rebuilding on every tick would mean every log line below fires 240
 * times an hour for a number that essentially never moves between them.
 * 10 minutes matches `runner-health`'s own `TICK_INTERVAL_MS` — there is no
 * sharper requirement than "once in a while", so this reuses the cadence the
 * fleet already has one of rather than inventing a second.
 */
export const SPEED_MODEL_REBUILD_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Does placement act on a claw's BENCHMARK rating (`speed-benchmark.ts`)?
 * ENFORCED since 2026-12-27 (fleet-manager#358), after two days of shadow from
 * 12-25. Every one of its 239 `[speed-tier] shadow` lines named claw-5 alone,
 * always slow at 3.33-3.49x, and no other claw. Meanwhile the history-only
 * model read claw-5 `unknown` (1 qualifying kind), which places like
 * `normal`: it held warm listeners and JIT work, and ran a 9-minute e2e suite
 * into its 20-minute limit. Set this back to false to return placement to
 * the history-only model; the rated one is still built and logged either way.
 */
export const BENCHMARK_RATING_ENFORCED = true;

let cachedSpeedModel: SpeedModel | null = null;
/** The same history with benchmark ratings filled in; rebuilt with the one above. */
let cachedRatedModel: SpeedModel | null = null;

/**
 * This cache's `subCadence` name (`lib/every.ts`, wave5m lane C). Replaces a
 * plain `speedModelBuiltMs` module `let`: the due/mark half of this gate is
 * in-memory, global and marks unconditionally the moment it is due — the
 * same shape `subCadence` already has. `cachedSpeedModel` stays a separate
 * local — `subCadence` answers only "is it due", it holds no slot for the
 * built VALUE — and the two are kept in lockstep because every call to
 * `getSpeedModel` checks and (when due) rebuilds both together, and both
 * resets below clear both. No existing cadence test pinned this gate's
 * timing before this wave; `speed-heavy-cache.test.ts` (new) does.
 */
const SPEED_MODEL_CADENCE_NAME = 'speed-heavy-cache:speed-model';

/** Test seam. Not part of the supported API. */
export function __resetSpeedModelForTesting(): void {
	cachedSpeedModel = null;
	cachedRatedModel = null;
	__resetSubCadenceKeyForTesting(SPEED_MODEL_CADENCE_NAME);
}

/**
 * node -> single-core `cpu.sha512SingleMBps` from `fleet benchmark`'s record,
 * the one CPU score every claw has. An unreadable record is SAID and rates
 * nobody; a node without a score is left out.
 */
function cpuScores(): Record<string, number | null> {
	const file = readFacetFile('benchmark', { dir: stateDir() });
	if (!file.ok) {
		logger.warn(`[speed-tier] no benchmark ratings: ${file.why}`);
		return {};
	}
	return Object.fromEntries(
		Object.entries(file.nodes).map(([node, rec]) => {
			const score = (rec.cpu as { sha512SingleMBps?: unknown } | undefined)?.sha512SingleMBps;
			return [node, typeof score === 'number' ? score : null];
		})
	);
}

/** The model with thin-history claws rated by benchmark, whatever placement acts on. */
export function getRatedSpeedModel(nowMs: number, nodeNames: readonly string[]): SpeedModel {
	const model = getSpeedModel(nowMs, nodeNames);
	return cachedRatedModel ?? model;
}

/**
 * The fleet's speed model, rebuilt from the SAME job history `jobRecords()`
 * already loads for this file's other reader (`idleSecondsByNode` above) —
 * no second parser of `~/.hadoku-mgmt/job-history.jsonl`, per the manager's
 * note on this lane.
 *
 * A MISSING OR EMPTY HISTORY MUST NEVER DISABLE SPILL AND MUST NEVER MAKE
 * EVERYTHING SLOW (§A.5). `buildSpeedModel([])` already answers both: with no
 * records, `tierOf` returns `'unknown'` for every node (never `'slow'` by
 * construction — see `speed-tier.ts`'s own tier rule), and `'unknown'` places
 * exactly like `'normal'` in `placement.ts`'s spill gate. So the EMPTY case
 * this function falls back to on an unreadable or not-yet-written history is
 * automatically the safe one; what this function adds on top is SAYING SO,
 * because a silently empty model and a silently thin-but-real one look
 * identical to a caller with no log line to tell them apart.
 *
 * `nodeNames` is the DECLARED node list — every manifest machine, not only
 * `input.ephemeral` — passed to `buildSpeedModel` as `opts.nodes` so it can
 * attribute a runner name to a node from the fleet's own roster rather than a
 * hardcoded naming convention. Without it the model attributes nothing and
 * every node reads 'unknown' — safe (spill never engages) but silently inert
 * — which is why an empty list here is its own warning below, not just a
 * quiet no-op.
 */
export function getSpeedModel(nowMs: number, nodeNames: readonly string[]): SpeedModel {
	const due = subCadence(SPEED_MODEL_CADENCE_NAME, SPEED_MODEL_REBUILD_INTERVAL_MS, nowMs);
	if (cachedSpeedModel && !due) {
		return cachedSpeedModel;
	}
	const records = jobRecords();
	if (records.length === 0) {
		// `jobRecords()` never throws and never reports WHY it is empty — that is
		// `job-history.ts`'s own concern and this file does not re-read its
		// JSONL to second-guess it (the manager's "no second reader" note). A
		// `statSync` of the path is not a second READER of the DATA — nothing
		// here parses a line of it — it only tells the log whether the file is
		// missing (a fleet with no jobs recorded yet, or a fresh process before
		// `loadHistory` ever ran) or present-but-yielding-nothing (every line
		// failed to parse, or aged out of the window), which are different
		// findings an operator would act on differently.
		let why: string;
		try {
			statSync(historyFile());
			why = 'the file exists but yielded zero usable records';
		} catch (err) {
			why =
				(err as NodeJS.ErrnoException)?.code === 'ENOENT'
					? 'no job history file yet (no jobs recorded this process)'
					: `could not stat it: ${err instanceof Error ? err.message : String(err)}`;
		}
		logger.warn(
			`[speed-tier] job history unreadable or empty — ${why}; the model holds nothing ` +
				`(every node reads 'unknown', which places exactly like 'normal' — spill stays off, ` +
				`nothing is held back)`
		);
	}
	// THE DECLARED NODE LIST MUST BE NON-EMPTY, or `buildSpeedModel` has no
	// roster to attribute a runner name against and silently returns a model
	// that is 'unknown' everywhere — safe (spill never engages) but inert, and
	// indistinguishable from a genuinely thin history unless this says so. An
	// empty list here means the caller passed `Object.keys(input.nodes)` on a
	// tick with no manifest machines at all, which `withoutBackstops`/the reaching
	// code above should already have ruled out — this is the "say why, don't
	// let it render as nothing wrong" assertion for that assumption.
	if (nodeNames.length === 0) {
		logger.warn(
			'[speed-tier] rebuilding with an EMPTY declared node list — the model will attribute ' +
				"nothing and every node reads 'unknown' (spill stays off; this is a caller bug, not a " +
				'history problem)'
		);
	}
	const opts = {
		nowMs,
		nodes: nodeNames,
		nodeOfRecord: (r: (typeof records)[number]) => historyRowOf(r, nodeNames).node,
	};
	const declared = new Set(nodeNames);
	const scores = Object.fromEntries(Object.entries(cpuScores()).filter(([n]) => declared.has(n)));
	const rated = buildSpeedModel(records, { ...opts, cpuScores: scores });
	const model = BENCHMARK_RATING_ENFORCED ? rated : buildSpeedModel(records, opts);
	const byBenchmark = nodeNames.flatMap((n) => {
		const d = rated.describe(n);
		return d.basis === 'benchmark'
			? [`${n}=${d.p50?.toFixed(2)} (${d.tier}, ${scores[n]} MB/s, ${d.kinds} kind(s) of history)`]
			: [];
	});
	if (byBenchmark.length)
		logger.info(
			`[speed-tier] ${BENCHMARK_RATING_ENFORCED ? 'rated' : 'shadow: would rate'} by benchmark: ${byBenchmark.join(', ')}`
		);
	// ONE LINE PER REBUILD naming every slow-tier node and its p25 (§A.5), AND
	// (wave 3z, #83's continuous sibling) every node's placement speed factor —
	// not per node per tick, which at a 10-minute cadence is already infrequent
	// enough that per-node lines would not flood anything, but one line keeps
	// this grep-able the same way `[dispatch]`'s summary line already is.
	const slow: string[] = [];
	const factors: string[] = [];
	for (const name of nodeNames) {
		const d = model.describe(name);
		if (d.tier === 'slow') slow.push(`${name} (p25 ${d.p25 ?? 'null'}, ${d.kinds} kind(s))`);
		// Rounded to 2 decimals — LOGGING ONLY, never the number `orderCandidates`
		// actually sorts on (that reads `speedFactor` straight off the model,
		// full precision, in `trafficNodes` below). Full float noise (e.g.
		// 0.5981372549019608) makes the live rebuild line hard to read for no
		// placement benefit.
		const f = model.factorOf?.(name);
		factors.push(`${name}=${f === null || f === undefined ? 'null' : f.toFixed(2)}`);
	}
	logger.info(
		(slow.length
			? `[speed-tier] rebuilt from ${records.length} record(s) across ${nodeNames.length} node(s): slow tier = ${slow.join(', ')}`
			: `[speed-tier] rebuilt from ${records.length} record(s) across ${nodeNames.length} node(s): no node is in the slow tier`) +
			`; factors: ${factors.join(', ')}`
	);
	// SHADOW (#129): the kinds that fail on one node far beyond their rate
	// elsewhere. Logged, acted on by nothing, until the shadow window's counts
	// are read (src/runners/kind-failures.ts).
	const failing = failingKinds(records, {
		nowMs,
		nodeOf: (r) => historyRowOf(r, nodeNames).node,
	});
	logger.info(
		`[kind-failures] shadow: ${failing.length ? failing.map(describeKindFailure).join('; ') : 'no node fails a kind beyond its rate elsewhere'}`
	);
	// SHADOW (#129): what placement would do with each node's learned range and
	// weak points (src/runners/baseline-placement.ts). Logged, acted on by
	// nothing; an unreadable store is said, never read as "nothing to hold".
	const baselines = readNodeBaselines(stateDir());
	if (!baselines.ok)
		logger.warn(`[node-baselines] shadow: could not read the store: ${baselines.reason}`);
	else {
		const heavy = getHeavyModel(nowMs);
		const holds = heavyHoldShadow(baselines.store, records, {
			nowMs,
			nodes: nodeNames,
			isHeavy: (repo, job) => heavy.isHeavy(repo, job),
			nodeOf: (r) => historyRowOf(r, nodeNames).node,
		});
		logger.info(
			`[node-baselines] shadow: ${holds.length ? `heavy jobs would be held off ${holds.map(describeHeavyHold).join('; ')}` : 'no node would hold heavy jobs off on its baseline'}`
		);
	}
	cachedSpeedModel = model;
	cachedRatedModel = rated;
	return model;
}

let cachedHeavyModel: HeavyModel | null = null;

/**
 * This cache's `subCadence` name — see `SPEED_MODEL_CADENCE_NAME` above for
 * why it is a SEPARATE name (not shared with the speed model): the two
 * caches already reset independently in existing tests
 * (`__resetSpeedModelForTesting` without `__resetHeavyModelForTesting` in
 * `warm-cache.test.ts`), and `subCadence`'s shared map would make one gate's
 * reset leak into the other's if they used the same key.
 */
const HEAVY_MODEL_CADENCE_NAME = 'speed-heavy-cache:heavy-model';

/** Test seam. Not part of the supported API. */
export function __resetHeavyModelForTesting(): void {
	cachedHeavyModel = null;
	__resetSubCadenceKeyForTesting(HEAVY_MODEL_CADENCE_NAME);
}

/**
 * The fleet's heavy-kind model (#102), rebuilt from the SAME job history
 * `jobRecords()` already loads for `getSpeedModel`'s reader just above — no
 * second parser of `~/.hadoku-mgmt/job-history.jsonl`.
 *
 * CACHED ON THE SAME CADENCE AS THE SPEED MODEL (`SPEED_MODEL_REBUILD_INTERVAL_MS`):
 * which (repo, job) kinds run long changes on the scale of days of job
 * history, not seconds, and rebuilding every 15s dispatch tick would cost a
 * fresh pass over the whole window for a number that essentially never moves
 * between them.
 *
 * A MISSING OR EMPTY HISTORY MUST NEVER MAKE A JOB READ AS HEAVY. `buildHeavyModel([])`
 * already answers that: with no records, `isHeavy`/`isHeavyRepo` return `false`
 * for everything, which is the safe default documented on `HeavyModel` itself.
 */
export function getHeavyModel(nowMs: number): HeavyModel {
	const due = subCadence(HEAVY_MODEL_CADENCE_NAME, SPEED_MODEL_REBUILD_INTERVAL_MS, nowMs);
	if (cachedHeavyModel && !due) {
		return cachedHeavyModel;
	}
	const records = jobRecords();
	const model = buildHeavyModel(records);
	cachedHeavyModel = model;
	return model;
}
