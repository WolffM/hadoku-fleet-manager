/**
 * A matrix job its own run's `max-parallel` holds back is the run's wait, not
 * the fleet's (fleet-manager#268).
 *
 * cardtable's nightly Forge run 49096075604 (2026-12-13) caps forge-jvm at one
 * shard and forge-e2e at three. Every job succeeded; queue-health paged "the
 * fleet is not serving work" at 10:30 and "the fleet stopped serving" from
 * 11:10 for forge-jvm (4), which GitHub kept `queued` until forge-jvm (3)
 * ended. The times below are that run's, from the jobs API.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { tempDir } from './test-tmpdir.mjs';
import { BUILT, REPO, stateWithDecisions, sweep } from './queue-health-fixtures.mjs';
import { applyMatrixHold } from './queue-matrix-hold.mjs';
import { matrixFamily, matrixHold } from '../../dist/lib/matrix-hold.js';
import { queuedSinceOf, WEDGED_JOB_SECONDS } from './queue-health.mjs';

const LANE = ['self-hosted', 'hadoku-builder', 'jdk21', 'lane-forge'];
const at = (hms) => `2026-12-13T${hms}Z`;
const job = (id, name, status, started, completed, labels = LANE) => ({
	id,
	name,
	labels,
	status,
	created_at: at('10:03:53'),
	started_at: started ? at(started) : null,
	completed_at: completed ? at(completed) : null,
});

/** Run 49096075604 as a sweep at 11:10:16Z saw it (the first `stranded` page). */
const AT_1110 = [
	job(1, 'forge-jvm (1)', 'completed', '10:16:04', '10:46:01'),
	job(2, 'forge-jvm (2)', 'completed', '10:46:02', '11:06:27'),
	job(3, 'forge-jvm (3)', 'in_progress', '11:06:29'),
	job(4, 'forge-jvm (4)', 'queued'),
	job(11, 'forge-e2e (1)', 'completed', '10:04:02', '10:40:38'),
	job(12, 'forge-e2e (2)', 'completed', '10:04:03', '10:37:37'),
	job(13, 'forge-e2e (3)', 'completed', '10:04:02', '10:35:52'),
	job(14, 'forge-e2e (4)', 'in_progress', '10:37:48'),
	job(15, 'forge-e2e (5)', 'in_progress', '10:40:50'),
	job(16, 'forge-e2e (6)', 'completed', '10:43:02', '11:02:54'),
	job(17, 'forge-e2e (7)', 'in_progress', '11:02:55'),
	job(18, 'forge-e2e (8)', 'queued'),
	job(19, 'forge-e2e (9)', 'queued'),
	job(20, 'e2e-nightly', 'completed', '10:04:06', '10:26:27', ['self-hosted', 'lane-forge']),
];
const NOW_1110 = Date.parse(at('11:10:16'));

test('a family is its matrix name and label set; a job that is not a matrix leg has none', () => {
	assert.equal(matrixFamily({ name: 'forge-jvm (4)', labels: ['B', 'a'] }), 'forge-jvm|a,b');
	assert.equal(matrixFamily({ name: 'test (ubuntu, 22)', labels: [] }), 'test|');
	assert.equal(matrixFamily({ name: 'e2e-nightly', labels: LANE }), undefined);
});

test('every queued leg of a family running at its peak is held: the 12-13 Forge run at 11:10', () => {
	const { held, releasedAt } = matrixHold(AT_1110, { nowMs: NOW_1110 });
	assert.deepEqual(
		[...held.keys()].sort((a, b) => a - b),
		[4, 18, 19]
	);
	assert.deepEqual(held.get(4), { family: 'forge-jvm', running: 1, peak: 1 });
	assert.deepEqual(held.get(18), { family: 'forge-e2e', running: 3, peak: 3 });
	assert.equal(releasedAt.size, 0);
});

test('below its peak a family has a free slot: its queued legs wait from the drop', () => {
	// 11:12:49 forge-e2e (4) ends; at 11:12:50 the next has not started yet.
	const jobs = AT_1110.map((j) =>
		j.id === 14 ? { ...j, status: 'completed', completed_at: at('11:12:49') } : j
	);
	const { held, releasedAt } = matrixHold(jobs, { nowMs: Date.parse(at('11:12:50')) });
	assert.equal(held.has(18), false);
	assert.equal(releasedAt.get(18), Date.parse(at('11:12:49')));
	assert.equal(releasedAt.get(19), Date.parse(at('11:12:49')));
	assert.equal(held.has(4), true, 'forge-jvm is still at its peak');
});

