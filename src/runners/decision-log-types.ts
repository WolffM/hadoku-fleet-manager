/**
 * THE DECISION RECORD'S SHAPE — one row of {@link DecisionRecord} and the
 * pieces it is built from. Pure data: no sink, no dedup, no I/O. Split out
 * of `decision-log.ts` (wave shrink-1 lane B, 800-line ceiling) so the types
 * every writer and reader agrees on sit apart from the logic that decides
 * when to write and where. `decision-log.ts` re-exports every name here
 * under its original path.
 */

export const DECISION_SCHEMA = 1;

export type DecisionPath = 'jit' | 'warm';

export type DecisionKind =
	| 'placed'
	| 'reserved'
	| 'unplaceable'
	| 'held'
	| 'in-flight'
	| 'fork'
	| 'warm-assigned'
	| 'warm-listener'
	/** A slot actually given to the queue: one row per yield, and only that. */
	| 'warm-yield'
	/** A yield the warm tick would not carry out (listener busy or unconfirmed). */
	| 'warm-yield-refused'
	/**
	 * A yielded slot kept empty (refill-suppressed) or handed back (refill); a
	 * fill or rotate held off a node a job waits for (fill-/rotate-suppressed).
	 */
	| 'warm-refill'
	/**
	 * A waiting job of a run GitHub's `?status=` listing omitted, found in the
	 * unfiltered listing instead (`unfiltered-queue.ts`). One row per job when
	 * it is found; the placement that follows is its own row.
	 */
	| 'listing-gap';

/** What one node looked like to the walk at the moment of the decision. */
export interface NodeFigures {
	node: string;
	/** `jobsRunning` — the walk's own ranking number. */
	busy: number;
	max: number;
	/** Live JIT units charged here, this pass's earlier placements included. */
	units: number;
	standing: number;
	warmBusy: number;
	warmHeld: number;
	freeMb: number;
	requiredMb: number;
	minFreeMb: number;
	heavyJobs: number;
	runningHeavy: boolean;
	warmRepo: string | null;
	healthy: boolean;
	drained: boolean;
	/** `null` when the node carries no schedulability verdict. */
	schedulable: boolean | null;
}

export interface DecisionRule {
	/** The winner's index in `candidates`: how many nodes were asked first. */
	position: number;
	/**
	 * The node right behind the winner, and the walk term that put it behind.
	 * `key` is `placement.ts`'s `WalkKey` widened to `string` (erased either way).
	 */
	rankedOver: { node: string; key: string } | null;
	viaAffinity: boolean;
	/** The affinity term changed the node (the counterfactual walk differed). */
	affinityMoved: boolean;
	busyAtChoice: number | null;
	/** This job's place in the pass's own order (age, band, single-node first). */
	passIndex: number | null;
}

/**
 * The winner was cooling when the job was placed on it (`node-cooldown.ts`,
 * #103). `enforced: false` is the shadow stage: the placement went ahead,
 * and this row is what the cooldown WOULD have refused.
 */
export interface CooldownNote {
	enforced: boolean;
	streak: number;
	until: string;
	why: string;
}

/**
 * The winner is expected to run this job into its own `timeout-minutes`
 * (`cut-off-risk.ts`, fleet-manager#77). `enforced: false` is the shadow
 * stage: the placement went ahead, and this row is what the rule WOULD have
 * refused.
 */
export interface CutOffNote {
	enforced: boolean;
	expectedSec: number;
	capSec: number;
	why: string;
}

export interface DecisionRecord {
	v: typeof DECISION_SCHEMA;
	at: string;
	path: DecisionPath;
	kind: DecisionKind;
	repo: string;
	runId: number | null;
	/** job-history's `jobId`: the join key. Null only on `warm-listener` rows. */
	jobId: number | null;
	jobName: string | null;
	labels: string[];
	event: string | null;
	/** The queue age the hold gates read; null when it could not be established. */
	queuedSec: number | null;
	heavy: boolean | null;
	/** The tick's baseline order (`orderCandidates`) — what `baseline-order` means. */
	order: string[];
	/** Every node the walk asked, in the order it asked. */
	candidates: string[];
	refused: { node: string; reason: string; holdSec?: number }[];
	winner: string | null;
	rule: DecisionRule | null;
	/** `placed` only: whether the mint that followed worked. */
	outcome: 'minted' | 'mint-failed' | null;
	/** The runner name minted, or the warm listener that took the job. */
	runner: string | null;
	error: string | null;
	/** A skip's reason, or a warm-listener decision's. */
	reason: string | null;
	/**
	 * `warm-listener`: fill, keep, rotate, idle, locked, withheld, never-warm.
	 * `warm-yield`: yield. `warm-yield-refused`: yield-refused.
	 * `warm-refill`: refill-suppressed, refill, fill-suppressed, rotate-suppressed.
	 */
	action: string | null;
	capacity: NodeFigures[];
	/**
	 * A short hash of `placementFingerprint` for this job's labels — what the
	 * probe backoff compares. Equal hashes across rows mean the nodes that could
	 * take the job had not changed.
	 */
	fingerprint: string | null;
	/** Additive (#103): present only on a placement onto a cooling node. */
	cooldown?: CooldownNote;
	/** Additive (#77): present only on a placement expected to hit the job's cap. */
	cutOff?: CutOffNote;
}
