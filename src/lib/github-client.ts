/**
 * The GitHub Actions API client, moved out of `runner-health.ts` 2026-10-29
 * (plan §4.1 F2): URL building, the transport (`ghGet`/`ghWrite`/`ghFetchRaw`)
 * and the shared runner-listing cache policy. Access layer — imports nothing
 * from `runner-health.ts` or any other observation/domain module.
 *
 * Failure classification and the primary-rate-limit blackout
 * (`github-client-blackout.ts`) and the raw conditional-cache store
 * (`github-client-cache.ts`) split out (wave shrink-1 lane C, pure move) to
 * bring this file under the 600-line target; both are re-exported below so
 * every existing importer of `github-client.js` compiles unchanged.
 */
import { logger } from '../host.js';
import { recordGhResponse } from '../gh-budget.js';
import { hubRepoFull, userAgent } from './fleet-config.js';
import {
	describeGhFailure,
	describeGhStatus,
	noteGhRateLimit,
	noteGhReadBlackout,
	noteGhReadError,
	ghBlackoutRemainingMs,
} from './github-client-blackout.js';
import {
	ghCache,
	dropGhCacheEntry,
	readGhCachedText,
	ghCacheKey,
	ghCacheStore,
	hydrateGhCache,
	__restartGhCacheStoreForTesting,
	__resetGhCacheStoreForTesting,
} from './github-client-cache.js';

/**
 * One attempt's budget, to the response headers. It must stay ABOVE undici's
 * own 10 s connect timeout (fleet-manager#300): measured on hokon 12-22, a
 * fetch to a black-holed address under a 10 s abort ends `AbortError` at
 * 10,001 ms, and under a 12 s abort ends `UND_ERR_CONNECT_TIMEOUT` at
 * 10,523 ms. Only the second says no connection was made, which is what lets
 * {@link dialGitHub} send the call again. At 10 s nearly every stalled connect
 * read as a plain abort: 55 connect timeouts against ~300 aborts a day in
 * runner-health's log, 12-17..12-20.
 */
export const FETCH_TIMEOUT_MS = 15_000;

/** undici / Node codes for "no connection was made": no byte reached GitHub. */
const NEVER_CONNECTED = new Set([
	'UND_ERR_CONNECT_TIMEOUT',
	'ECONNREFUSED',
	'ENETUNREACH',
	'EHOSTUNREACH',
	'EAI_AGAIN',
	'ENOTFOUND',
]);

/** The code of a fetch failure that happened before any connection, else null. */
export function neverConnected(err: unknown): string | null {
	const code = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
	return typeof code === 'string' && NEVER_CONNECTED.has(code) ? code : null;
}

/**
 * `fetch` for api.github.com that dials again, ONCE, when the connection was
 * never made (fleet-manager#300). From hokon a single connect to
 * api.github.com stalls a few times a day while every other host answers in
 * the same minute; an immediate second connect (a new source port) opens in
 * ~4 ms (hadoku_site#779's sampler). Each stall cost a runner-health read that
 * returned nothing for its tick.
 *
 * Safe for a write too: only a failure BEFORE the connection is dialled again,
 * so GitHub never saw the first request. A reset or a timeout after the
 * connect is not one of them, because that request may have run. Each attempt
 * has its own {@link FETCH_TIMEOUT_MS}. This is a mitigation: what drops the
 * connects on hokon is not known (hadoku_site#779).
 */
async function dialGitHub(
	url: string,
	init: RequestInit,
	timeoutMs = FETCH_TIMEOUT_MS
): Promise<Response> {
	for (let attempt = 1; ; attempt++) {
		const controller = new AbortController();
		const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
		try {
			return await fetch(url, { ...init, signal: controller.signal });
		} catch (err) {
			const code = neverConnected(err);
			if (!code || attempt > 1) throw err;
			const u = new URL(url);
			logger.warn(
				`[github] ${init.method ?? 'GET'} ${u.pathname}${u.search} never connected (${code}), dialling again`
			);
		} finally {
			clearTimeout(timeoutId);
		}
	}
}

