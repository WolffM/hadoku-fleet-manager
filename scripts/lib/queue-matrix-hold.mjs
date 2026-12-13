/**
 * A matrix job its OWN RUN is holding back, not the fleet (fleet-manager#268).
 *
 * `strategy.max-parallel` caps how many of a matrix's jobs GitHub runs at
 * once. The rest exist, read `queued` in the jobs API exactly like a job
 * waiting for a runner, and are not assignable: GitHub releases the next one
 * only when a running sibling ends. cardtable's nightly Forge run caps
 * `forge-e2e` at 3 and `forge-jvm` at 1. On 2026-12-13 (run 49096075604) the
 * four forge-jvm shards ran strictly one after another, each starting 1-2 s
 * after the previous ended (10:16:04, 10:46:02, 11:06:29, 11:30:08); forge-jvm
 * (4) read `queued` 10:03:53-11:30:08. Measured from its creation, it paged
 * "the fleet is not serving work" at 10:30 and "the fleet stopped serving" at
 * 11:10, while every job of the run succeeded. The fleet had even offered it
 * runners: the dispatcher minted for it five times, and released three of
 * them as "idle 10m beside its still-queued job — GitHub will not assign it
 * there". Those idle mints also broke isSaturated, and minting only for this
 * run failed admission-full's "minted for some other run": neither exemption
 * could see a cap. The same shape went red on 12-10, 12-11 and 12-12.
 *
 * The workflow's `max-parallel` is not in the jobs API, and is often an
 * expression (`github.event_name == 'push' && 4 || 1`), so the cap is read
 * from what GitHub DID with the matrix, which is observed state:
 *
 *   - a FAMILY is the jobs of one run sharing a matrix name (`forge-jvm (N)`
 *     → `forge-jvm`) and one label set;
 *   - its PEAK is the most of them ever running at once in this run;
 *   - a queued job is HELD while its family has a sibling running, the family
 *     is running at its peak now, and every running sibling started under
 *     WEDGED_JOB_SECONDS ago. Its wait is the run's, not the fleet's.
 *   - Below the peak, a slot is free and the queued jobs are waiting for a
 *     runner. They wait from the moment the family last dropped below its
 *     peak (a sibling ended and GitHub released the next one), or from their
 *     own queueing if that is later.
 *
 * WHAT THIS CANNOT HIDE. A matrix with no cap, running only as many as the
 * fleet gave it, reads the same as a capped one: that is capacity, which
 * isSaturated already exempts, and the family is being served at the
 * concurrency the fleet has shown it. A fleet that stops serving makes the
 * family drop below its peak (a sibling ends, or GitHub fails it when its
 * runner is lost), and the clock starts there: at most one sibling's run time
 * later than from creation, and only for a run the outage is not delaying. A
 * family with nothing running is never held. A sibling wedged past the job
 * timeout ceiling is never held either, and a partial jobs read (`whole`
 * false) holds nothing: the strict direction, every time.
 */
import { WEDGED_JOB_SECONDS } from './queue-health.mjs';

/** A matrix job's name: `base (values)`. Only such a name has siblings. */
const MATRIX_NAME = /^(.+) \([^()]*\)$/;

/** The family a job belongs to, or `undefined` for a job that is not a matrix leg. */
export function matrixFamily(job) {
	const m = MATRIX_NAME.exec(String(job?.name ?? ''));
	if (!m) return undefined;
	const labels = (job.labels ?? []).map((l) => String(l).toLowerCase()).sort();
	return `${m[1]}|${labels.join(',')}`;
}

/**
 * Which queued jobs of one run their own matrix holds, and when each other
 * queued job of a capped family was released. Pure.
 *
 * @param {Array<{id: number, name: string, labels?: string[], status: string,
 *   started_at?: string|null, completed_at?: string|null}>} jobs every job of the run
 * @param {{nowMs?: number, wedgedSeconds?: number, whole?: boolean}} opts `whole`:
 *   the read saw every job of the run; anything else holds nothing
 * @returns {{held: Map<number, {family: string, running: number, peak: number}>,
 *   releasedAt: Map<number, number>}} `releasedAt`: job id → epoch ms the family
 *   last dropped below its peak, for a queued job of a family below it
 */
