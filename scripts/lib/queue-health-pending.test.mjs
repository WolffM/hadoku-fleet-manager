/**
 * The whole checker against a fake `gh`, for runs GitHub lists `pending`
 * (fleet-manager#214, reopened 2026-12-08).
 *
 * 12 of the 18 failures of 2026-12-07 22:30Z to 12-08 01:40Z, and both @here
 * pages, were the `pending` finding: "run(s) listed `pending` with jobs
 * waiting for a runner". None was a run the fleet had stopped serving:
 *
 *   - cardtable CI run 47936935546 and scraper CI run 47951682268 had jobs the
 *     dispatcher refused on a full fleet. A queued run in that state is
 *     saturated; the pending listing had no such exemption.
 *   - hadoku_site `Update Packages` runs 47932787234 and 47949844382 had one
 *     job, held by its job-level concurrency group. It never waited for a
 *     runner: GitHub delivered `queued` 796 s and 1,230 s after creating it,
 *     and it started within a second.
 *
 * The unit tests beside summarisePending cannot show any of this: the fields
 * it reads are set by the script, from reads only the script makes.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { tempDir } from './test-tmpdir.mjs';
import { BUILT, NODE, REPO, stateWithDecisions, sweep } from './queue-health-fixtures.mjs';

const RUN = 4_700_000_011;
const HOLDER = 4_700_000_010;
const JOB = 146_000_000_011;
const HOLDER_JOB = 146_000_000_010;
const WORKFLOW = 11;

const iso = (agoSec) => new Date(Date.now() - agoSec * 1000).toISOString().replace(/\.\d+Z$/, 'Z');

/**
 * A `gh` that lists one `pending` run, `ageSec` old, and answers from `world`:
 *   jobs      the pending run's jobs as GitHub holds them: `[{id, name, status}]`
 *   live      the workflow's other runs: `[{id, status, jobs: [{id, name, status}]}]`
 *   total     GitHub's `total_count` for the run, when it is more than the page read
 * The two `-q` filters asked of a run's jobs get the shapes those filters produce.
 */
function fakeGh({ ageSec, jobs, live = [], total }) {
	const dir = tempDir('fleet-qh-pending-gh-');
	const bin = join(dir, 'gh');
	const created = iso(ageSec);
	const world = { created, jobs, live, total };
	writeFileSync(
		bin,
		`#!${process.execPath}
const w = ${JSON.stringify(world)};
const url = process.argv[3] ?? '';
const filter = process.argv[5] ?? '';
const jobsOf = (id) => (String(id) === '${RUN}' ? w.jobs : (w.live.find((r) => String(r.id) === String(id)) ?? { jobs: [] }).jobs);
if (url.includes('/workflows/${WORKFLOW}/runs')) {
	// GitHub's own filter: ?status= narrows, no ?status= lists every run.
	const want = /[?&]status=([a-z_]+)/.exec(url)?.[1];
	for (const r of w.live) if (!want || r.status === want) console.log(r.id);
	if (!want) console.log('${RUN}');
} else if (url.includes('status=pending')) {
	console.log('${RUN} ' + w.created + ' ${WORKFLOW} main');
} else if (url.includes('status=queued')) {
	for (const r of w.live) if (r.status === 'queued') console.log(r.id + ' ' + w.created + ' ${WORKFLOW} main');
} else if (url.includes('/jobs')) {
	const all = jobsOf(/runs\\/(\\d+)\\/jobs/.exec(url)[1]);
	if (filter.includes('{id, name, status}')) {
		console.log(JSON.stringify(all.filter((j) => j.status === 'in_progress' || j.status === 'queued')));
	} else {
		const running = all.filter((j) => j.status === 'in_progress' || j.status === 'completed');
		console.log(JSON.stringify({
			total: w.total ?? all.length,
			seen: all.length,
			queued: all.filter((j) => j.status === 'queued').map((j) => ({ id: j.id, name: j.name, labels: ['self-hosted', 'hadoku-builder'], created_at: w.created })),
			running: running.length,
			inProgress: [],
		}));
	}
} else if (url.includes('/runners')) {
	console.log('[]');
} else if (url.includes('actions/runs?')) {
	console.log('${RUN} pending ' + w.created);
} else {
	console.error('fake gh: unexpected ' + process.argv.slice(2).join(' '));
	process.exit(1);
}
`
	);
	chmodSync(bin, 0o755);
	return dir;
}

/** A decision log: another run minted onto NODE a minute ago, then `rows` for the pending run's job. */
function stateWith(rows, { delivered = [] } = {}) {
	const at = (agoSec) => new Date(Date.now() - agoSec * 1000).toISOString();
	const capacity = [{ node: NODE, busy: 2, max: 2 }];
	const state = stateWithDecisions([
		{
			v: 1,
			at: at(60),
			kind: 'placed',
			outcome: 'minted',
			repo: 'WolffM/other',
			runId: 4_700_000_099,
			jobId: 146_000_000_099,
			winner: NODE,
			refused: [],
			capacity,
		},
		...rows.map(([agoSec, kind, extra = {}]) => ({
			v: 1,
			at: at(agoSec),
			kind,
			outcome: null,
			repo: REPO,
			runId: RUN,
			jobId: JOB,
			jobName: 'check',
			winner: null,
			refused: kind === 'unplaceable' ? [{ node: NODE, reason: 'at capacity: 2/2 in flight' }] : [],
			capacity,
			...extra,
		})),
	]);
	// The queued-delivery record: present, holding only the jobs named.
	const dir = join(state, 'job-queued');
	mkdirSync(dir, { recursive: true });
	const day = new Date().toISOString().slice(0, 10);
	writeFileSync(
		join(dir, `queued-${day}.jsonl`),
		delivered.map((job) => JSON.stringify({ job, repo: REPO, at: at(500) }) + '\n').join('')
	);
	return state;
}