/**
 * The repo this monitor runs out of. Its runner listing is the fleet-wide view
 * (the claws register to every covered repo under the same names), so the
 * label-floor and backstop checks read it alone.
 *
 * The RUNS checks below do NOT — see `fleetRepos`. Until 2026-08-17 every call
 * here was hardcoded to this repo, which meant the dropped-job failover, the
 * queued-too-long alert and the hung-job alert all covered exactly 1 of 20
 * repos. On 2026-08-17 claw-3 died mid-job and took four child-repo publishes
 * with it (aggregator, contact-ui, resume-bot, watchparty); `failover_reruns`
 * reported 0 and every one of them stayed red, because none of them were this
 * repo. They only went green again because an unrelated package-update cascade
 * happened to re-trigger them ~20 minutes later. That was luck, not recovery.
 *
 * EXPORTED so a reader can NAME it. Registration state is per-repo, so a node
 * reading `absent` in `claw_state` is absent from THIS repo — not from the
 * fleet. The panel could only assert that in a tooltip it typed by hand.
 *
 * WHICH repo comes from `fleet-config`, not from here — it is the hub repo, the
 * same one `ci-runner-fallback` degrades to. Resolved ONCE, at import, because
 * this is a `const` and `src/routes/fleet.ts` imports it as one; that is exactly
 * the binding it has always had, so an operator setting `FLEET_HUB_REPO` must set
 * it before the process starts, as they already must for `HADOKU_STATE_DIR`.
 */
export const SELF_REPO = hubRepoFull();

export function ghUrl(repo: string, path: string): string {
	return `https://api.github.com/repos/${repo}${path}`;
}

export interface GhRunner {
	id: number;
	name: string;
	status: string; // 'online' | 'offline'
	busy: boolean;
	labels?: { name: string }[];
}

/**
 * Drop the PROCESS's half of the conditional cache and keep the disk, which is
 * exactly what an mgmt-api deploy does. Test seam.
 */
export function __restartGhCacheForTesting(): void {
	__restartGhCacheStoreForTesting();
	runnerWriteGen.clear();
}

/**
 * A GET that can come back "unchanged" for FREE.
 *
 * GitHub does not charge a conditional request that answers 304 against the
 * hourly budget. Measured 2026-09-04 on this account: 20 conditional requests
 * moved `used` by 0, 20 plain ones moved it by 19.
 *
 * That is the difference between polling being affordable and not. The
 * dispatcher lists queued runs for 26 repos every tick, and almost every one is
 * unchanged almost every time — on 2026-09-04 the token hit `remaining: 0` and
 * 424 of the 478 rate-limited calls were this exact listing, while the daily
 * 13:00 cron cluster shared the same budget.
 *
 * `unchanged` is NOT `error` and must never be collapsed into it: the caller
 * reuses its cached body, where an error means "I could not look" and has to
 * suppress action. That distinction is the whole point of the three-valued
 * return.
 */
export type ConditionalGet<T> =
	{ status: 'ok'; body: T; etag: string | null } | { status: 'unchanged' } | { status: 'error' };

export async function ghGetConditional<T>(
	path: string,
	token: string,
	repo: string,
	etag: string | null
): Promise<ConditionalGet<T>> {
	// `error`, never `unchanged`. Suppression means we did not look, and
	// `unchanged` would tell the dispatcher its cached body is still current —
	// turning a blackout into a fleet that confidently mints against a stale
	// queue for 19 minutes.
	if (ghBlackoutRemainingMs() > 0) {
		noteGhReadBlackout();
		return { status: 'error' };
	}
	try {
		const headers: Record<string, string> = {
			Authorization: `Bearer ${token}`,
			Accept: 'application/vnd.github+json',
			'X-GitHub-Api-Version': '2022-11-28',
			'User-Agent': userAgent('runner-health'),
		};
		if (etag) headers['If-None-Match'] = etag;
		const resp = await dialGitHub(ghUrl(repo, path), { headers });
		recordGhResponse(token, resp.status, resp.headers);
		// 304 is a SUCCESS that costs nothing. `resp.ok` is false for it, so this
		// must be checked before the generic failure path below or every free
		// answer would be logged as a fault.
		if (resp.status === 304) return { status: 'unchanged' };
		if (!resp.ok) {
			noteGhRateLimit(resp);
			logger.warn(`[runner-health] GET ${path} → ${await describeGhFailure(resp)}`);
			return { status: 'error' };
		}
		return { status: 'ok', body: (await resp.json()) as T, etag: resp.headers.get('etag') };
	} catch (err) {
		logger.warn(`[runner-health] GET ${path} failed: ${noteGhReadError(err)}`);
		return { status: 'error' };
	}
}