export function matrixHold(
	jobs,
	{ nowMs = Date.now(), wedgedSeconds = WEDGED_JOB_SECONDS, whole = true } = {}
) {
	const held = new Map();
	const releasedAt = new Map();
	if (!Array.isArray(jobs) || whole !== true) return { held, releasedAt };
	const families = new Map();
	for (const j of jobs) {
		const key = matrixFamily(j);
		if (key === undefined) continue;
		if (!families.has(key)) families.set(key, []);
		families.get(key).push(j);
	}
	for (const [key, members] of families) {
		const queued = members.filter((j) => j.status === 'queued');
		if (!queued.length) continue;
		const events = [];
		const running = [];
		for (const j of members) {
			const start = Date.parse(j.started_at);
			if (!Number.isFinite(start)) continue;
			if (j.status === 'in_progress') {
				running.push(start);
				events.push([start, 1]);
			} else if (j.status === 'completed') {
				const end = Date.parse(j.completed_at);
				// A job cancelled before it ran can carry start == end: it held no slot.
				if (Number.isFinite(end) && end > start) events.push([start, 1], [end, -1]);
			}
		}
		if (!running.length) continue;
		// An end and a start in the same second are a hand-off, not two at once.
		events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
		let count = 0;
		let peak = 0;
		for (const [, d] of events) peak = Math.max(peak, (count += d));
		const base = key.slice(0, key.indexOf('|'));
		if (running.length >= peak) {
			const fresh = running.every((s) => (nowMs - s) / 1000 <= wedgedSeconds);
			if (!fresh) continue;
			for (const j of queued) held.set(j.id, { family: base, running: running.length, peak });
			continue;
		}
		let drop;
		count = 0;
		for (const [t, d] of events) {
			if (count === peak && d < 0) drop = t;
			count += d;
		}
		if (drop !== undefined) for (const j of queued) releasedAt.set(j.id, drop);
	}
	return { held, releasedAt };
}

/**
 * Apply {@link matrixHold} to one run the checker read (queued or pending).
 * Drops held jobs from `r.queuedJobs`, so every exemption after this judges
 * only the jobs waiting for a runner, and re-ages the run from those. Sets
 * `r.matrixHeld` only when EVERY queued job is held; returns the held jobs
 * for the log.
 *
 * @param {{queuedJobs?: Array<{id: number, name: string, created_at: string}>,
 *   queuedSince?: string}} r
 * @param {{allJobs?: object[], whole?: boolean}} read the run's jobs read
 * @param {{queuedAt?: Map<number, number>, nowMs: number,
 *   sinceOf: (jobs: object[], at: Map<number, number>) => {since?: string}}} opts
 *   `sinceOf` is queue-health's queuedSinceOf, injected to keep one rule for ages
 */
export function applyMatrixHold(r, read, { queuedAt, nowMs, sinceOf }) {
	const queued = r.queuedJobs;
	if (!Array.isArray(queued) || !queued.length) return [];
	const { held, releasedAt } = matrixHold(read?.allJobs, { nowMs, whole: read?.whole });
	if (!held.size && !releasedAt.size) return [];
	const rest = queued.filter((j) => !held.has(j.id));
	const heldJobs = queued
		.filter((j) => held.has(j.id))
		.map((j) => ({ id: j.id, name: j.name, ...held.get(j.id) }));
	r.queuedJobs = rest;
	if (!rest.length) {
		r.matrixHeld = heldJobs;
		return heldJobs;
	}
	const at = new Map(queuedAt ?? []);
	for (const [id, ms] of releasedAt) if (!(at.get(id) >= ms)) at.set(id, ms);
	r.queuedSince = sinceOf(rest, at).since ?? r.queuedSince;
	return heldJobs;
}

/** One line per held run, for the checker's log. */
export const describeMatrixHeld = (h) =>
	`${h.repo} run ${h.id} ${h.ageSec}s: ` +
	[...new Map(h.jobs.map((j) => [j.family, j])).values()]
		.map((j) => `${j.family} ${j.running}/${j.peak} running`)
		.join(', ');
