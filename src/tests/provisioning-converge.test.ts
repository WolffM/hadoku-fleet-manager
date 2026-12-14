/**
 * What the controller's provisioning converger logs and pages — fleet-manager#1.
 *
 * The repair itself is exercised end to end in
 * scripts/converge-provisioning.test.mjs. This pins the policy: a change is
 * REPORTED, never paged; a deferral pages only once it has outlasted
 * DEFER_PAGE_MS; an unconverged facet pages once per REPAGE_MS; whatever
 * paged gets a recovery; and none of it is lost across a restart, because the
 * state is on disk.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { __setHostForTesting } from '../host.js';
import { testHost, testStateDir } from './install-test-host.js';
import {
	convergeProvisioningTick,
	convergeScriptPath,
	runConvergeScript,
	DEFER_PAGE_MS,
	type ConvergeDoc,
	type ConvergeRunner,
} from '../provisioning-converge.js';
import { DAY_MS as REPAGE_MS } from '../lib/job-runner.js';
import { jobRunDir, readJobRuns } from '../job-run-store.js';

let posts: string[] = [];
/** Recoveries go to the quiet ledger since #61. */
let quiet: string[] = [];
let infos: string[] = [];
let warns: string[] = [];
let results: { job: string; state: string; error?: string }[] = [];

/**
 * A pass time no other test in this file writes. Each test finds its own
 * execution-log rows by `startedAt`, and they all share one log: with
 * `Date.now() + 10` here and `Date.now() + 1` there, two tests that started
 * within a few ms of each other wrote the same `startedAt` and the second
 * read two rows (a full-suite flake, 2026-12-10). Each call is a second past
 * the last, and every test's own offsets stay well inside that second.
 */
let lastRan = 0;
function freshRan(): number {
	lastRan = Math.max(Date.now(), lastRan + 1000);
	return lastRan;
}

const STATE = join(testStateDir, 'provisioning-converge.json');

beforeEach(() => {
	posts = [];
	quiet = [];
	infos = [];
	warns = [];
	results = [];
	rmSync(STATE, { force: true });
	__setHostForTesting({
		...testHost,
		logger: { info: (m) => infos.push(m), warn: (m) => warns.push(m), error() {} },
		alerts: {
			post: async (content: string) => {
				posts.push(content);
				return { posted: true, sinkRecorded: true };
			},
			recordQuietly(content: string) {
				quiet.push(content);
			},
		},
		// See scheduled-converger.test.ts: every tick now reports to the job sink.
		jobs: {
			recordJobResult: async (job, state, _ms, opts) => {
				results.push({ job, state, error: opts?.error });
			},
		},
	});
});
afterEach(() => __setHostForTesting(testHost));

const T0 = 1_792_900_000_000;
const HOUR = 3_600_000;

const doc = (over: Partial<ConvergeDoc> = {}): ConvergeDoc => ({
	ok: true,
	planned: [],
	converged: [],
	deferred: [],
	unconverged: [],
	unreadable: [],
	changed: [],
	...over,
});
const runner =
	(d: ConvergeDoc | null, why = ''): ConvergeRunner =>
	() =>
		Promise.resolve({ doc: d, why });

const CLAW4_THROTTLE = { node: 'claw-4', facet: 'throttle' as const };

void test('a repaired drift is logged with what changed, and never paged', async () => {
	const s = await convergeProvisioningTick(
		runner(
			doc({
				converged: [{ ...CLAW4_THROTTLE, before: '1 runner(s) with the wrong env' }],
				changed: [
					{ node: 'claw-4', facet: 'throttle', changed: 'env written on 1 runner(s), 1 restarted' },
				],
			})
		),
		T0
	);
	assert.deepEqual(posts, []);
	assert.equal(s.changed, 1);
	assert.ok(
		infos.some(
			(l) => l === '[provisioning] claw-4 throttle: env written on 1 runner(s), 1 restarted'
		)
	);
	assert.ok(existsSync(STATE), 'state is written to disk');
});