/**
 * EVERY `ghGet` IS A CONDITIONAL REQUEST, and a 304 is free.
 *
 * Until 2026-10-16 only the dispatcher's queued-runs poll and its jobs probe
 * sent `If-None-Match`; everything else through `ghGet` paid full price on
 * every call. That was justified, at four call sites, as "this reader must see
 * CURRENT state, so it cannot send an ETag". The premise is false. A 304 is
 * GitHub's statement that the representation it would serve NOW has the ETag
 * we sent — it is a fresh look at current state, answered from the server's
 * side, not a cached guess. The dispatcher's own cache already says so ("it
 * means the cached body IS the current one"), and acts on it every 15s.
 * Checked live the same day: 160 conditional requests, each made right AFTER
 * an unconditional read of the same URL (three repos' runner listings and an
 * in-progress runs listing, during CI traffic). The body changed 39 times and
 * every one of those was answered 200; none of the 117 304s disagreed with
 * the read just before it.
 *
 * Why it matters, from the first measured hour (#119, 762 charged calls): the
 * reap (348), runner-health (289), ci-alerts (288), the warm cache (195) and
 * the backstop sweep (93) had ZERO 304s between them, against 4,764 for the
 * one poll that sent an ETag. Every one of those reads is a listing that is
 * unchanged on most calls on a quiet fleet.
 *
 * THE CEILING IS STILL THE SPEND. A listing whose body changes between calls —
 * a repo with jobs running, whose runners flip `busy` — answers 200 every time
 * and is charged every time. So a cadence must still be sized against the case
 * where every answer changed; this lowers the typical bill, not the worst one,
 * and must never be the reason a timer is sped up.
 *
 * The cache itself (map, disk persistence, hydration) is `github-client-cache.ts`.
 */
export const SHARED_LISTING_MAX_AGE_MS = 5 * 60_000;
const RUNNER_LISTING_PATH = '/actions/runners?per_page=100';
type RunnerListing = { runners?: GhRunner[]; total_count?: number };
/** Bumped by every runner write per repo, so an in-flight GET cannot outlive it. */
const runnerWriteGen = new Map<string, number>();

/**
 * ONE RUNNER LISTING PER REPO PER WINDOW, shared by every loop that can use one
 * that is a few minutes old (#118).
 *
 * The same `/actions/runners` listing was fetched per repo by the JIT reap,
 * the warm cache, runner-health's backstop sweep and its queued-run classifier,
 * each on its own clock and none aware of the others. runner-health's share —
 * ~120-150 calls a tick, six ticks in the 2026-10-16 18:30-19:15Z window that
 * ended in the blackout — repeated listings another loop had just paid for.
 *
 * So every SUCCESSFUL listing read through `ghGet` is kept (in the cache
 * module's `ghCache`), whoever asked, and this answers from it while GitHub
 * vouched for it recently enough — a 304 counts. It is GitHub's response, not
 * anyone's record of what they wrote: the reader-writer rule is not touched
 * by who happened to pay for the read.
 *
 * WHO MAY READ IT, AND WHO MAY NOT. A reader that DELETES or EVICTS on the
 * answer — the reap, the warm cache's busy/online check — must see current
 * state and keeps calling `ghGet` itself (a revalidation: free when unchanged,
 * and it refreshes this as a side effect). The label-floor census pages, so it
 * and its confirming second look stay fresh too. What reads from here is
 * runner-health's backstop label sweep and its queued-run classifier, which
 * already act on a 10-minute tick.
 *
 * ANY WRITE UNDER `/actions/runners` FOR A REPO MAKES ITS ENTRY STALE — a label
 * write, a delete, a mint — so a loop never reads back a listing from before
 * its own change. A GET that was in flight across such a write is kept for its
 * ETag (GitHub decides whether it still holds) but is never fresh.
 */
