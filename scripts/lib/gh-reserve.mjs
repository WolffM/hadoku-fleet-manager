/**
 * The GitHub reserve every bulk gate honours (fleet-manager#9).
 *
 * The 5,000/h core limit belongs to the GitHub USER, not to a token. The host
 * `gh` login, HADOKU_SITE_TOKEN and every workflow PAT draw on one pool, so a
 * gate that spends it blinds runner-health, dispatch and minting for the rest
 * of the hour. On 2026-10-25 the pool went from 155 used at 05:05Z to 5,000 at
 * 05:30Z; one `ci:audit-gates` run costs ~650 (fleet-coverage 439,
 * history-coverage 168, runner-identity 30), and three manual runs in 45
 * minutes were most of the spend.
 *
 * mgmt-api's own loops are NOT gated here. Measured the same day, a whole
 * window of theirs charged tens of calls; nearly all of it is free 304s
 * (`gh-budget.ts`). The spend that blinds the fleet comes from bulk readers in
 * other processes, so the rule lives where those processes can read it.
 *
 * THE RULE: before spending, read `GET /rate_limit`, which GitHub does not
 * charge. Under `GH_RESERVE` calls left, the gate does not run and FAILS with
 * the reason: "I could not look" is never a pass (AGENTS.md). hadoku_site's
 * `ci:audit-gates` applies the same 1,500 before each gate (hadoku_site
 * 94f39e95); this is the same floor for every other way these gates run,
 * including by hand.
 *
 * AN UNREADABLE BUDGET DOES NOT REFUSE. A `gh` that cannot answer
 * `/rate_limit` will fail the gate's own first call, and that failure names
 * the real fault. Refusing here would report a broken `gh` as a spent budget.
 *
 * WHICH POOL: a gate first calls `useAppPool` (`gh-app.mjs`), which moves its
 * `gh` onto a GitHub App installation token when the App is configured. Then
 * `/rate_limit` reads the App's pool and the floor keeps one bulk gate from
 * starving the next; without the App it is the user's pool, as above. `pool`
 * names which, so the refusal says what it read.
 *
 * `FLEET_GH_RESERVE` overrides the floor for one run (`0` turns it off), for
 * an operator who has decided the run is worth part of the reserve.
 */
import { execFileSync } from 'node:child_process';

/** Calls held back for runner-health, dispatch and minting. Same as hadoku_site's `GITHUB_RESERVE`. */
export const GH_RESERVE = 1500;

const READ_TIMEOUT_MS = 15_000;

/** The floor for this run: `FLEET_GH_RESERVE` when it is a whole number, else `GH_RESERVE`. */
export function reserveFloor(env = process.env) {
	const raw = env.FLEET_GH_RESERVE;
	if (raw === undefined || raw === '') return GH_RESERVE;
	const n = Number(raw);
	return Number.isInteger(n) && n >= 0 ? n : GH_RESERVE;
}

/**
 * The core pool as `gh` sees it: `{ remaining, resetAtMs }`, or `null` when it
 * cannot be read.
 */
export function readCorePool() {
	try {
		const out = execFileSync(
			'gh',
			['api', 'rate_limit', '-q', '.resources.core | "\\(.remaining) \\(.reset)"'],
			{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: READ_TIMEOUT_MS }
		);
		const [remaining, reset] = out.trim().split(/\s+/).map(Number);
		if (!Number.isInteger(remaining) || !Number.isFinite(reset)) return null;
		return { remaining, resetAtMs: reset * 1000 };
	} catch {
		// Deliberately null, not a refusal: see "an unreadable budget" above.
		return null;
	}
}

/**
 * May a bulk gate named `gate` spend now? `{ ok: true }`, or `{ ok: false,
 * reason }` with the reason to fail on.
 */
