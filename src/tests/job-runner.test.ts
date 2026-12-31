/**
 * The generic automation runner (wave 5e lane B): the spawn-classify, pager
 * ledger, schedule and job-sink primitives shared by `createConverger`
 * (scheduled-converger.ts) and the ported `claw-reboot.ts`. Their own
 * behaviour is pinned by scheduled-converger.test.ts, provisioning-converge.
 * test.ts, hosting-converge.test.ts and claw-reboot.test.ts; this file pins
 * the primitives those tests build on, in isolation.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { __setHostForTesting } from '../host.js';
import { flushWrites } from '../lib/atomic-json.js';
import { testHost } from './install-test-host.js';
import { jobRunDir, readJobRuns } from '../job-run-store.js';
import { tempDir, cleanupTempDirs } from './tmpdir.js';
import {
	classifyMissingDoc,
	computeFirstDelayMs,
	createOverlapGuard,
	createPager,
	DAY_MS,
	finishTick,
	HOUR_MS,
	hours,
	repageDue,
	reportJobResult,
	scheduleRepeating,
} from '../lib/job-runner.js';
import { STREAK_FILE, __resetUnavailableStreaksForTesting } from '../lib/unavailable-streak.js';

let jobResults: {
	jobName: string;
	jobState: string;
	durationMs: number;
	opts?: Record<string, unknown>;
}[] = [];
let warns: string[] = [];

beforeEach(() => {
	jobResults = [];
	warns = [];
	__setHostForTesting({
		...testHost,
		logger: { info() {}, warn: (m) => warns.push(m), error() {} },
		jobs: {
			async recordJobResult(jobName, jobState, durationMs, opts) {
				jobResults.push({ jobName, jobState, durationMs, opts });
			},
		},
	});
});
afterEach(() => {
	__setHostForTesting(testHost);
	__resetUnavailableStreaksForTesting();
	cleanupTempDirs();
});

void test('classifyMissingDoc: a numeric exit with no signal ran to completion and produced nothing — broke', () => {
	assert.equal(classifyMissingDoc('exit 0, no report'), 'broke');
	assert.equal(classifyMissingDoc('exit 1, no report'), 'broke');
	assert.equal(classifyMissingDoc('exit 1, unparseable (Unexpected token)'), 'broke');
});

void test('classifyMissingDoc: never started, or killed before it reported — unavailable', () => {
	assert.equal(classifyMissingDoc('could not start: ENOENT, no report'), 'unavailable');
	assert.equal(classifyMissingDoc('exit null (SIGTERM), no report'), 'unavailable');
	assert.equal(classifyMissingDoc('refused under node --test (inject a runner)'), 'unavailable');
});

void test('classifyMissingDoc: "could not look" is never read as ok or findings — it is one of exactly two verdicts', () => {
	for (const why of [
		'exit 0, no report',
		'could not start: boom, no report',
		'exit null (SIGTERM), no report',
	]) {
		assert.ok(['unavailable', 'broke'].includes(classifyMissingDoc(why)));
	}
});

void test('hours: rounds ms to the nearest hour, as every page/recovery message quotes it', () => {
	assert.equal(hours(3_600_000), '1h');
	assert.equal(hours(21_600_000), '6h');
	assert.equal(hours(1_800_000), '1h'); // Math.round(0.5) rounds up
});

void test('HOUR_MS/DAY_MS: the two duration literals every repage constant migrated onto', () => {
	assert.equal(HOUR_MS, 3_600_000);
	assert.equal(DAY_MS, 86_400_000);
	assert.equal(DAY_MS, 24 * HOUR_MS);
});

void test('repageDue: no previous page is always due, including an unparseable stamp', () => {
	assert.equal(repageDue(undefined, 1000, 500), true);
	assert.equal(repageDue('not a date', 1000, 500), true);
});

void test('repageDue: due at and past the window, not due a moment before it', () => {
	assert.equal(repageDue(new Date(0).toISOString(), 499, 500), false);
	assert.equal(repageDue(new Date(0).toISOString(), 500, 500), true);
	assert.equal(repageDue(new Date(0).toISOString(), 501, 500), true);
});

void test("repageDue: createPager's own debounce is this function — breaking the boundary fails here first", async () => {
	// Pins the one thing `createPager` delegates: its `page()` must refuse
	// exactly when `repageDue` says no, and nothing else. A `page()` that
	// re-implemented the comparison by hand could drift from this without
	// either test alone catching it.
	const paged: Record<string, string> = { k: new Date(0).toISOString() };
	let posts = 0;
	const pager = createPager({
		paged,
		now: 499,
		repageMs: 500,
		post: async () => {
			posts++;
		},
		source: 'x',
		persist: () => undefined,
	});
	await pager.page('k', 'too soon');
	assert.equal(posts, 0);
	assert.equal(repageDue(paged.k, 499, 500), false, 'the two must agree');
});

void test('createPager: a key pages once, is silent inside repageMs, and pages again past it', async () => {
	const posts: { content: string; source: string }[] = [];
	const paged: Record<string, string> = {};
	const post = async (content: string, source: string) => {
		posts.push({ content, source });
	};

	const p1 = createPager({
		paged,
		now: 0,
		repageMs: 1000,
		post,
		source: 'x',
		persist: () => undefined,
	});
	await p1.page('k', 'first');
	assert.equal(posts.length, 1);
	assert.equal(p1.counts.pages, 1);

	const p2 = createPager({
		paged,
		now: 500,
		repageMs: 1000,
		post,
		source: 'x',
		persist: () => undefined,
	});
	await p2.page('k', 'second — too soon');
	assert.equal(posts.length, 1, 'inside repageMs: silent');

	const p3 = createPager({
		paged,
		now: 1000,
		repageMs: 1000,
		post,
		source: 'x',
		persist: () => undefined,
	});
	await p3.page('k', 'third — repageMs elapsed');
	assert.equal(posts.length, 2);
	assert.deepEqual(
		posts.map((p) => p.content),
		['first', 'third — repageMs elapsed']
	);
});

void test('createPager: recover is a no-op without an open page, and clears one that is open', async () => {
	const posts: string[] = [];
	const paged: Record<string, string> = {};
	const post = async (content: string) => {
		posts.push(content);
	};

	const p1 = createPager({
		paged,
		now: 0,
		repageMs: 1000,
		post,
		source: 'x',
		persist: () => undefined,
	});
	await p1.recover('k', 'no-op');
	assert.deepEqual(posts, []);
	assert.equal(p1.counts.recoveries, 0);

	await p1.page('k', 'paged');
	const p2 = createPager({
		paged,
		now: 100,
		repageMs: 1000,
		post,
		source: 'x',
		persist: () => undefined,
	});
	await p2.recover('k', 'cleared');
	assert.deepEqual(posts, ['paged', 'cleared']);
	assert.equal(p2.counts.recoveries, 1);
	assert.equal(paged.k, undefined, 'the ledger entry is gone once recovered');
});

void test('createPager: every page and recovery it sends is persisted straight after the post, even a failed one', async () => {
	const paged: Record<string, string> = {};
	const events: string[] = [];
	let failNext = false;
	const post = async (content: string) => {
		events.push(`post ${content}`);
		if (failNext) throw new Error('sink down');
	};
	const persist = (): void => {
		events.push(`persist ${JSON.stringify(paged)}`);
	};

	const p1 = createPager({ paged, now: 0, repageMs: 1000, post, source: 'x', persist });
	await p1.page('k', 'paged');
	await p1.page('k', 'suppressed');
	const p2 = createPager({ paged, now: 100, repageMs: 1000, post, source: 'x', persist });
	await p2.recover('k', 'cleared');
	failNext = true;
	await assert.rejects(p2.page('j', 'sink fails'));
	assert.deepEqual(events, [
		'post paged',
		`persist {"k":"${new Date(0).toISOString()}"}`,
		// Suppressed: nothing posted, nothing written.
		'post cleared',
		'persist {}',
		'post sink fails',
		`persist {"j":"${new Date(100).toISOString()}"}`,
	]);
});

void test('computeFirstDelayMs: never sooner than firstPassMinMs, even with no prior run', () => {
	const cfg = { intervalMs: 60_000, firstPassMinMs: 5_000 };
	assert.equal(computeFirstDelayMs(cfg, null, 0), 5_000);
});

void test('computeFirstDelayMs: due one interval after the last run on disk', () => {
	const cfg = { intervalMs: 60_000, firstPassMinMs: 5_000 };
	const now = 1_000_000;
	const last = new Date(now - 20_000).toISOString();
	assert.equal(computeFirstDelayMs(cfg, last, now), 40_000);
});

void test('computeFirstDelayMs: an overdue last run still waits at least firstPassMinMs', () => {
	const cfg = { intervalMs: 60_000, firstPassMinMs: 5_000 };
	const now = 1_000_000;
	const last = new Date(now - 120_000).toISOString(); // two intervals overdue
	assert.equal(computeFirstDelayMs(cfg, last, now), 5_000);
});

void test('scheduleRepeating: fires at firstInMs, then on every intervalMs, until stopped', async () => {
	let calls = 0;
	const job = scheduleRepeating(5, 10, () => {
		calls++;
	});
	await delay(8);
	assert.equal(calls, 1, 'the first pass fired');
	await delay(10);
	assert.equal(calls, 2, 'one interval later, a second pass fired');
	job.stop();
	await delay(15);
	assert.equal(calls, 2, 'stopped: no further pass fires');
});

void test('createOverlapGuard: a second run() while the first is in flight is a no-op', async () => {
	let starts = 0;
	let resolveFirst: (() => void) | undefined;
	const guard = createOverlapGuard();

	guard.run(
		() =>
			new Promise<void>((res) => {
				starts++;
				resolveFirst = res;
			})
	);
	guard.run(async () => {
		starts++;
	});
	assert.equal(starts, 1, 'the in-flight pass blocked the second call');

	resolveFirst?.();
	await delay(5);
	guard.run(async () => {
		starts++;
	});
	await delay(5);
	assert.equal(starts, 2, 'once the first pass finished, a new one is allowed');
});

void test('finishTick/reportJobResult: ok and findings report succeeded; a first unavailable is held as skipped; broke reports failed', async () => {
	await finishTick({ jobName: 'x', intervalMs: 60_000, now: 0, verdict: 'ok', durationMs: 5 });
	await finishTick({
		jobName: 'x',
		intervalMs: 60_000,
		now: 0,
		verdict: 'findings',
		durationMs: 5,
	});
	await finishTick({
		jobName: 'x',
		intervalMs: 60_000,
		now: 0,
		verdict: 'unavailable',
		durationMs: 5,
		why: 'ssh timeout',
	});
	await finishTick({
		jobName: 'x',
		intervalMs: 60_000,
		now: 0,
		verdict: 'broke',
		durationMs: 5,
		why: 'exit 1, no report',
	});

	assert.deepEqual(
		jobResults.map((r) => r.jobState),
		['succeeded', 'succeeded', 'skipped', 'failed']
	);
	assert.equal(jobResults[2].opts?.error, 'ssh timeout — held (1/2 in a row before this pages)');
	assert.equal(jobResults[3].opts?.error, 'exit 1, no report');
	// A succeeded tick carries no `error`, even though the verdict still
	// travels in `data` so a reader can tell `ok` apart from `findings`.
	assert.equal(jobResults[0].opts?.error, undefined);
	assert.deepEqual((jobResults[0].opts?.data as Record<string, unknown>).verdict, 'ok');
	assert.deepEqual((jobResults[1].opts?.data as Record<string, unknown>).verdict, 'findings');
});

void test('reportJobResult: a sink failure is logged and never thrown', async () => {
	__setHostForTesting({
		...testHost,
		logger: { info() {}, warn: (m) => warns.push(m), error() {} },
		jobs: {
			recordJobResult: () => Promise.reject(new Error('sink is down')),
		},
	});
	await assert.doesNotReject(() => reportJobResult('x', 'ok', 0));
	assert.ok(warns.some((w) => w.includes('sink is down')));
});

const blind = (jobName: string, why = 'GraphQL: aborted') =>
	finishTick({
		jobName,
		intervalMs: 60_000,
		now: Date.now(),
		verdict: 'unavailable',
		durationMs: 1,
		why,
	});

void test('unavailable streak: one could-not-look is held, the second in a row pages with the count and the reason (fleet-manager#71)', async () => {
	await blind('streak-a');
	await blind('streak-a', 'HTTP 502: bad gateway');
	await blind('streak-a', 'HTTP 502: bad gateway');
	assert.deepEqual(
		jobResults.map((r) => [
			r.jobState,
			r.opts?.error,
			(r.opts?.data as { consecutive?: number }).consecutive,
		]),
		[
			['skipped', 'GraphQL: aborted — held (1/2 in a row before this pages)', 1],
			['failed', 'HTTP 502: bad gateway — could not look 2 passes in a row', 2],
			// A read that stays broken keeps paging; the hold never swallows it.
			['failed', 'HTTP 502: bad gateway — could not look 3 passes in a row', 3],
		]
	);
});

void test('unavailable streak: a pass that ran clears it, so blips spread apart never page', async () => {
	for (const verdict of ['ok', 'findings'] as const) {
		await blind(`streak-${verdict}`);
		await finishTick({
			jobName: `streak-${verdict}`,
			intervalMs: 60_000,
			now: 0,
			verdict,
			durationMs: 1,
		});
		await blind(`streak-${verdict}`);
	}
	assert.deepEqual(
		jobResults.map((r) => r.jobState),
		['skipped', 'succeeded', 'skipped', 'skipped', 'succeeded', 'skipped']
	);
});

void test('unavailable streak: broke is never held, and resets the streak like any pass that ran', async () => {
	await blind('streak-broke');
	await finishTick({
		jobName: 'streak-broke',
		intervalMs: 60_000,
		now: 0,
		verdict: 'broke',
		durationMs: 1,
		why: 'exit 1, no report',
	});
	await blind('streak-broke');
	assert.deepEqual(
		jobResults.map((r) => r.jobState),
		['skipped', 'failed', 'skipped']
	);
});

void test('unavailable streak: counted per job, and survives a restart because it lives in stateDir', async () => {
	const dir = tempDir('streak-');
	__setHostForTesting({
		...testHost,
		stateDir: dir,
		logger: { info() {}, warn: (m) => warns.push(m), error() {} },
		jobs: {
			async recordJobResult(jobName, jobState, durationMs, opts) {
				jobResults.push({ jobName, jobState, durationMs, opts });
			},
		},
	});
	await blind('streak-x');
	await blind('streak-y');
	await flushWrites();
	assert.deepEqual(JSON.parse(readFileSync(join(dir, STREAK_FILE), 'utf8')), {
		'streak-x': 1,
		'streak-y': 1,
	});
	__resetUnavailableStreaksForTesting(); // the process restarted; only the file remains
	await blind('streak-x');
	assert.deepEqual(
		jobResults.map((r) => `${r.jobName}:${r.jobState}`),
		['streak-x:skipped', 'streak-y:skipped', 'streak-x:failed']
	);
	// The local ledger says could-not-look every time, held or not.
	const { rows } = readJobRuns(jobRunDir(dir));
	assert.deepEqual(
		rows.map((r) => r.verdict),
		['could-not-look', 'could-not-look', 'could-not-look']
	);
	// What happened, not the paging decision: the hold is the remote sink's alone.
	assert.deepEqual(
		rows.map((r) => r.why),
		['GraphQL: aborted', 'GraphQL: aborted', 'GraphQL: aborted']
	);
	assert.deepEqual(warns, []);
});

void test('unavailable streak: the second pass counts from the first even while the file still holds an older write', async () => {
	// The file is written behind the count. An older write that has landed says
	// 0 for this job; reading it back made every pass the first, and the hold
	// never paged (seen as a 1-in-N red in provisioning-converge.test.ts).
	const dir = tempDir('streak-lag-');
	__setHostForTesting({
		...testHost,
		stateDir: dir,
		logger: { info() {}, warn: (m) => warns.push(m), error() {} },
		jobs: {
			async recordJobResult(jobName, jobState, durationMs, opts) {
				jobResults.push({ jobName, jobState, durationMs, opts });
			},
		},
	});
	await blind('streak-lag');
	// What a slow disk leaves behind: the file as it was before that count.
	await flushWrites();
	writeFileSync(join(dir, STREAK_FILE), '{}');
	await blind('streak-lag');
	assert.deepEqual(
		jobResults.map((r) => r.jobState),
		['skipped', 'failed']
	);
});

void test('unavailable streak: a store it cannot write still counts, in memory, and says so', async () => {
	const dir = tempDir('streak-ro-');
	writeFileSync(join(dir, 'blocker'), '');
	__setHostForTesting({
		...testHost,
		// A FILE where the state directory should be: every write under it fails.
		stateDir: join(dir, 'blocker'),
		logger: { info() {}, warn: (m) => warns.push(m), error() {} },
		jobs: {
			async recordJobResult(jobName, jobState, durationMs, opts) {
				jobResults.push({ jobName, jobState, durationMs, opts });
			},
		},
	});
	await blind('streak-ro');
	await blind('streak-ro');
	assert.deepEqual(
		jobResults.map((r) => r.jobState),
		['skipped', 'failed']
	);
	await flushWrites();
	assert.ok(warns.some((w) => w.includes('counting in memory only')));
});

void test('liveness: a scheduled job is registered at once, and a finished tick marks it ok', async () => {
	const { getFleetLiveness, __resetLivenessForTesting } = await import('../lib/liveness.js');
	const { scheduleRepeating, finishTick } = await import('../lib/job-runner.js');
	__resetLivenessForTesting();
	const job = scheduleRepeating(60 * 60_000, 30 * 60_000, () => {}, 'test-job');
	try {
		const pending = getFleetLiveness().loops.find((l) => l.name === 'test-job');
		assert.equal(
			pending?.status,
			'pending',
			'registered before its first pass, so it is pending, never absent'
		);
		assert.equal(pending?.lastTickAt, null);
		await finishTick({
			jobName: 'test-job',
			intervalMs: 30 * 60_000,
			now: Date.now(),
			verdict: 'ok',
			durationMs: 1,
		});
		const ok = getFleetLiveness().loops.find((l) => l.name === 'test-job');
		assert.equal(ok?.status, 'ok');
		assert.notEqual(ok?.lastTickAt, null);
	} finally {
		job.stop();
		__resetLivenessForTesting();
	}
});

// ---------------------------------------------------------------------------
// T7 (plan §6.2/§7.3): finishTick's own write to the LOCAL job-run-store,
// independent of the remote `recordJobResult` sink pinned above. Every test
// here installs its own `stateDir` (a fresh tempDir) so rows from one test
// can never be read back by another.
// ---------------------------------------------------------------------------

function withJobRunStateDir(): string {
	const dir = tempDir('job-runner-sink-');
	__setHostForTesting({
		...testHost,
		logger: { info() {}, warn: (m) => warns.push(m), error() {} },
		jobs: {
			async recordJobResult(jobName, jobState, durationMs, opts) {
				jobResults.push({ jobName, jobState, durationMs, opts });
			},
		},
		stateDir: dir,
	});
	return dir;
}

void test("finishTick: ok/findings/unavailable/broke each write exactly one job-run-store row, mapped to the store's own four verdicts", async () => {
	const dir = withJobRunStateDir();
	// Real-ish timestamps, not epoch-1970: `appendJobRun` prunes against the
	// REAL `Date.now()` on every call, so a 1970 `startedAt` would read as
	// 90+ days expired the moment the NEXT row is appended, and each call
	// would delete the day file the previous one just wrote.
	const base = Date.now();
	await finishTick({ jobName: 'x', intervalMs: 60_000, now: base, verdict: 'ok', durationMs: 5 });
	await finishTick({
		jobName: 'x',
		intervalMs: 60_000,
		now: base + 1,
		verdict: 'findings',
		durationMs: 5,
	});
	await finishTick({
		jobName: 'x',
		intervalMs: 60_000,
		now: base + 2,
		verdict: 'unavailable',
		durationMs: 5,
		why: 'ssh timeout',
	});
	await finishTick({
		jobName: 'x',
		intervalMs: 60_000,
		now: base + 3,
		verdict: 'broke',
		durationMs: 5,
		why: 'exit 1, no report',
	});

	const read = readJobRuns(jobRunDir(dir), { job: 'x' });
	assert.equal(read.badLines, 0);
	assert.equal(read.rows.length, 4, 'one row per finishTick call');
	const byStartedAt = [...read.rows].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
	assert.deepEqual(
		byStartedAt.map((r) => r.verdict),
		['ok', 'findings', 'could-not-look', 'error']
	);
	assert.equal(byStartedAt[2].why, 'ssh timeout');
	assert.equal(byStartedAt[3].why, 'exit 1, no report');
	assert.ok(
		byStartedAt.every((r) => r.kind === 'converger'),
		'every call site today is a converger'
	);
});

void test('finishTick: an explicit `kind` is honoured, for whatever a future gate/recorder caller passes', async () => {
	const dir = withJobRunStateDir();
	await finishTick({
		jobName: 'x',
		intervalMs: 60_000,
		now: 1000,
		verdict: 'ok',
		durationMs: 1,
		kind: 'gate',
	});
	const read = readJobRuns(jobRunDir(dir), { job: 'x' });
	assert.equal(read.rows[0]?.kind, 'gate');
});

void test('finishTick: a job-run-store write failure is logged and never thrown, and the remote sink still runs', async () => {
	const dir = withJobRunStateDir();
	// Block job-run-store's own mkdirSync: a FILE sits where it wants a directory.
	writeFileSync(join(dir, 'job-runs'), 'not a directory');

	await assert.doesNotReject(() =>
		finishTick({ jobName: 'x', intervalMs: 60_000, now: 1000, verdict: 'ok', durationMs: 1 })
	);
	assert.ok(
		warns.some((w) => w.includes('job-run-store')),
		'the failure must be said, not swallowed silently'
	);
	assert.equal(jobResults.length, 1, 'the remote sink is a separate call and still ran');
	assert.equal(jobResults[0].jobState, 'succeeded');
});

// fleet-manager#361, the 2026-12-30 replay: the fleet outage was raised at
// 06:58:05Z and over at 07:08:02Z; hosting-converge could not look at 07:01Z
// and 07:06Z, and the second paged `@here job failed`. Inside a raised outage
// neither may fail or count; once the fleet answers, the streak starts at 1.
void test('finishTick: could-not-look inside a fleet outage is held and NOT counted; after the over it counts from 1', async () => {
	const { setFleetOutage, __resetFleetOutageStoreForTesting } =
		await import('../fleet-outage-store.js');
	const iso = (ms: number) => new Date(ms).toISOString();
	const dark = { dark: ['claw-1', 'claw-2', 'claw-4'], total: 3, outage: true, raised: true };
	const tickAt = (durationMs: number) =>
		finishTick({
			jobName: 'fleet:hosting-converge',
			intervalMs: 300_000,
			now: Date.now() - durationMs,
			verdict: 'unavailable',
			durationMs,
			why: 'could not read claw-8 (hosting:cardtable): cannot be reached',
		});
	try {
		setFleetOutage({ ...dark, at: iso(Date.now()), since: iso(Date.now() - 60_000) });
		await tickAt(3_222);
		await tickAt(3_124);
		// The fleet answers. A pass that BEGAN in the dark and ends after the over is still held.
		setFleetOutage({
			...dark,
			at: iso(Date.now() - 1_000),
			since: null,
			dark: [],
			outage: false,
			raised: false,
		});
		await tickAt(60_000);
		// A pass that began after the over and still cannot look is judged on its own: 1, then 2.
		await tickAt(5);
		await tickAt(5);
		assert.deepEqual(
			jobResults.map((r) => r.jobState),
			['skipped', 'skipped', 'skipped', 'skipped', 'failed']
		);
		for (const r of jobResults.slice(0, 2))
			assert.match(String(r.opts?.error), /^held: fleet outage, 3 of 3 .*: could not read claw-8/);
		assert.match(
			String(jobResults[2].opts?.error),
			/^held: this pass began while the fleet was dark/
		);
		for (const r of jobResults.slice(0, 3))
			assert.equal((r.opts?.data as Record<string, unknown>).consecutive, undefined);
		assert.match(String(jobResults[3].opts?.error), /held \(1\/2 in a row before this pages\)$/);
		assert.equal((jobResults[4].opts?.data as Record<string, unknown>).consecutive, 2);
	} finally {
		__resetFleetOutageStoreForTesting();
	}
});