test('the strict direction: nothing running, a wedged sibling, or a partial read holds nothing', () => {
	const idle = AT_1110.filter((j) => j.id !== 3);
	assert.equal(matrixHold(idle, { nowMs: NOW_1110 }).held.has(4), false);
	const late = NOW_1110 + (WEDGED_JOB_SECONDS + 60) * 1000;
	assert.equal(matrixHold(AT_1110, { nowMs: late }).held.has(4), false);
	assert.equal(matrixHold(AT_1110, { nowMs: NOW_1110, whole: false }).held.size, 0);
	assert.equal(matrixHold(undefined, { nowMs: NOW_1110 }).held.size, 0);
});

test('a hand-off in the same second is not two at once, and a cancelled-unstarted leg held no slot', () => {
	const jobs = [
		job(1, 'm (1)', 'completed', '10:00:00', '10:10:00'),
		job(2, 'm (2)', 'in_progress', '10:10:00'),
		job(3, 'm (3)', 'completed', '10:05:00', '10:05:00'),
		job(4, 'm (4)', 'queued'),
	];
	const { held } = matrixHold(jobs, { nowMs: Date.parse(at('10:20:00')) });
	assert.deepEqual(held.get(4), { family: 'm', running: 1, peak: 1 });
});

test('applyMatrixHold keeps only the jobs waiting for a runner, aged from their release', () => {
	const jobs = AT_1110.map((j) =>
		j.id === 14 ? { ...j, status: 'completed', completed_at: at('11:12:49') } : j
	);
	const r = { queuedJobs: jobs.filter((j) => j.status === 'queued'), queuedSince: at('10:03:53') };
	const held = applyMatrixHold(
		r,
		{ allJobs: jobs, whole: true },
		{ queuedAt: new Map(), nowMs: Date.parse(at('11:13:00')), sinceOf: queuedSinceOf }
	);
	assert.deepEqual(
		held.map((h) => h.id),
		[4]
	);
	assert.deepEqual(
		r.queuedJobs.map((j) => j.id),
		[18, 19]
	);
	assert.equal(r.queuedSince, new Date(Date.parse(at('11:12:49'))).toISOString());
	assert.equal(r.matrixHeld, undefined, 'set only when every queued job is held');

	const all = { queuedJobs: AT_1110.filter((j) => j.status === 'queued') };
	applyMatrixHold(
		all,
		{ allJobs: AT_1110, whole: true },
		{ queuedAt: new Map(), nowMs: NOW_1110, sinceOf: queuedSinceOf }
	);
	assert.deepEqual(all.queuedJobs, []);
	assert.equal(all.matrixHeld.length, 3);
});

// ---- the whole checker, against a fake `gh` ----

const RUN = 4_909_607_560;
const iso = (agoSec) => new Date(Date.now() - agoSec * 1000).toISOString().replace(/\.\d+Z$/, 'Z');

/**
 * A queued run `ageSec` old whose jobs are `legs` (`[name, status, startedAgo,
 * endedAgo]`), and an idle JIT registration carrying the lane: the dispatcher's
 * mint for a held leg that GitHub will not assign, which made isSaturated false.
 */