const QUEUED = [{ id: JOB, name: 'check', status: 'queued' }];

test('a pending run whose jobs the dispatcher refused on a full fleet is capacity, not a finding (#214)', (t) => {
	if (!existsSync(BUILT)) return t.skip('dist is not built');
	// cardtable 47936935546 at 23:20Z: every job `unplaceable`, the pool turning over.
	const r = sweep(
		fakeGh({ ageSec: 1400, jobs: QUEUED }),
		stateWith([[30, 'unplaceable']], { delivered: [JOB] })
	);
	assert.equal(r.invisible, 0, JSON.stringify(r.findings));
	assert.equal(r.saturated, 1);
	assert.deepEqual(
		{ via: r.saturatedRuns[0].via, listed: r.saturatedRuns[0].listed },
		{ via: 'dispatcher', listed: 'pending' }
	);
	assert.equal(r.ok, true, JSON.stringify(r.findings));
});

test('the same run past the stuck ceiling is a finding again, and says it was capacity', (t) => {
	if (!existsSync(BUILT)) return t.skip('dist is not built');
	// No delivery recorded, so the job is aged from its creation: 3,700 s.
	const r = sweep(fakeGh({ ageSec: 3700, jobs: QUEUED }), stateWith([[30, 'unplaceable']]));
	assert.equal(r.ok, false);
	assert.equal(r.invisible, 1);
	assert.equal(r.invisibleRuns[0].why, 'capacity, but past the stuck ceiling');
});

test('a pending run the dispatcher minted for and nothing took stays a finding, with the reason', (t) => {
	if (!existsSync(BUILT)) return t.skip('dist is not built');
	// #174's shape: the mint is ten minutes old and the job is still queued.
	const r = sweep(
		fakeGh({ ageSec: 1400, jobs: QUEUED }),
		stateWith(
			[
				[900, 'unplaceable'],
				[600, 'placed', { outcome: 'minted', winner: NODE }],
				[580, 'in-flight'],
			],
			{ delivered: [JOB] }
		)
	);
	assert.equal(r.ok, false);
	assert.equal(r.invisible, 1);
	assert.match(r.invisibleRuns[0].why, /^check \(146000000011\): latest row `in-flight` at /);
	assert.match(
		r.findings[0],
		/run 4700000011 \d+s \(check \(146000000011\): latest row `in-flight`/
	);
});

test('a pending run the dispatcher never looked at stays a finding (#6)', (t) => {
	if (!existsSync(BUILT)) return t.skip('dist is not built');
	const r = sweep(fakeGh({ ageSec: 900, jobs: QUEUED }), stateWith([], { delivered: [JOB] }));
	assert.equal(r.ok, false);
	assert.equal(r.invisibleRuns[0].why, `job ${JOB}: no dispatcher row`);
});

test('a pending run whose only job its job-level group holds (`pending`) waits on no runner (#214)', (t) => {
	if (!existsSync(BUILT)) return t.skip('dist is not built');
	// hadoku_site Update Packages 47932787234 at 22:30Z: one job, not yet `queued`.
	const r = sweep(
		fakeGh({ ageSec: 645, jobs: [{ id: JOB, name: 'update', status: 'pending' }] }),
		stateWith([])
	);
	assert.equal(r.invisible, 0, JSON.stringify(r.findings));
	assert.deepEqual(r.heldRuns, [
		{
			repo: REPO,
			id: String(RUN),
			ageSec: r.heldRuns[0].ageSec,
			why: 'no job queued for a runner',
		},
	]);
	assert.equal(r.ok, true, JSON.stringify(r.findings));
});

test('a jobs page that is not the whole run proves nothing about the jobs it left out', (t) => {
	if (!existsSync(BUILT)) return t.skip('dist is not built');
	// 100 jobs a page: a queued job past the first page would read as "none queued".
	const r = sweep(
		fakeGh({ ageSec: 645, jobs: [{ id: JOB, name: 'update', status: 'pending' }], total: 140 }),
		stateWith([])
	);
	assert.equal(r.ok, false);
	assert.deepEqual(r.heldRuns, []);
	assert.equal(r.invisible, 1);
});

test('a group holder that is itself waiting for a runner still holds the group (#214)', (t) => {
	if (!existsSync(BUILT)) return t.skip('dist is not built');
	// Update Packages 47949844382 at 00:10Z: the holder's job was delivered and
	// refused on a full fleet for 17 min, so its run was `queued`, not `in_progress`.
	const live = [
		{ id: HOLDER, status: 'queued', jobs: [{ id: HOLDER_JOB, name: 'update', status: 'queued' }] },
	];
	const r = sweep(
		fakeGh({ ageSec: 553, jobs: [{ id: JOB, name: 'update', status: 'queued' }], live }),
		stateWith([], { delivered: [HOLDER_JOB] })
	);
	assert.equal(r.invisible, 0, JSON.stringify(r.findings));
	assert.equal(r.groupHeld, 1);
	assert.equal(r.heldRuns[0].why, 'job concurrency group');
});

test('with no live holder, an undelivered queued job in a pending run is still a finding (#133)', (t) => {
	if (!existsSync(BUILT)) return t.skip('dist is not built');
	const r = sweep(
		fakeGh({ ageSec: 553, jobs: [{ id: JOB, name: 'update', status: 'queued' }] }),
		stateWith([])
	);
	assert.equal(r.ok, false);
	assert.equal(r.invisible, 1);
});
