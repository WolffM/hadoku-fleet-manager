/**
 * queue-health's use of the matrix-cap rule (fleet-manager#268). The rule
 * itself, `matrixFamily`/`matrixHold`, is src/lib/matrix-hold.ts since #294,
 * so the dispatcher and job history read the same copy.
 *
 * On 2026-12-13 (cardtable run 49096075604) forge-jvm (4) read `queued`
 * 10:03:53-11:30:08 behind its own `max-parallel: 1`. Measured from its
 * creation, it paged "the fleet is not serving work" at 10:30 and "the fleet
 * stopped serving" at 11:10, while every job of the run succeeded. The idle
 * mints the dispatcher made for it also broke isSaturated, and minting only
 * for this run failed admission-full's "minted for some other run": neither
 * exemption could see a cap. The same shape went red on 12-10, 12-11, 12-12.
 *
 * WHAT THIS CANNOT HIDE. A matrix with no cap, running only as many as the
 * fleet gave it, reads the same as a capped one: that is capacity, which
 * isSaturated already exempts. A fleet that stops serving makes the family
 * drop below its peak (a sibling ends, or GitHub fails it when its runner is
 * lost), and the clock starts there. A family with nothing running is never
 * held, nor one with a sibling wedged past the job timeout ceiling, and a
 * partial jobs read (`whole` false) holds nothing: the strict direction.
 */
import { matrixHold } from '../../dist/lib/matrix-hold.js';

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