export function checkGhReserve(
	gate,
	{ floor = reserveFloor(), read = readCorePool, pool = 'user' } = {}
) {
	if (floor === 0) return { ok: true, remaining: null, floor };
	const budget = read();
	if (budget === null) return { ok: true, remaining: null, floor };
	if (budget.remaining >= floor) return { ok: true, remaining: budget.remaining, floor };
	const reset = new Date(budget.resetAtMs).toISOString().slice(11, 16);
	return {
		ok: false,
		remaining: budget.remaining,
		floor,
		reason:
			`${gate} NOT RUN: ${budget.remaining} GitHub calls left in ${
				pool === 'app'
					? "the GitHub App's pool, under the " + floor + ' floor the bulk gates keep'
					: 'the shared pool, under the ' + floor + ' held for runner-health, dispatch and minting'
			} (fleet-manager#9). This is "could not look", not a pass. The pool resets at ` +
			`${reset}Z; FLEET_GH_RESERVE=0 overrides it for one run.`,
	};
}

/**
 * Is a read failure GitHub's PRIMARY rate limit — the hourly budget spent —
 * rather than a SECONDARY (burst) limit, a blip, a timeout, or an auth problem?
 *
 * NARROWED TO THE PRIMARY WORDING ON PURPOSE. `gh api` prints the literal
 * prefix `"gh: API rate limit exceeded ..."` only for the primary (hourly)
 * limit; a burst trips GitHub's SECONDARY limit instead, worded "You have
 * exceeded a secondary rate limit ...". The two need different handling — a
 * secondary limit clears in seconds and narrower concurrency fixes it
 * (`src/lib/github-client-blackout.ts` keeps them apart for exactly this
 * reason); only the primary one justifies this file's "stop asking for the
 * rest of the sweep" response in `check-queue-health.mjs`. A broader `/rate limit/i` would also
 * suppress every read on a mere burst, which is the wrong response to a
 * problem that resolves on its own in seconds.
 *
 * Moved here from `queue-health.mjs` (fleet-manager#219, #220): every bulk
 * reader that must tell a spent budget from a fault asks the same question.
 *
 * `describeReadFailure` keeps up to 200 chars of stderr, comfortably enough
 * for the primary phrase to survive truncation.
 *
 * WHAT THIS ACTUALLY FIXES (checked against the logs, wave gates1,
 * 2026-11-08). The PRIMARY run/pending LISTING path
 * (`readRunsOnce`/`runsIn` in `check-queue-health.mjs`) already went through
 * `readQueuedWithRetry` and `unreadable`, and every one of the 11
 * rate-limited listing reads in `~/.pm2/logs/mgmt-api-error__2026-11-0*.log`
 * was ALREADY reported correctly: `"could not read the queue for 33
 * repo(s): WolffM/ArchiveBot — exit 1: gh: API rate limit exceeded ...
 * (attempt 2/2)"` is could-not-look, with the reason, exactly as intended —
 * that path was not broken. This classifier fixes two things instead:
 *
 *   (a) EFFICIENCY/BUDGET. Once one repo's listing confirms the primary
 *       budget is spent, the other ~32 repos' listings (and any jobs/runners
 *       reads for old runs) would otherwise still retry into the same spent
 *       budget, 2 attempts each — calls that cannot come out differently
 *       before the reset, spent on a window that is already decided. See
 *       `budgetSpentReason`/`guardedRead` in `check-queue-health.mjs`.
 *   (b) A LATENT GAP, not an observed one: `readJobs`/`repoRunners` (the
 *       secondary, per-run/per-repo reads) caught a failure but logged only
 *       `err.message.split('\n')[0]`, which for `execFileSync` is the literal
 *       string `"Command failed: gh api ..."` — the actual reason
 *       (`err.stderr`, where "rate limit" would appear) is the NEXT line of
 *       `message`, discarded before anything could read it. Nothing in the
 *       logs shows this path was ever actually hit by a rate limit — the 11
 *       observed failures are all on the listing path above — but had it
 *       been, the run would have silently defaulted into "counted as fleet
 *       work" and risked an ordinary `stranded` finding standing in for
 *       "could not look". Closed alongside (a) rather than left for the day
 *       it fires.
 */
export function isRateLimitFailure(reason) {
	return /API rate limit exceeded/i.test(String(reason ?? ''));
}