export async function readRunnerListingShared(
	repo: string,
	token: string,
	maxAgeMs = SHARED_LISTING_MAX_AGE_MS,
	nowMs = Date.now()
): Promise<RunnerListing | null> {
	hydrateGhCache();
	const hit = ghCache.get(ghCacheKey(token, repo, RUNNER_LISTING_PATH));
	// A listing held on disk only is revalidated instead: free on a 304.
	if (hit && hit.text !== null && hit.atMs > 0 && nowMs - hit.atMs < maxAgeMs) {
		return JSON.parse(hit.text) as RunnerListing;
	}
	return ghGet<RunnerListing>(RUNNER_LISTING_PATH, token, repo);
}

/**
 * Why the last `ghGet` of a path failed, until it next succeeds. `ghGet`
 * returns a bare `null` for "could not look" and logs the reason; a caller
 * that reports the failure itself reads it here instead of guessing. The
 * label floor guessed "token may lack runner-listing privilege" through the
 * whole 2026-11-30 network outage.
 */
const lastGetFailure = new Map<string, string>();

export function lastGhGetFailure(path: string, repo = SELF_REPO): string | null {
	return lastGetFailure.get(`${repo} ${path}`) ?? null;
}

export async function ghGet<T>(
	path: string,
	token: string,
	repo = SELF_REPO,
	/** Internal: this is the one retry after a 304 whose body was gone. */
	refetched = false
): Promise<T | null> {
	// `null` is this function's "I could not look", and every caller in the
	// dispatcher already treats it that way — see the `null` is the error return,
	// NOT an empty queue comment in dispatch-tick. Suppression must land there.
	const failKey = `${repo} ${path}`;
	if (ghBlackoutRemainingMs() > 0) {
		noteGhReadBlackout();
		lastGetFailure.set(
			failKey,
			`GitHub's budget is spent; reads are suppressed for ${Math.ceil(ghBlackoutRemainingMs() / 1000)}s`
		);
		return null;
	}
	hydrateGhCache();
	const genAtStart = runnerWriteGen.get(repo) ?? 0;
	const key = ghCacheKey(token, repo, path);
	// Held by reference: the entry may be evicted while the request is in
	// flight, and a 304 to an ETag we sent is still an answer about THIS body.
	const cached = ghCache.get(key);
	try {
		const headers: Record<string, string> = {
			Authorization: `Bearer ${token}`,
			Accept: 'application/vnd.github+json',
			'X-GitHub-Api-Version': '2022-11-28',
			'User-Agent': userAgent('runner-health'),
		};
		if (cached?.etag) headers['If-None-Match'] = cached.etag;
		const resp = await dialGitHub(ghUrl(repo, path), { headers });
		recordGhResponse(token, resp.status, resp.headers);
		const fresh = (runnerWriteGen.get(repo) ?? 0) === genAtStart;
		// Before the `ok` check: `resp.ok` is false for a 304, and treating the
		// free answer as a failure would turn every unchanged listing into
		// "could not look".
		if (resp.status === 304 && cached?.etag) {
			const text = await readGhCachedText(key, cached);
			if (text === null) {
				// The disk copy of a body held there only is gone or replaced.
				// GitHub's 304 vouches for a body we no longer have, so it is not an
				// answer: forget the entry and ask once more without the ETag.
				logger.warn(`[runner-health] GET ${path}: 304 but the cached body is gone; refetching`);
				dropGhCacheEntry(key);
				if (refetched) return null;
				return ghGet<T>(path, token, repo, true);
			}
			ghCacheStore(key, { ...cached, atMs: fresh ? Date.now() : cached.atMs }, false);
			lastGetFailure.delete(failKey);
			return JSON.parse(text) as T;
		}
		if (!resp.ok) {
			noteGhRateLimit(resp);
			const why = await describeGhFailure(resp);
			lastGetFailure.set(failKey, why);
			logger.warn(`[runner-health] GET ${path} → ${why}`);
			return null;
		}
		lastGetFailure.delete(failKey);
		const text = await resp.text();
		const body = JSON.parse(text) as T;
		// Optional for the same reason `recordGhResponse` takes a missing bag.
		const etag = resp.headers?.get('etag') ?? null;
		// The runner listing is kept even without an ETag — it is also the shared
		// listing — but never an unreadable one: a body with no `runners` array
		// must not answer the next reader as an empty fleet.
		const keep =
			path === RUNNER_LISTING_PATH
				? Array.isArray((body as RunnerListing | null)?.runners)
				: etag !== null;
		if (keep) ghCacheStore(key, { repo, path, etag, text, atMs: fresh ? Date.now() : 0 }, true);
		return body;
	} catch (err) {
		const why = noteGhReadError(err);
		lastGetFailure.set(failKey, `GitHub could not be reached: ${why}`);
		logger.warn(`[runner-health] GET ${path} failed: ${why}`);
		return null;
	}
}