void test('a deferral pages only after DEFER_PAGE_MS, once, and recovers when the node is clean', async () => {
	const deferred = doc({
		deferred: [{ node: 'claw-6', facet: 'slice', why: 'busy: actions-runner-x.service' }],
	});
	await convergeProvisioningTick(runner(deferred), T0);
	await convergeProvisioningTick(runner(deferred), T0 + DEFER_PAGE_MS - 1);
	assert.deepEqual(posts, [], 'a job running through two passes is busy, not stuck');

	await convergeProvisioningTick(runner(deferred), T0 + DEFER_PAGE_MS);
	assert.equal(posts.length, 1);
	assert.match(posts[0], /claw-6: slice drift .* deferred behind a live job for 6h/);
	assert.match(posts[0], /fleet slice --machine claw-6 --confirm --restart/);

	await convergeProvisioningTick(runner(deferred), T0 + DEFER_PAGE_MS + HOUR);
	assert.equal(posts.length, 1, 'no second page inside REPAGE_MS');

	await convergeProvisioningTick(runner(doc()), T0 + DEFER_PAGE_MS + 2 * HOUR);
	assert.equal(posts.length, 1, 'the recovery is not posted (#61)');
	assert.match(quiet[0], /claw-6: standing-runner slice provisioning converged/);
});

void test('the deferral clock survives a restart: it is read from disk, not module state', async () => {
	const deferred = doc({ deferred: [CLAW4_THROTTLE] });
	await convergeProvisioningTick(runner(deferred), T0);
	// Nothing in memory carries the clock; the next tick reads only the file.
	await convergeProvisioningTick(runner(deferred), T0 + DEFER_PAGE_MS);
	assert.equal(posts.length, 1);
});

void test('a facet that will not converge pages at once, again only after REPAGE_MS', async () => {
	const stuck = doc({
		unconverged: [{ ...CLAW4_THROTTLE, before: '1 wrong', why: 'restart failed: /home/x' }],
	});
	await convergeProvisioningTick(runner(stuck), T0);
	assert.equal(posts.length, 1);
	assert.match(posts[0], /claw-4: fleet converge-provisioning repaired throttle drift/);
	assert.match(posts[0], /restart failed: \/home\/x/);
	await convergeProvisioningTick(runner(stuck), T0 + REPAGE_MS - 1);
	assert.equal(posts.length, 1);
	await convergeProvisioningTick(runner(stuck), T0 + REPAGE_MS);
	assert.equal(posts.length, 2);
});

void test('an unreadable node is logged, never paged, and never closes an open page', async () => {
	await convergeProvisioningTick(runner(doc({ unconverged: [CLAW4_THROTTLE] })), T0);
	assert.equal(posts.length, 1);
	await convergeProvisioningTick(
		runner(doc({ unreadable: [{ node: 'claw-4', facet: 'throttle', why: 'ssh timed out' }] })),
		T0 + HOUR
	);
	assert.equal(posts.length, 1, '"I could not look" is not a recovery');
	assert.ok(warns.some((l) => l.includes('claw-4 throttle could not be read: ssh timed out')));
});

void test('a converger that produces no report pages only after DEFER_PAGE_MS, then recovers', async () => {
	await convergeProvisioningTick(runner(null, 'exit 1, no report'), T0);
	assert.deepEqual(posts, []);
	assert.ok(warns.some((l) => l.includes('no report: exit 1, no report')));
	await convergeProvisioningTick(runner(null, 'exit 1, no report'), T0 + DEFER_PAGE_MS);
	assert.equal(posts.length, 1);
	assert.match(posts[0], /has not produced a report for 6h/);
	await convergeProvisioningTick(runner(doc()), T0 + DEFER_PAGE_MS + HOUR);
	assert.equal(posts.length, 1, 'the recovery is not posted (#61)');
	assert.match(quiet[0], /reporting again/);
});

void test('the real runner refuses under node --test, and names the packaged script', async () => {
	const r = await runConvergeScript();
	assert.equal(r.doc, null);
	assert.match(r.why, /refused under node --test/);
	assert.match(convergeScriptPath(), /scripts\/converge-provisioning\.mjs$/);
	assert.ok(existsSync(convergeScriptPath()), 'the path resolves to the shipped script');
});