function fakeGh(ageSec, legs) {
	const dir = tempDir('fleet-qh-matrix-gh-');
	const bin = join(dir, 'gh');
	const created = iso(ageSec);
	const jobs = legs.map(([name, status, startedAgo, endedAgo], i) => ({
		id: 151_023_360_000 + i,
		name,
		labels: LANE,
		status,
		created_at: created,
		started_at: startedAgo === undefined ? null : iso(startedAgo),
		completed_at: endedAgo === undefined ? null : iso(endedAgo),
	}));
	const runner = { name: 'jit-fixture-node-a-idle', status: 'online', busy: false, labels: LANE };
	writeFileSync(
		bin,
		`#!${process.execPath}
const jobs = ${JSON.stringify(jobs)};
const url = process.argv[3] ?? '';
if (url.includes('status=queued')) console.log('${RUN} ${created} 7 main');
else if (url.includes('status=pending')) {}
else if (url.includes('/jobs')) {
	console.log(JSON.stringify({
		total: jobs.length,
		seen: jobs.length,
		queued: jobs.filter((j) => j.status === 'queued').map(({ id, name, labels, created_at }) => ({ id, name, labels, created_at })),
		running: jobs.filter((j) => j.status !== 'queued').length,
		inProgress: jobs.filter((j) => j.status === 'in_progress').map((j) => ({ runner: 'jit-' + j.id, name: j.name, startedAt: j.started_at })),
		jobs,
	}));
} else if (url.includes('/runners')) console.log(JSON.stringify([${JSON.stringify(runner)}]));
else if (url.includes('actions/runs?')) console.log('${RUN} queued ${created}');
else { console.error('fake gh: unexpected ' + process.argv.slice(2).join(' ')); process.exit(1); }
`
	);
	chmodSync(bin, 0o755);
	return dir;
}

/** Only this run was minted for: admission-full's "some other run" fails, as on 12-13. */
const ownMintsOnly = () =>
	stateWithDecisions([
		{
			v: 1,
			at: new Date(Date.now() - 60_000).toISOString(),
			kind: 'placed',
			outcome: 'minted',
			repo: REPO,
			runId: RUN,
			jobId: 151_023_360_003,
			winner: 'fixture-node-a',
			refused: [],
			capacity: [{ node: 'fixture-node-a', busy: 1, max: 2 }],
		},
	]);

test('the 12-13 page: a leg its own max-parallel holds past the stuck ceiling is not a casualty', (t) => {
	if (!existsSync(BUILT)) return t.skip('dist is not built');
	const r = sweep(
		fakeGh(3972, [
			['forge-jvm (1)', 'completed', 3252, 1455],
			['forge-jvm (2)', 'completed', 1454, 229],
			['forge-jvm (3)', 'in_progress', 227],
			['forge-jvm (4)', 'queued'],
		]),
		ownMintsOnly()
	);
	assert.equal(r.ok, true, JSON.stringify(r.findings));
	assert.equal(r.stranded, 0);
	assert.equal(r.matrixHeld, 1);
	assert.equal(r.matrixHeldRuns[0].jobs[0].name, 'forge-jvm (4)');
});

test('the same run under the floor-crossing 10:30 sweep is not waiting either', (t) => {
	if (!existsSync(BUILT)) return t.skip('dist is not built');
	const r = sweep(
		fakeGh(1591, [
			['forge-jvm (1)', 'in_progress', 871],
			['forge-jvm (2)', 'queued'],
			['forge-jvm (3)', 'queued'],
			['forge-jvm (4)', 'queued'],
		]),
		ownMintsOnly()
	);
	assert.equal(r.ok, true, JSON.stringify(r.findings));
	assert.equal(r.queued, 0);
	assert.equal(r.matrixHeld, 1);
});

test('a family below its peak for past the floor is waiting on the fleet, and still fails', (t) => {
	if (!existsSync(BUILT)) return t.skip('dist is not built');
	// Three ran at once; one ended 400 s ago and nothing took its slot.
	const r = sweep(
		fakeGh(1800, [
			['forge-e2e (1)', 'completed', 1790, 400],
			['forge-e2e (2)', 'in_progress', 1790],
			['forge-e2e (3)', 'in_progress', 1790],
			['forge-e2e (4)', 'queued'],
		]),
		ownMintsOnly()
	);
	assert.equal(r.ok, false);
	assert.equal(r.matrixHeld, 0);
	assert.ok(r.p95 >= 400 && r.p95 < 500, `aged from the drop, not creation: p95 ${r.p95}`);
});

test('a family with nothing running is never held: the old casualty stays a casualty', (t) => {
	if (!existsSync(BUILT)) return t.skip('dist is not built');
	const r = sweep(
		fakeGh(3972, [
			['forge-jvm (1)', 'completed', 3252, 1455],
			['forge-jvm (2)', 'queued'],
		]),
		ownMintsOnly()
	);
	assert.equal(r.ok, false);
	assert.equal(r.stranded, 1);
	assert.equal(r.matrixHeld, 0);
});