export async function ghWrite(
	method: 'POST' | 'DELETE',
	path: string,
	token: string,
	body?: unknown,
	repo = SELF_REPO
	// The BODY is returned as well as the status. Every caller until the JIT mint
	// needed only `ok`, so the response was discarded — and `generate-jitconfig`
	// answers 201 with the config IN THE BODY, so the mint created a real
	// registration and then reported failure because it could not see the reply.
): Promise<{ ok: boolean; status: number; body?: unknown }> {
	// Status 0, the same shape the transport-failure path returns. A write during
	// a blackout would 403 anyway; refusing it here means a mint fails BEFORE it
	// creates a registration nothing will answer, rather than after.
	if (ghBlackoutRemainingMs() > 0) return { ok: false, status: 0 };
	// Before the call, not after: a GET overlapping this write must not store
	// the pre-write body once it lands (see readRunnerListingShared).
	if (path.startsWith('/actions/runners')) {
		// Stale, not dropped: the ETag is still worth sending, and GitHub will
		// answer 200 if this write changed the listing.
		for (const e of ghCache.values())
			if (e.repo === repo && e.path === RUNNER_LISTING_PATH) e.atMs = 0;
		runnerWriteGen.set(repo, (runnerWriteGen.get(repo) ?? 0) + 1);
	}
	try {
		const headers: Record<string, string> = {
			Authorization: `Bearer ${token}`,
			Accept: 'application/vnd.github+json',
			'X-GitHub-Api-Version': '2022-11-28',
			'User-Agent': userAgent('runner-health'),
		};
		if (body !== undefined) headers['Content-Type'] = 'application/json';
		const resp = await dialGitHub(ghUrl(repo, path), {
			method,
			headers,
			body: body !== undefined ? JSON.stringify(body) : undefined,
		});
		recordGhResponse(token, resp.status, resp.headers);
		// 204 (DELETE) and any empty response parse to undefined rather than
		// throwing — a body is optional for every caller but this one.
		let parsed: unknown;
		try {
			const text = await resp.text();
			parsed = text ? JSON.parse(text) : undefined;
		} catch {
			parsed = undefined;
		}
		if (!resp.ok) {
			// Writes hit the same limits reads do, and a rate-limited label write
			// or mint used to surface only as a bare status at the call site.
			noteGhRateLimit(resp);
			const message = (parsed as { message?: string } | undefined)?.message ?? '';
			logger.warn(`[runner-health] ${method} ${path} → ${describeGhStatus(resp, message)}`);
		}
		return { ok: resp.ok, status: resp.status, body: parsed };
	} catch (err) {
		logger.warn(
			`[runner-health] ${method} ${path} failed: ${err instanceof Error ? err.message : String(err)}`
		);
		return { ok: false, status: 0 };
	}
}

/**
 * Full reset of this module's cross-tick cache state (process + disk), for
 * `runner-health.ts`'s `__resetRunnerHealthAlertsForTesting`. Unlike
 * `__restartGhCacheForTesting` above (models a restart: disk and hydration
 * survive), this clears both. Test-only seam.
 */
export function __resetGhCacheStateForTesting(): void {
	__resetGhCacheStoreForTesting();
	runnerWriteGen.clear();
}