void test('job-runner.ts classify: ok/findings report succeeded, a first unavailable is held as skipped, broke reports failed', async () => {
	const sink: { jobState: string; verdict: unknown }[] = [];
	__setHostForTesting({
		...testHost,
		logger: { info() {}, warn() {}, error() {} },
		alerts: { post: async () => ({ posted: true, sinkRecorded: true }), recordQuietly() {} },
		jobs: {
			async recordJobResult(_jobName, jobState, _durationMs, opts) {
				sink.push({
					jobState,
					verdict: (opts?.data as Record<string, unknown> | undefined)?.verdict,
				});
			},
		},
	});

	await convergeProvisioningTick(runner(doc()), T0); // nothing outstanding
	await convergeProvisioningTick(runner(doc({ deferred: [CLAW4_THROTTLE] })), T0); // a finding, not yet paged
	await convergeProvisioningTick(
		runner(doc({ unreadable: [{ node: 'claw-4', facet: 'throttle', why: 'ssh timed out' }] })),
		T0
	);
	await convergeProvisioningTick(runner(null, 'exit 1, no report'), T0);

	assert.deepEqual(sink, [
		{ jobState: 'succeeded', verdict: 'ok' },
		{ jobState: 'succeeded', verdict: 'findings' },
		{ jobState: 'skipped', verdict: 'unavailable' },
		{ jobState: 'failed', verdict: 'broke' },
	]);
});

// fleet-manager#57. The 2026-11-05 17:28Z pass: the subcommand REPORTED, but
// claw-1's apt-security read was killed at 120 s, so the verdict was
// "could not look". It was recorded, and paged @here as `job failed`, with an
// EMPTY error: the reason sat in the report and reached only a log line.
// Since fleet-manager#71 one such pass is held; the second in a row pages.
void test('a pass whose read of a node timed out records a failure that names the timeout and the node', async () => {
	const timedOut = runner(
		doc({
			unreadable: [
				{
					node: 'claw-1',
					facet: 'apt-security',
					why: 'no answer within 120s (killed by timeout)',
				},
			],
		})
	);
	const ran = freshRan();
	await convergeProvisioningTick(runner(doc()), ran - 2); // the streak starts from a pass that ran
	results.length = 0;
	await convergeProvisioningTick(timedOut, ran - 1);
	await convergeProvisioningTick(timedOut, ran);
	assert.deepEqual(
		results.map((r) => [r.job, r.state, r.error]),
		[
			[
				'fleet:converge-provisioning',
				'skipped',
				'timed out waiting on claw-1 (apt-security): no answer within 120s (killed by timeout) — held (1/2 in a row before this pages)',
			],
			[
				'fleet:converge-provisioning',
				'failed',
				'timed out waiting on claw-1 (apt-security): no answer within 120s (killed by timeout) — could not look 2 passes in a row',
			],
		]
	);
	// The local execution-log row carries the same reason, not a blank.
	const { rows } = readJobRuns(jobRunDir(testStateDir), { job: 'fleet:converge-provisioning' });
	const mine = rows.filter((x) => Date.parse(x.startedAt) === ran);
	assert.equal(mine.length, 1);
	assert.match(mine[0].why ?? '', /timed out waiting on claw-1 \(apt-security\)/);
});

// fleet-manager#256. claw-3 went dark 2026-12-09 00:35Z; this converger paged
// `@here` at 01:11Z for it, 97 min before runner-health's own "needs hands"
// page. A node runner-health already pages, or has on its 2 h page clock, is
// named in the log and does not page from here. Any OTHER unreadable node
// still does.
void test('an unreadable node runner-health already has is not a could-not-look; any other still is', async () => {
	const downPage = join(testStateDir, 'runner-down-page.json');
	const ran = freshRan();
	writeFileSync(
		downPage,
		JSON.stringify({ 'claw-3': { since: new Date(ran - 30 * 60_000).toISOString() } })
	);
	const dark = { node: 'claw-3', facet: 'throttle' as const, why: 'No route to host' };
	try {
		await convergeProvisioningTick(runner(doc()), ran - 1); // the streak starts from a pass that ran
		results.length = 0;
		await convergeProvisioningTick(runner(doc({ unreadable: [dark] })), ran);
		await convergeProvisioningTick(runner(doc({ unreadable: [dark] })), ran + 1);
		assert.deepEqual(
			results.map((r) => r.state),
			['succeeded', 'succeeded'],
			'two passes in a row that read every node but the known-down one do not page'
		);
		assert.ok(
			infos.some((l) => l.startsWith('[provisioning] claw-3 throttle: skipped claw-3: down since')),
			infos.join('\n')
		);
		assert.deepEqual(posts, []);

		results.length = 0;
		const other = { node: 'claw-4', facet: 'throttle' as const, why: 'ssh timed out' };
		await convergeProvisioningTick(runner(doc({ unreadable: [dark, other] })), ran + 2);
		await convergeProvisioningTick(runner(doc({ unreadable: [dark, other] })), ran + 3);
		assert.deepEqual(
			results.map((r) => r.state),
			['skipped', 'failed'],
			'a node runner-health does not have pages from the second pass, as before'
		);
	} finally {
		rmSync(downPage, { force: true });
	}
});

