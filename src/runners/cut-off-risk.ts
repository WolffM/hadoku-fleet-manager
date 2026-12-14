/**
 * CUT-OFF RISK — a placement onto a node where the job is expected to run into
 * its own `timeout-minutes` (fleet-manager#77). SHADOW: recorded on the
 * dispatch decision and logged, acted on by nothing ({@link CUT_OFF_ENFORCED}).
 *
 * WHY. The slow-tier hold waits as long as running on the slow node would
 * cost, then spills (`placement-refusal.ts`). That trade is right when
 * slowness costs only time. hadoku-dataplatform's `pytest (n/3)` shards run
 * ~600 s on the other claws and 1,260 s to past 1,500 s on claw-5, under a
 * 25-minute `timeout-minutes`: claw-5 took the shard twice after the ~16-min
 * hold (12-06 08:41, 12-08 23:34) and was cut off at 1,502 s both times. A
 * spill there costs the whole run, and no wait makes it worth it.
 *
 * THE CAP IS LEARNED, never read from a workflow. GitHub ends a timed-out job
 * `cancelled`, at its cap, after every success of the kind; a superseded run
 * also ends `cancelled`, but early. So a kind's cap is at least its longest
 * cancel past every success, and at least its longest success: the larger of
 * the two. A kind with no cancel past every success has no learned cap and is
 * never judged here.
 *
 * THE MARGIN (0.8) IS FITTED ON ONE CASE, which is why this is shadow.
 * Replayed over job-history 08-17..12-14 (31,884 runs, each judged on the 14
 * days before it), the rule refused exactly one run at 0.8: the 12-08 claw-5
 * pytest cut-off. At 0.7 it also refused 15 claw-5 `hadoku_site lint` runs
 * that succeeded. Promote it only with a week of these notes read against
 * how each noted job ended.
 */
import { jobRecords, historyVersion, type JobRecord } from '../job-history-store.js';
import { jobKind, jobSplit } from '../lib/job-kind.js';
import { isAnyProofRunnerName } from '../lib/jit-naming.js';
import { nodeOf } from './census.js';
import type { CutOffNote } from './decision-log-types.js';
import type { SpeedModel } from './speed-tier.js';

/** Shadow: recorded, never acted on. Flipping this is the next stage, with its counts. */
export const CUT_OFF_ENFORCED = false;
/** Expected duration at or past this share of the learned cap is a cut-off risk. */
export const CUT_OFF_MARGIN = 0.8;
/** Successes on other claws before "the others' median" means anything. */
export const CUT_OFF_MIN_OTHERS = 3;
/** The speed model's window: the evidence it judges by expires with it. */
export const CUT_OFF_WINDOW_DAYS = 14;

const CLAW = /^claw-\d+$/;

/** The speed model's kind: shards of one split fold, other splits do not. */
const kindKey = (repo: string, name: string): string =>
	`${repo}\u0000${jobKind(name)}\u0000${jobSplit(name)}`;

export interface KindCap {
	capSec: number;
	/** Cancels past every success: the runs the cap is learned from. */
	cuts: number;
	/** node -> success runSec, every node. */
	successes: Map<string, number[]>;
}

function median(xs: readonly number[]): number {
	const s = [...xs].sort((a, b) => a - b);
	const n = s.length;
	return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

/** PURE. Every kind with a learned cap, from the window's runs. */
export function kindCaps(
	records: readonly Readonly<JobRecord>[],
	nodes: readonly string[],
	sinceMs: number
): Map<string, KindCap> {
	const ok = new Map<string, Map<string, number[]>>();
	const cancelled = new Map<string, number[]>();
	for (const r of records) {
		if (r.probe || typeof r.runSec !== 'number' || !Number.isFinite(r.runSec)) continue;
		if (!(Date.parse(r.startedAt) >= sinceMs) || isAnyProofRunnerName(r.runner ?? '')) continue;
		const kk = kindKey(r.repo, r.name);
		if (r.conclusion === 'success') {
			let byNode = ok.get(kk);
			if (!byNode) ok.set(kk, (byNode = new Map<string, number[]>()));
			const node = nodeOf(r.runner, nodes);
			const xs = byNode.get(node);
			if (xs) xs.push(r.runSec);
			else byNode.set(node, [r.runSec]);
		} else if (r.conclusion === 'cancelled') {
			const xs = cancelled.get(kk);
			if (xs) xs.push(r.runSec);
			else cancelled.set(kk, [r.runSec]);
		}
	}
	const out = new Map<string, KindCap>();
	for (const [kk, byNode] of ok) {
		const maxOk = Math.max(...[...byNode.values()].flat());
		const cuts = (cancelled.get(kk) ?? []).filter((s) => s > maxOk);
		if (cuts.length)
			out.set(kk, { capSec: Math.max(maxOk, ...cuts), cuts: cuts.length, successes: byNode });
	}
	return out;
}

/**
 * PURE. The note for placing `repo`'s `jobName` on `node`, or null when the
 * kind has no learned cap, too few successes elsewhere, no speed estimate for
 * this node, or an expected duration under {@link CUT_OFF_MARGIN} of the cap.
 *
 * Expected = the other claws' median + `expectedExtraSec`, the same two
 * numbers the slow-tier hold already reads, so the shadow judges the placement
 * on the estimate the dispatcher used to make it.
 */
export function cutOffNote(
	caps: ReadonlyMap<string, KindCap>,
	model: SpeedModel | undefined,
	node: string,
	repo: string,
	jobName: string
): CutOffNote | null {
	const kind = caps.get(kindKey(repo, jobName));
	if (!kind || !model) return null;
	const others = [...kind.successes]
		.filter(([n]) => n !== node && CLAW.test(n))
		.flatMap(([, xs]) => xs);
	if (others.length < CUT_OFF_MIN_OTHERS) return null;
	const extra = model.expectedExtraSec(node, repo, jobName);
	if (extra === null) return null;
	const expectedSec = Math.round(median(others) + extra);
	if (expectedSec < CUT_OFF_MARGIN * kind.capSec) return null;
	return {
		enforced: CUT_OFF_ENFORCED,
		expectedSec,
		capSec: Math.round(kind.capSec),
		why:
			`${repo} ${jobName} expected ~${expectedSec}s on ${node}, ` +
			`${Math.round((100 * expectedSec) / kind.capSec)}% of its learned cut-off ` +
			`${Math.round(kind.capSec)}s (${kind.cuts} run(s) cancelled past every success)`,
	};
}

/** The live caps, rebuilt when job-history changes or the minute turns. */
export class LiveCutOffs {
	private key = '';
	private caps = new Map<string, KindCap>();

	constructor(private readonly read: () => readonly Readonly<JobRecord>[] = jobRecords) {}

	refresh(nodes: readonly string[], nowMs: number): ReadonlyMap<string, KindCap> {
		const key = `${historyVersion()}|${Math.floor(nowMs / 60_000)}|${nodes.join(',')}`;
		if (key !== this.key) {
			this.caps = kindCaps(this.read(), nodes, nowMs - CUT_OFF_WINDOW_DAYS * 86_400_000);
			this.key = key;
		}
		return this.caps;
	}
}

export const liveCutOffs = new LiveCutOffs();
