/**
 * BURN-IN ON THE SLOW TIER (fleet-manager#205, hadoku_site#720): one run of
 * each job a day on a node the speed model rates slow, so a new test can earn
 * its pass there before it is allowed to fail main.
 *
 * hadoku_site's test store keeps a new test out of main's verdict until it has
 * passed n runs in a row, one of them on a slow node. It reads "slow" from the
 * run itself: `HOST_PACE_CLASS`, which the mint writes from this same speed
 * model (`host-pace.ts`), so the store never holds a copy of the judgement.
 * Without this, placement holds every job off the slow tier (#83's spill gate,
 * #8's per-kind hold) and a slow pass almost never happens: over 11-25..12-03
 * claw-5 ran 8 of the store's suites, and requiring the pass left 10,521 tests
 * in burn-in against 4,534 without it.
 *
 * The rule, per queued job (repo, job name):
 *
 * - The job posts its tests to the store (`reportsTests`, read from its
 *   workflow by `fleet reconcile` beside its time limit). No other job earns
 *   anything on a slow node, so no other job is sent there.
 * - The job has not run on a slow-tier node in the last
 *   {@link BURN_IN_SLOW_EVERY_HOURS} (job history), and was not sent there in
 *   the last {@link BURN_IN_SLOW_RETRY_HOURS}.
 * - Some slow-tier node can take it: healthy, not drained, the repo not
 *   excluded there (claw-5 excludes cardtable, so cardtable never comes here),
 *   carrying the job's labels.
 * - That node is expected to finish it inside its own `timeout-minutes` with
 *   room to spare ({@link BURN_IN_SLOW_LIMIT_SHARE}). A job the node cannot
 *   finish is no pass, only a red run. A job the model cannot estimate there
 *   is not sent: an unknown is not a fit.
 *
 * Such a job ranks that node first and is not held off it by the slow-tier or
 * per-kind holds. Every refusal that is about capacity, memory, health or
 * labels still applies, so a full slow node never makes the job wait: it
 * places as it always would, and the next job of its kind tries again.
 */
import { logger } from '../host.js';
import { jobRecords, type JobRecord } from '../job-history-store.js';
import { historyRowOf } from '../job-history-index.js';
import { reportsTests, timeLimitSec, type JobTimeLimits } from '../job-time-limits.js';
import { subCadence } from '../lib/every.js';
import type { PendingRun } from './dispatcher.js';
import type { NodeState } from './placement-node-state.js';
import { satisfiesLabels } from './placement-node-state.js';
import type { SpeedModel } from './speed-tier.js';

/** A job is sent to the slow tier at most once in this many hours. */
export const BURN_IN_SLOW_EVERY_HOURS = 24;

/**
 * The share of a job's own time limit its expected run on the slow node may
 * take. claw-5 ran hadoku-task's e2e into its 20-minute limit at 157% of it
 * (time-limit.ts's replay, 12-11..25); the nearest run that finished was
 * expected at 94%. Half leaves the estimate a 2x error before it kills a run.
 */
export const BURN_IN_SLOW_LIMIT_SHARE = 0.5;

const keyOf = (repo: string, jobName: string): string => `${repo}\n${jobName}`;

/**
 * Every (repo, job) that ran on a slow-tier node inside the window, from job
 * history. `model` decides the tier, the same model placement holds them off by.
 */
export function slowRunsIn(
	records: readonly Readonly<JobRecord>[],
	model: SpeedModel,
	nodeNames: readonly string[],
	nowMs: number
): Set<string> {
	const since = nowMs - BURN_IN_SLOW_EVERY_HOURS * 3_600_000;
	const out = new Set<string>();
	for (const r of records) {
		if (Date.parse(r.startedAt) < since) continue;
		const node = historyRowOf(r, nodeNames).node;
		if (node && model.tierOf(node) === 'slow') out.add(keyOf(r.repo, r.name));
	}
	return out;
}

/**
 * How long a burn-in mint stands in for the run job history has not recorded
 * yet. NOT the day: a mint is not a run. GitHub gives a JIT runner whichever
 * matching job of its repo it likes, and a warm listener may take the job
 * first. The first live placement (2026-12-29 20:01Z, hadoku_site
 * mgmt-api-tests) was minted on claw-5 while warm-claw-6 ran the job; held
 * for the day, that job would have had no slow run and no second try. Two
 * hours outlasts a test job and the 10-minute history re-read, so a run that
 * did land on the slow node is in `recent` by then; one that did not is sent
 * again.
 */
export const BURN_IN_SLOW_RETRY_HOURS = 2;