void test('a pass that is not ok names every node it could not read, converge or wait on, and counts past four', async () => {
	const ran = freshRan();
	await convergeProvisioningTick(runner(doc()), ran - 1); // the streak starts from a pass that ran
	results.length = 0;
	await convergeProvisioningTick(
		runner(
			doc({
				unreadable: [
					{ node: 'claw-2', facet: 'slice', why: 'ssh: connect to host claw-2: No route to host' },
					{ node: 'claw-3', facet: 'throttle', why: 'ssh timed out' },
				],
				unconverged: [{ node: 'claw-4', facet: 'throttle', why: 'restart failed' }],
				deferred: [
					{ node: 'claw-5', facet: 'slice', why: 'busy: actions-runner-x.service' },
					{ node: 'claw-6', facet: 'slice', why: 'busy: actions-runner-y.service' },
				],
			})
		),
		ran
	);
	// Two nodes could not be read, so the pass could not look, findings or not
	// (fleet-manager#257): a first one is held, and the sink's error carries the
	// same reason as the execution-log row.
	assert.deepEqual(
		results.map((r) => r.state),
		['skipped']
	);
	assert.match(results[0].error ?? '', /^could not read claw-2 \(slice\).* — held \(1\/2/);
	const { rows } = readJobRuns(jobRunDir(testStateDir), { job: 'fleet:converge-provisioning' });
	const mine = rows.filter((x) => Date.parse(x.startedAt) === ran);
	assert.equal(mine.length, 1);
	assert.equal(
		mine[0].why,
		'could not read claw-2 (slice): ssh: connect to host claw-2: No route to host; ' +
			'timed out waiting on claw-3 (throttle): ssh timed out; ' +
			'claw-4 throttle did not converge: restart failed; ' +
			'claw-5 slice deferred: busy: actions-runner-x.service; and 1 more'
	);
});

// fleet-manager#257. 2026-12-09 15:16Z: claw-3 still dark, and claw-1's
// apt-security did not converge in the same pass. The finding outranked the
// unreadable node, reported `succeeded`, and the sink posted "job recovered"
// after 28 failed runs while claw-3 was still unread.
void test('a finding elsewhere never reads a dark node as a recovered job', async () => {
	const dark = { node: 'claw-3', facet: 'throttle' as const, why: 'No route to host' };
	const stuck = { node: 'claw-1', facet: 'apt-security' as const, why: 'held back' };
	const ran = freshRan();
	await convergeProvisioningTick(runner(doc()), ran - 3); // the streak starts from a pass that ran
	results.length = 0;
	await convergeProvisioningTick(runner(doc({ unreadable: [dark] })), ran - 2);
	await convergeProvisioningTick(runner(doc({ unreadable: [dark] })), ran - 1);
	await convergeProvisioningTick(runner(doc({ unreadable: [dark], unconverged: [stuck] })), ran);
	assert.deepEqual(
		results.map((r) => r.state),
		['skipped', 'failed', 'failed']
	);
	assert.match(results[2].error ?? '', /could not read claw-3 \(throttle\)/);
	assert.ok(
		posts.some((p) => p.includes('claw-1')),
		'the unconverged facet still pages on its own'
	);

	results.length = 0;
	await convergeProvisioningTick(runner(doc({ unconverged: [stuck] })), ran + 1);
	assert.deepEqual(
		results.map((r) => r.state),
		['succeeded'],
		'once every node is read again, the job has recovered'
	);
});