/**
 * The timeout + fetch + catch SKELETON every raw GitHub call in this package
 * shared, independently, before this existed (plan §4.1 F2b): four call
 * sites each hand-rolled an `AbortController` + `setTimeout` + try/catch
 * around `fetch`, with their own header set and verb. `ghGet`/`ghWrite`
 * above are NOT rebuilt on this — they already had their own tested
 * transport and a cache/blackout/classification contract this skeleton does
 * not touch; folding them in would have been a second, riskier move
 * alongside this one. This is for the sites that need the raw `Response`
 * (headers, or a status `ghGet`'s single `null` would collapse) or a header
 * set `ghGet` cannot vary (gh-budget's unauthenticated-by-version probe).
 *
 * DIVERGENCE TABLE — the four sites, what each disagreed on, and why each
 * difference stayed a per-call parameter rather than getting normalized away
 * (plan §2):
 *
 * | site | verb(s) | headers | timeout | on non-2xx | budget recording |
 * |---|---|---|---|---|---|
 * | `ci-runner-fallback.ts` `ghVar` | GET/POST/PATCH/DELETE, conditional (`If-None-Match`) | `userAgent('ci-runner-fallback')` | 10s (own local const, now this module's) | returns `{ok:false,status}`, parses GET body on 2xx | normal — `recordGhResponse` every response |
 * | `routes/fleet.ts` job-history backfill | GET only, one per job id | hand-written literal `'hadoku-mgmt-api/job-history-backfill'` (a leftover from before the 2026-08-30 extraction — normalized here to `userAgent('job-history-backfill')`, same fix `ci-runner-fallback.ts`'s own docstring already describes for itself) | NONE at all (a real gap — normalized to this module's 10s default, the "most demanding copy") | must tell a 404 (job aged out, stop asking) from any other failure — `ghGet` folds every failure into one `null`, which this caller cannot afford | normal |
 * | `runner-health.ts` `logTokenCapabilities` | GET only, one-shot at startup | `userAgent('runner-health')` | 10s (`FETCH_TIMEOUT_MS`, already this module's) | reads `x-oauth-scopes` off the HEADERS regardless of `ok` — `ghGet` returns a parsed body, never headers | normal |
 * | `gh-budget.ts` `readGhPool` | GET only, `/rate_limit` | `Accept` + `Authorization` ONLY — no `X-GitHub-Api-Version`, no `User-Agent` (kept exactly as it was; GitHub does not require either on this endpoint and the point of this move is zero behaviour change) | 10s (its own `POOL_READ_TIMEOUT_MS`, kept) | returns `null`, logs "booked unread" | **`skipBudgetRecord: true` — the ONLY caller that sets it.** GitHub does not charge `/rate_limit`; booking it would show a phantom charged call AND double-count the very reading `meterGhPool` subtracts it from (see that function's own doc) |
 *
 * The timeouts in that table are as of the move. Since fleet-manager#300 every
 * site here and `ghGet`/`ghWrite` dial through {@link dialGitHub}, whose
 * per-attempt default is {@link FETCH_TIMEOUT_MS} (15 s); `readGhPool` keeps
 * its own 10 s, so a stalled connect there aborts instead of dialling again.
 *
 * NEVER TOUCHES THE PRIMARY BLACKOUT, either direction, for any caller: not
 * `ghBlackoutRemainingMs()` before the call, not `noteGhRateLimit`/
 * `noteGhReadBlackout` after. `readGhPool` must read straight through an
 * active blackout — it is what tells every OTHER caller (`ghGet`/`ghWrite`)
 * when the blackout ends, so gating it on the blackout it measures would
 * mean a spent budget could hide its own reset time from the thing timing
 * it. The other three callers never checked the blackout before this move
 * either (a genuine gap for `ci-runner-fallback.ts` and the backfill route,
 * left as-is: adding blackout-awareness to them is a BEHAVIOUR change, and
 * this move's contract is "no change to call counts or cadence" — plan §2's
 * "pure move" rule). `caller` attribution to the `[gh-budget] window ended`
 * books is untouched either way: it comes from `currentGhCaller()`
 * (`AsyncLocalStorage`, set by each site's own `withGhCaller` wrapper,
 * already in place before this move), never from which function performs
 * the fetch.
 */
export async function ghFetchRaw(
	method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
	url: string,
	token: string,
	opts: {
		headers: Record<string, string>;
		body?: unknown;
		timeoutMs?: number;
		/** @see this function's own doc — `readGhPool` only. */
		skipBudgetRecord?: boolean;
	}
): Promise<{ resp: Response | null; error?: string }> {
	try {
		const resp = await dialGitHub(
			url,
			{
				method,
				headers: opts.headers,
				body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
			},
			opts.timeoutMs
		);
		if (!opts.skipBudgetRecord) recordGhResponse(token, resp.status, resp.headers);
		return { resp };
	} catch (err) {
		return { resp: null, error: err instanceof Error ? err.message : String(err) };
	}
}
