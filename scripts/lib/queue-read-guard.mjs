/**
 * check-queue-health's read guard: every read retried once (`READ_ATTEMPTS`),
 * and the sweep-wide stop once one of them meets GitHub's PRIMARY rate limit.
 * Moved out of check-queue-health.mjs (800-line ceiling) when the listings
 * went concurrent (fleet-manager#215), so the sync reads and the concurrent
 * ones share one flag.
 *
 * Once ANY read this sweep is confirmed to be the primary rate limit, every
 * further read is skipped rather than retried or re-attempted. A spent hourly
 * budget is one fact about the TOKEN, not a fault in the next repo or run —
 * `src/lib/github-client-blackout.ts` already suppresses runner-health's
 * fetch-based calls on exactly this basis. The sweep shells out to `gh` and is
 * a fresh process every run, so it keeps its own flag, and the flag only needs
 * to last one sweep. Without it, every OTHER repo's listings, plus one
 * jobs/runners read per old run, would retry into the same wall: the
 * 2026-11-01 incident alone would have cost up to 33 repos x 2 attempts. A
 * concurrent read already in flight when the flag is set finishes on its own;
 * every read that STARTS after it is skipped.
 *
 * THE SWEEP ALSO HAS A DEADLINE (fleet-manager#215). The cron kills the sweep
 * at 120 s and records `skipped` from an EMPTY stdout, which says nothing about
 * the queue or about why. The one kill after the sweep went concurrent
 * (2026-12-08 22:02:24Z) ran wholly inside a ~3-minute controller network
 * outage: every connect timed out, so every read cost its full timeout twice,
 * and ~66 listings at that price cannot end inside any cap. A read that would
 * START past `deadlineAt` is not attempted; it returns could-not-look with the
 * reason, so the sweep ends on its own with a parseable verdict that names the
 * unread repos and carries `phaseMs`. A read already in flight finishes, so the
 * deadline sits one retried read (2 x timeout + delay) plus margin under the cap.
 */
import { isRateLimitFailure } from './gh-reserve.mjs';
import { readQueuedWithRetry, readQueuedWithRetryAsync } from './queue-health.mjs';

/**
 * A read the guard did not attempt (the budget was spent, or the deadline
 * passed) or one that met the rate limit: COULD NOT LOOK, never the soft
 * default a one-off blip gets.
 */
export function couldNotLook(read) {
	return !read.ok && (read.stopped === true || isRateLimitFailure(read.reason));
}

export function createReadGuard({
	timeoutMs,
	retryDelayMs,
	sleepSync,
	deadlineAt = Infinity,
	now = Date.now,
}) {
	let spent = null;
	const stop = (label) => {
		if (spent)
			return {
				ok: false,
				stopped: true,
				reason:
					`GitHub's primary rate limit was already spent this sweep (${spent}) — ` +
					`${label} not attempted`,
			};
		if (now() >= deadlineAt)
			return {
				ok: false,
				stopped: true,
				reason: `the sweep's deadline passed (${new Date(deadlineAt).toISOString()}) — ${label} not attempted`,
			};
		return null;
	};
	const arm = (read) => {
		if (!read.ok && isRateLimitFailure(read.reason)) spent ??= read.reason;
		return read;
	};
	return {
		/** One retried, synchronous read. `label` names what a skip skipped. */
		read(repo, label, readOnce) {
			const stopped = stop(label);
			if (stopped) return stopped;
			return arm(
				readQueuedWithRetry(repo, readOnce, { sleep: () => sleepSync(retryDelayMs), timeoutMs })
			);
		},
		/** The same, for a read that returns a promise. */
		async readAsync(repo, label, readOnce) {
			const stopped = stop(label);
			if (stopped) return stopped;
			return arm(
				await readQueuedWithRetryAsync(repo, readOnce, {
					sleep: () => new Promise((r) => setTimeout(r, retryDelayMs)),
					timeoutMs,
				})
			);
		},
	};
}