/** The burn-in placements this process made, until job history shows them. */
const sentAtMs = new Map<string, number>();

/** Record that `repo`'s `jobName` was minted on a slow node for its burn-in run. */
export function noteBurnInSlowSent(repo: string, jobName: string, nowMs: number): void {
	sentAtMs.set(keyOf(repo, jobName), nowMs);
}

/** Test seam. Not part of the supported API. */
export function __resetBurnInSlowForTesting(): void {
	sentAtMs.clear();
	cachedRecent = null;
}

/** Job history is re-read for this at the speed model's own cadence. */
const RECENT_REBUILD_MS = 10 * 60 * 1000;
const RECENT_CADENCE = 'burn-in-slow:recent';
let cachedRecent: Set<string> | null = null;

function sentRecently(key: string, nowMs: number): boolean {
	const at = sentAtMs.get(key);
	if (at === undefined) return false;
	if (nowMs - at < BURN_IN_SLOW_RETRY_HOURS * 3_600_000) return true;
	sentAtMs.delete(key);
	return false;
}

/**
 * The slow-tier node this job's burn-in run should go to, or undefined. Of
 * several, the slowest (highest `factorOf`), then by name.
 */
export function burnInSlowNodeFor(
	job: { repo: string; jobName?: string; labels?: readonly string[] },
	nodes: readonly NodeState[],
	recent: ReadonlySet<string>,
	limits: JobTimeLimits | null,
	nowMs: number
): string | undefined {
	if (job.jobName === undefined) return undefined;
	const key = keyOf(job.repo, job.jobName);
	if (!limits || !reportsTests(limits, job.repo, job.jobName)) return undefined;
	if (recent.has(key) || sentRecently(key, nowMs)) return undefined;
	const wanted = job.labels ?? [];
	const limitSec = timeLimitSec(limits, job.repo, job.jobName);
	if (limitSec === null) return undefined;
	const fits = (m: NodeState): boolean => {
		const expected = m.speedModel?.expectedRunSec?.(m.name, job.repo, job.jobName!) ?? null;
		return expected !== null && expected <= limitSec * BURN_IN_SLOW_LIMIT_SHARE;
	};
	const candidates = nodes.filter(
		(m) =>
			!m.onDemandBackstop &&
			m.healthy &&
			m.eligible &&
			!m.drained &&
			m.speedModel?.tierOf(m.name) === 'slow' &&
			m.excludedRepos?.get(job.repo) === undefined &&
			(!wanted.length || satisfiesLabels(m.labels ?? [], wanted)) &&
			fits(m)
	);
	const factor = (m: NodeState): number => m.speedModel?.factorOf?.(m.name) ?? 0;
	candidates.sort((a, b) => factor(b) - factor(a) || a.name.localeCompare(b.name));
	return candidates[0]?.name;
}

/**
 * The pass's pending jobs, each due a burn-in run carrying the slow node it
 * goes to. Reads job history (cached) and the recorded time limits; `nodes`
 * carry the speed model placement uses this pass.
 */
export function withBurnInSlow(
	pending: readonly PendingRun[],
	nodes: readonly NodeState[],
	limits: JobTimeLimits | null,
	nowMs: number
): PendingRun[] {
	const model = nodes.find((n) => n.speedModel)?.speedModel;
	if (!model || !nodes.some((n) => model.tierOf(n.name) === 'slow')) return [...pending];
	if (!cachedRecent || subCadence(RECENT_CADENCE, RECENT_REBUILD_MS, nowMs)) {
		cachedRecent = slowRunsIn(
			jobRecords(),
			model,
			nodes.map((n) => n.name),
			nowMs
		);
	}
	const recent = cachedRecent;
	return pending.map((run) => {
		const node = burnInSlowNodeFor(run, nodes, recent, limits, nowMs);
		return node ? { ...run, burnInSlow: node } : run;
	});
}

/** After the mints: remember each burn-in run placed, and say so. */
export function noteBurnInSlowMints(
	minted: readonly { repo: string; jobId: number; node: string; burnInSlow?: boolean }[],
	pending: readonly PendingRun[],
	nowMs: number
): void {
	for (const m of minted) {
		if (!m.burnInSlow) continue;
		const jobName = pending.find((p) => p.jobId === m.jobId)?.jobName;
		if (jobName === undefined) continue;
		noteBurnInSlowSent(m.repo, jobName, nowMs);
		logger.info(
			`[burn-in] placed ${m.repo} ${jobName} on ${m.node}: its slow-tier run (retried after ${BURN_IN_SLOW_RETRY_HOURS}h unless job history shows it ran there)`
		);
	}
}
