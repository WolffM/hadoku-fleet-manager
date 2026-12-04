/**
 * PAST THE HOUR IS NOT STUCK. What the last jobs probe said about each run
 * queued longer than `MAX_QUEUED_MS`, and when it said it (fleet-manager#208).
 *
 * A run used to be stuck by AGE alone: one hour after it started, it moved to
 * the 10-minute recovery clock and was announced as something "nothing will
 * take". A 10-shard `forge-e2e` matrix waits for six `jdk21` slots, and each
 * shard takes about 40 minutes, so it crosses the hour while its shards are
 * simply in line. Run 47277091821 crossed at 06:53Z on 2026-12-04 with four
 * shards waiting. From then on each one got one placement attempt per 10
 * minutes instead of one per pass. In the 15 days of job history to that day,
 * 599 jobs (491 jdk21, 77 cargo-bevy) were placed after their run crossed the
 * hour, and each waited 17-27 minutes past it on average.
 *
 * So the probe decides, not the clock. A past-hour run whose last probe found
 * a job some node's labels cover is QUEUED: it is probed on every pass that
 * reads its repo, like a run under the hour. Its cost while the capable nodes
 * are full is already bounded by the #117 backoff (`probe-backoff.ts`), which
 * re-probes at most every two minutes and at once when one of those nodes
 * changes. Only a run with no job waiting, or with a job no node carries the
 * labels for, is STUCK: it is re-probed every `RECOVERY_INTERVAL_MS` and
 * announced as stuck.
 *
 * Probed at once, whatever the verdict says:
 *  - a run with NO verdict. It crossed the hour since the process started, or
 *    it first appeared in the listing already past it (a `judge` job created
 *    at 07:25Z in a run started at 06:24Z). One call settles which it is.
 *  - a run a live webhook hint names. A hint means a job of the run was just
 *    queued, so the verdict is out of date by definition.
 *
 * WHO CAN TAKE A JOB is a question about LABELS and repo exclusions only, not
 * health or free slots. A down or full node is an outage or a wait, and
 * `ci:queue-health` tells those apart from a run nobody can serve: its
 * `busyPool` and `stranded` split (fleet-manager#75) failed the gate at 08:01Z
 * on 2026-12-04, seven minutes after the jdk21 claws went idle under the
 * cardtable runs. This module only decides how often the dispatcher asks.
 *
 * In memory. A restart forgets every verdict, and each past-hour run is then
 * probed once, inside the per-repo cap, to get it back.
 */
import { satisfiesLabels, type NodeState } from './placement-node-state.js';
import type { QueuedJob } from './queue-discovery.js';

export interface StrandedVerdict {
	/** The last probe found a waiting job some node's labels cover. */
	servable: boolean;
	/** When that probe ran. The recovery interval counts from here. */
	probedAtMs: number;
}

/** `repo#runId` -> the last probe's verdict, for runs past `MAX_QUEUED_MS`. */
export const strandedVerdicts = new Map<string, StrandedVerdict>();

/** Does any node carry the labels of any of these waiting jobs, and accept the repo? */
export function anyNodeCanTake(
	nodes: readonly NodeState[],
	repo: string,
	waiting: readonly Pick<QueuedJob, 'labels'>[]
): boolean {
	return waiting.some((j) =>
		nodes.some(
			(n) => !n.excludedRepos?.has(repo) && satisfiesLabels(n.labels ?? [], j.labels ?? [])
		)
	);
}

/**
 * Sort a repo's past-hour runs by what they need this pass. `queued` are probed
 * every pass. `unknown` and `hinted` are probed now, and `due` are the stuck
 * ones whose recovery interval has run out; those three share the per-repo cap.
 * `waiting` are stuck runs whose interval has not run out yet.
 */
export function sortStranded<R extends { id: number }>(
	repo: string,
	runs: readonly R[],
	opts: { nowMs: number; intervalMs: number; hintedIds: ReadonlySet<number> }
): { queued: R[]; probeNow: R[]; due: R[]; waiting: R[] } {
	const queued: R[] = [];
	const probeNow: R[] = [];
	const due: R[] = [];
	const waiting: R[] = [];
	for (const r of runs) {
		const v = strandedVerdicts.get(`${repo}#${r.id}`);
		if (v?.servable) queued.push(r);
		else if (!v || opts.hintedIds.has(r.id)) probeNow.push(r);
		else if (opts.nowMs - v.probedAtMs >= opts.intervalMs) due.push(r);
		else waiting.push(r);
	}
	return { queued, probeNow, due, waiting };
}

/**
 * Forget the verdicts of `repo`'s runs that are no longer past the hour in a
 * listing just read: they left the queue, or a re-run made them young again.
 * Only for a repo whose listing was READ; an unread one has shown nothing gone.
 */
export function pruneStrandedVerdicts(repo: string, stillStranded: ReadonlySet<number>): void {
	const prefix = `${repo}#`;
	for (const k of strandedVerdicts.keys()) {
		if (k.startsWith(prefix) && !stillStranded.has(Number(k.slice(prefix.length)))) {
			strandedVerdicts.delete(k);
		}
	}
}
