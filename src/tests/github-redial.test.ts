import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { __setHostForTesting } from '../host.js';
import {
	FETCH_TIMEOUT_MS,
	ghFetchRaw,
	ghGet,
	ghGetConditional,
	ghWrite,
	neverConnected,
	__resetGhCacheStateForTesting,
} from '../lib/github-client.js';
import { __resetGhBlackoutForTesting } from '../lib/github-client-blackout.js';

/**
 * fleet-manager#300: from hokon a single connect to api.github.com stalls a
 * few times a day, and each stall was a runner-health read that returned
 * nothing for its tick. A call that never connected is dialled once more,
 * whatever its method, because GitHub never saw it. MUTATION: drop the retry
 * in `dialGitHub` and the first four tests fail; widen `NEVER_CONNECTED` to
 * any error and the reset test fails.
 */
const realFetch = globalThis.fetch;
let stateDir = '';
afterEach(() => {
	globalThis.fetch = realFetch;
	// Before the host goes: the cache store resolves its directory through it.
	__resetGhCacheStateForTesting();
	__setHostForTesting(null);
	__resetGhBlackoutForTesting();
	rmSync(stateDir, { recursive: true, force: true });
});

function captureWarn(): string[] {
	const lines: string[] = [];
	stateDir = mkdtempSync(join(tmpdir(), 'fm-redial-'));
	__setHostForTesting({
		logger: { info() {}, warn: (m: string) => lines.push(m), error() {} },
		alerts: { post: async () => ({ posted: false, sinkRecorded: false }), recordQuietly() {} },
		jobs: { recordJobResult: async () => {} },
		githubToken: () => 'tok',
		manifestDir: stateDir,
		stateDir,
		storeDoctorPath: stateDir,
	} as never);
	return lines;
}

/** undici's shape: `TypeError('fetch failed')` with the socket error as its cause. */
const fetchFailed = (code: string) =>
	Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });

/** Fails each call with the next queued error, then answers 200 with `body`. */
function failThenAnswer(errors: Error[], body: unknown): { calls: RequestInit[] } {
	const seen = { calls: [] as RequestInit[] };
	globalThis.fetch = (async (_url: string, init: RequestInit) => {
		seen.calls.push(init);
		const err = errors.shift();
		if (err) throw err;
		return new Response(JSON.stringify(body), { status: 200 });
	}) as typeof fetch;
	return seen;
}

test('a GET whose connect timed out is dialled again, and the re-dial is logged', async () => {
	const lines = captureWarn();
	const seen = failThenAnswer([fetchFailed('UND_ERR_CONNECT_TIMEOUT')], { total_count: 0 });
	const body = await ghGet<{ total_count: number }>(
		'/actions/runs?status=queued&per_page=30',
		'tok',
		'WolffM/r'
	);
	assert.deepEqual(body, { total_count: 0 });
	assert.equal(seen.calls.length, 2);
	// Each attempt has its own timer: the first one's abort must not end the second.
	assert.notEqual(seen.calls[0].signal, seen.calls[1].signal);
	assert.deepEqual(lines, [
		'[github] GET /repos/WolffM/r/actions/runs?status=queued&per_page=30 never connected (UND_ERR_CONNECT_TIMEOUT), dialling again',
	]);
});

test('the dispatcher poll (conditional GET) is dialled again too', async () => {
	captureWarn();
	const seen = failThenAnswer([fetchFailed('ECONNREFUSED')], { workflow_runs: [] });
	const r = await ghGetConditional('/actions/runs?status=queued', 'tok', 'WolffM/r', null);
	assert.equal(r.status, 'ok');
	assert.equal(seen.calls.length, 2);
});

test('a WRITE that never connected is dialled again: GitHub never saw it', async () => {
	captureWarn();
	const seen = failThenAnswer([fetchFailed('EAI_AGAIN')], { encoded_jit_config: 'x' });
	const r = await ghWrite(
		'POST',
		'/actions/runners/generate-jitconfig',
		'tok',
		{ name: 'n' },
		'WolffM/r'
	);
	assert.equal(r.ok, true);
	assert.equal(seen.calls.length, 2);
	assert.equal(seen.calls[1].method, 'POST');
});

test('the raw skeleton dials again as well', async () => {
	captureWarn();
	const seen = failThenAnswer([fetchFailed('ENETUNREACH')], {});
	const { resp } = await ghFetchRaw('GET', 'https://api.github.com/rate_limit', 'tok', {
		headers: {},
	});
	assert.equal(resp?.status, 200);
	assert.equal(seen.calls.length, 2);
});

test('only ONE re-dial: a second failure is the old "could not look"', async () => {
	const lines = captureWarn();
	const seen = failThenAnswer(
		[fetchFailed('UND_ERR_CONNECT_TIMEOUT'), fetchFailed('UND_ERR_CONNECT_TIMEOUT')],
		{}
	);
	assert.equal(await ghGet('/actions/runs?per_page=30', 'tok', 'WolffM/r'), null);
	assert.equal(seen.calls.length, 2);
	assert.equal(lines.length, 2);
	assert.match(lines[1], /^\[runner-health\] GET \/actions\/runs\?per_page=30 failed:/);
});

test('a failure AFTER the connect is not sent again: that request may have run', async () => {
	captureWarn();
	const seen = failThenAnswer([fetchFailed('UND_ERR_SOCKET'), fetchFailed('ECONNRESET')], {});
	const r = await ghWrite('POST', '/actions/runners/generate-jitconfig', 'tok', {}, 'WolffM/r');
	assert.deepEqual(r, { ok: false, status: 0 });
	assert.equal(seen.calls.length, 1);
	const abort = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
	assert.equal(neverConnected(abort), null);
	assert.equal(neverConnected(fetchFailed('ECONNRESET')), null);
	assert.equal(neverConnected(fetchFailed('UND_ERR_CONNECT_TIMEOUT')), 'UND_ERR_CONNECT_TIMEOUT');
});

test("an attempt's budget outlasts undici's 10 s connect timeout, so a stalled connect is re-diallable", () => {
	captureWarn();
	// At 10 s our own abort won the race and a stalled connect read as a
	// plain AbortError (measured 12-22: 10,001 ms), which is never re-dialled.
	assert.ok(FETCH_TIMEOUT_MS >= 12_000, `FETCH_TIMEOUT_MS is ${FETCH_TIMEOUT_MS}`);
});
