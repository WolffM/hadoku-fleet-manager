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
 */
import { isRateLimitFailure } from './gh-reserve.mjs';
import { readQueuedWithRetry, readQueuedWithRetryAsync } from './queue-health.mjs';

export function createReadGuard({ timeoutMs, retryDelayMs, sleepSync }) {
	let spent = null;
	const skipped = (label) => ({
		ok: false,
		reason:
			`GitHub's primary rate limit was already spent this sweep (${spent}) — ` +
			`${label} not attempted`,
	});
	const arm = (read) => {
		if (!read.ok && isRateLimitFailure(read.reason)) spent ??= read.reason;
		return read;
	};
	return {
		/** One retried, synchronous read. `label` names what a skip skipped. */
		read(repo, label, readOnce) {
			if (spent) return skipped(label);
			return arm(
				readQueuedWithRetry(repo, readOnce, { sleep: () => sleepSync(retryDelayMs), timeoutMs })
			);
		},
		/** The same, for a read that returns a promise. */
		async readAsync(repo, label, readOnce) {
			if (spent) return skipped(label);
			return arm(
				await readQueuedWithRetryAsync(repo, readOnce, {
					sleep: () => new Promise((r) => setTimeout(r, retryDelayMs)),
					timeoutMs,
				})
			);
		},
	};
}
