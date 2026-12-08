/**
 * fleet-manager#214: on the JIT fleet a run the dispatcher refuses because
 * every node that could take it is running work has no runner registration
 * for isSaturated to read, so it went into the p95 and a full fleet paged
 * "the fleet is not serving work" (2026-12-04 20:11Z and 22:01Z). These rows
 * are cut from that night's decision log: bomberman's game-check, run
 * 47431468159, refused at 22:03:10Z.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { admitMint } from '../../dist/runners/ephemeral-admission.js';
import { refusalFor } from '../../dist/runners/placement-refusal.js';
import { summariseQueue, queueFindings } from './queue-health.mjs';
import {
	SERVING_WINDOW_MS,
	SLOT_GRACE_MS,
	SNAPSHOT_FRESH_MS,
	admissionFullJudgement,
	admissionFullVerdicts,
	classifyRefusal,
} from './queue-admission-full.mjs';

// Ages are relative to now, as the gate measures them; the 12-04 row was taken at 22:03:33Z.
const NOW = Date.now();
const at = (sec) => new Date(NOW - sec * 1000).toISOString();
const RUN = '47431468159';
const JOB = 145385574577;
const OTHER_RUN = 47434578417;

const fig = (node, busy, max) => ({ node, busy, max });
const CAPACITY = [
	fig('claw-4', 0, 1),
	fig('claw-5', 0, 2),
	fig('claw-1', 1, 1),
	fig('claw-3', 1, 1),
	fig('hokon', 1, 4),
	fig('claw-8', 1, 2),
	fig('claw-2', 2, 2),
	fig('claw-10', 2, 2),
	fig('claw-6', 3, 2),
	fig('claw-9', 4, 4),
];
const FLOOR =
	"placement: job game-check's known floor is 13596MB — every run that produced it was itself capped";
const REFUSED = [
	{
		node: 'claw-4',
		reason: 'drained: training: fleet qualify: disk-burnin (returns when the window ends)',
	},
	{ node: 'claw-5', reason: FLOOR },
	{ node: 'claw-1', reason: 'at capacity: 1/1 in flight' },
	{ node: 'claw-3', reason: 'at capacity: 1/1 in flight' },
	{ node: 'hokon', reason: 'does not carry self-hosted, hadoku-builder' },
	{ node: 'claw-8', reason: FLOOR },
	{ node: 'claw-2', reason: 'at capacity: 2/2 in flight' },
	{ node: 'claw-10', reason: 'at capacity: 2/2 in flight' },
	{ node: 'claw-6', reason: 'at capacity: 3/2 in flight' },
	{ node: 'claw-9', reason: 'at capacity: 4/4 in flight' },
];
const held = (sec, over = {}) => ({
	at: at(sec),
	kind: 'held',
	runId: Number(RUN),
	jobId: JOB,
	refused: REFUSED,
	capacity: CAPACITY,
	...over,
});
const minted = (sec, winner = 'claw-9', runId = OTHER_RUN, outcome = 'minted') => ({
	at: at(sec),
	kind: 'placed',
	runId,
	jobId: 1,
	winner,
	outcome,
	refused: [],
	capacity: CAPACITY,
});
const jobs = (ids = [JOB]) => new Map([[RUN, ids]]);

test('the 12-04 game-check row: every eligible node running work, the pool turning over — full', () => {
	const v = admissionFullVerdicts([held(23), minted(40)], jobs(), NOW);
	const got = v.get(RUN);
	assert.ok(got, 'admission-full');
	assert.deepEqual(got.busyNodes, ['claw-1', 'claw-10', 'claw-2', 'claw-3', 'claw-6', 'claw-9']);
	assert.match(got.refusals, /claw-9: at capacity: 4\/4 in flight/);
});

test('the refusal may be old: the probe backoff does not re-record an unchanged node set', () => {
	assert.ok(admissionFullVerdicts([held(1800), minted(40)], jobs(), NOW).has(RUN));
});

test('no other run minted inside the serving window: not full — that is the outage shape', () => {
	assert.equal(admissionFullVerdicts([held(23)], jobs(), NOW).size, 0, 'nothing minted');
	const stale = minted(SERVING_WINDOW_MS / 1000 + 30);
	assert.equal(admissionFullVerdicts([stale, held(23)], jobs(), NOW).size, 0, 'too long ago');
	const failed = minted(40, 'claw-9', OTHER_RUN, 'mint-failed');
	assert.equal(admissionFullVerdicts([held(23), failed], jobs(), NOW).size, 0, 'a failed mint');
	const self = minted(40, 'claw-9', Number(RUN));
	assert.equal(admissionFullVerdicts([held(23), self], jobs(), NOW).size, 0, 'only itself');
});

test('a node refused at capacity that has since gone idle, and nothing was minted onto it: not full', () => {
	const idle = CAPACITY.map((f) => (f.node === 'claw-1' ? fig('claw-1', 0, 1) : f));
	const now = { ...minted(30), capacity: idle };
	assert.equal(admissionFullVerdicts([held(600), now], jobs(), NOW).size, 0);
	// claw-8 on 12-04: busy 0/2 at 20:00:18 and minted onto in the same second.
	const refilled = { ...minted(20, 'claw-1'), capacity: idle };
	assert.ok(admissionFullVerdicts([held(600), refilled], jobs(), NOW).has(RUN));
});

test('figures older than the snapshot window say nothing about now: not full', () => {
	const old = SNAPSHOT_FRESH_MS / 1000 + 30;
	assert.equal(admissionFullVerdicts([held(old + 10), minted(old)], jobs(), NOW).size, 0);
});

test('a refusal that is not load or unfitness keeps the run in the p95', () => {
	for (const reason of [
		'unhealthy or quarantined',
		'space: /tmp has 900MB free, under the 2048MB floor',
		'jitconfig is unreadable: boom',
	]) {
		const refused = [...REFUSED.slice(1), { node: 'claw-4', reason }];
		assert.equal(
			admissionFullVerdicts([held(23, { refused }), minted(40)], jobs(), NOW).size,
			0,
			reason
		);
	}
});

test('at capacity with fewer jobs running than slots is a charge, not load: not full', () => {
	const phantom = CAPACITY.map((f) => (f.node === 'claw-9' ? fig('claw-9', 1, 4) : f));
	const row = held(23, { capacity: phantom });
	assert.equal(admissionFullVerdicts([row, minted(40)], jobs(), NOW).size, 0);
});

test('memory refused on an idle node is a fault (tmpfs debris), not load', () => {
	const mem =
		'memory: 3100MB free, this repo peaks at 3400MB, would leave -300MB against a 1536MB floor';
	assert.equal(classifyRefusal(mem, fig('claw-6', 0, 2)), 'open');
	assert.equal(classifyRefusal(mem, fig('claw-6', 1, 2)), 'load');
	assert.equal(classifyRefusal(mem, undefined), 'open', 'no figures: cannot tell');
});

test('no LOAD refusal at all (every node unfit) is not saturation — #197 names that past the ceiling', () => {
	const refused = REFUSED.filter((r) => !r.reason.startsWith('at capacity'));
	assert.equal(admissionFullVerdicts([held(23, { refused }), minted(40)], jobs(), NOW).size, 0);
});

test('every queued job must be refused on a full fleet: one with a mint in flight keeps the run in', () => {
	const inFlight = {
		at: at(10),
		kind: 'in-flight',
		runId: Number(RUN),
		jobId: 2,
		refused: [],
		capacity: [],
	};
	assert.equal(
		admissionFullVerdicts([held(23), inFlight, minted(40)], jobs([JOB, 2]), NOW).size,
		0,
		'#174: a runner minted for it may be running a sibling'
	);
	assert.equal(
		admissionFullVerdicts([held(23), minted(40)], jobs([JOB, 3]), NOW).size,
		0,
		'a job the dispatcher never looked at'
	);
});

test('summariseQueue: saturated under the ceiling, never a way out past it', () => {
	const stuckMs = 3600 * 1000;
	const v = admissionFullVerdicts([held(23), minted(40)], jobs(), NOW).get(RUN);
	const under = { repo: 'WolffM/hadoku-bomberman', id: RUN, createdAt: at(1168), admissionFull: v };
	const q = summariseQueue([under], { stuckMs, nowMs: NOW });
	assert.equal(q.p95, 0);
	assert.equal(q.saturated[0].via, 'dispatcher');
	assert.deepEqual(queueFindings(q), []);

	const past = { ...under, createdAt: at(4000) };
	const q2 = summariseQueue([past], { stuckMs, nowMs: NOW });
	assert.equal(q2.stranded.length, 1, 'past the ceiling it is a finding again');
	assert.equal(q2.busyPool.length, 0, "the dispatcher's word never clears a run past the ceiling");
	assert.equal(queueFindings(q2).length, 1);
});

test('the prefixes are the ones admitMint and refusalFor actually write', () => {
	const base = {
		liveUnits: 0,
		standingBusy: 0,
		maxConcurrent: 2,
		freeMb: 16000,
		requiredMb: 3000,
		minFreeMb: 1536,
	};
	const reasonOf = (i) => admitMint({ ...base, ...i }).reason;
	const busy = fig('n', 2, 2);
	assert.equal(classifyRefusal(reasonOf({ liveUnits: 2 }), busy), 'load');
	assert.equal(classifyRefusal(reasonOf({ liveUnits: 1, freeMb: 3500 }), fig('n', 1, 2)), 'load');
	assert.equal(classifyRefusal(reasonOf({ drained: true }), busy), 'elsewhere');
	assert.equal(
		classifyRefusal(
			reasonOf({ requiredIsLowerBound: true, sliceCeilingMb: 4000, requiredMb: 13596 }),
			busy
		),
		'elsewhere'
	);
	const node = { ...base, name: 'n', healthy: true, eligible: true, labels: ['self-hosted'] };
	const r = (m, labels, repo) => refusalFor(m, labels, repo).reason;
	assert.equal(classifyRefusal(r(node, ['self-hosted', 'jdk21']), busy), 'elsewhere');
	const excluded = { ...node, excludedRepos: new Map([['WolffM/x', 'slow disk']]) };
	assert.equal(classifyRefusal(r(excluded, ['self-hosted'], 'WolffM/x'), busy), 'elsewhere');
	// The holds a clock lifts (slow tier, slow kind, heavy hold) and the
	// backstop's reserve: their templates, read from the code that writes them.
	const src = readFileSync(
		new URL('../../src/runners/placement-refusal.ts', import.meta.url),
		'utf8'
	);
	for (const p of ['heavy hold:', 'slow tier:', 'slow kind:', 'reserved for work only '])
		assert.ok(
			src.includes(`\`${p}`) || src.includes(`${p}\${`),
			`placement-refusal.ts writes "${p}"`
		);
});

test('each run not called full says which condition failed, on which job (#214)', () => {
	const why = (records, ids) => admissionFullJudgement(records, jobs(ids), NOW).why.get(RUN);
	assert.equal(why([held(23)]), 'the dispatcher minted for no other run in 15 min');
	assert.equal(why([minted(40)]), `job ${JOB}: no dispatcher row`);
	const inFlight = { ...held(23), kind: 'in-flight', jobName: 'game-check', refused: [] };
	assert.equal(
		why([inFlight, minted(40)]),
		`game-check (${JOB}): latest row \`in-flight\` at ${inFlight.at}`
	);
	const sick = [...REFUSED, { node: 'claw-7', reason: 'unhealthy: probe failed' }];
	assert.match(
		why([held(23, { refused: sick }), minted(40)]),
		/: claw-7 refused it for neither load nor fit \(unhealthy: probe failed\)$/
	);
	const idle = CAPACITY.map((f) => (f.node === 'claw-1' ? fig('claw-1', 0, 1) : f));
	assert.match(
		why([held(600), { ...minted(30), capacity: idle }]),
		/: claw-1 refused it for load but ran nothing and took no mint in 5 min$/
	);
	const fitOnly = REFUSED.filter((r) => !r.reason.startsWith('at capacity'));
	assert.match(why([held(23, { refused: fitOnly }), minted(40)]), /: no node refused it for load$/);
	// The full run has no reason, and the verdict is the same one admissionFullVerdicts gives.
	const both = admissionFullJudgement([held(23), minted(40)], jobs(), NOW);
	assert.equal(both.why.has(RUN), false);
	assert.deepEqual(both.full, admissionFullVerdicts([held(23), minted(40)], jobs(), NOW));
});

// --- reopened 2026-12-08: the gap between two jobs, and a slot just given ---

// claw-8 on 2026-12-07: one job at a time on its CI line, so it refuses every
// other job for memory while it runs one, and reads busy 0 between jobs.
const CI_LINE =
	"memory: CI line: claw-8's CI slice throttles at 6699MB (memory.high), which holds 1 job(s) at 4096MB each, and 1 run here";
const withClaw8 = (reason) =>
	REFUSED.map((r) => (r.node === 'claw-8' ? { node: 'claw-8', reason } : r));
const claw8Busy = (busy) => CAPACITY.map((f) => (f.node === 'claw-8' ? fig('claw-8', busy, 2) : f));

test('a node between two jobs is still serving: one idle figure is not "ran nothing in 5 min"', () => {
	// 23:10:15Z: refused at 23:06:56 with claw-8 running 1; the newest figures,
	// 23:10:12, caught claw-8 in the 50 s between that job and the next.
	const refused = held(199, { refused: withClaw8(CI_LINE) });
	const gap = { ...minted(3), capacity: claw8Busy(0) };
	assert.ok(admissionFullVerdicts([refused, gap], jobs(), NOW).has(RUN));
	// Idle for the whole window, it is the fault the rule keeps: nothing fresh ran there.
	const old = SNAPSHOT_FRESH_MS / 1000 + 60;
	const idle = { ...minted(3), capacity: claw8Busy(0) };
	assert.match(
		admissionFullJudgement([held(old, { refused: withClaw8(CI_LINE) }), idle], jobs(), NOW).why.get(
			RUN
		),
		/: claw-8 refused it for load but ran nothing and took no mint in 5 min$/
	);
});

test('a memory refusal written in that gap carries busy 0 in its own row, and is load all the same', () => {
	// filetransfer `check` at 23:10:12Z: claw-8 busy 0, heavyJobs 1, "1 run here".
	const ran = { ...minted(200), capacity: claw8Busy(1) };
	const inGap = held(3, { refused: withClaw8(CI_LINE), capacity: claw8Busy(0) });
	assert.ok(admissionFullVerdicts([ran, inGap, minted(40)], jobs(), NOW).has(RUN));
	// With no job on the node anywhere in the window it stays open: tmpfs debris, a stale mark.
	const never = { ...minted(200), capacity: claw8Busy(0) };
	assert.match(
		admissionFullJudgement([never, inGap], jobs(), NOW).why.get(RUN),
		/: claw-8 refused it for neither load nor fit \(memory: CI line/
	);
	assert.equal(classifyRefusal(CI_LINE, fig('claw-8', 0, 2)), 'open');
	assert.equal(classifyRefusal(CI_LINE, fig('claw-8', 0, 2), true), 'load');
	assert.equal(classifyRefusal('at capacity: 2/2 in flight', fig('n', 1, 2), true), 'open');
});

const slot = (sec, kind, over = {}) => ({
	at: at(sec),
	kind,
	runId: Number(RUN),
	jobId: JOB,
	jobName: 'update',
	winner: kind === 'in-flight' ? null : 'claw-9',
	outcome: kind === 'placed' ? 'minted' : null,
	refused: [],
	capacity: CAPACITY,
	...over,
});

test('a slot just given stands for the refusal before it: reserved, minted, awaited', () => {
	// 22:50Z: refused 12-16 min, `reserved` 14 s before the sweep.
	assert.ok(
		admissionFullVerdicts([held(900), slot(14, 'reserved'), minted(40)], jobs(), NOW).has(RUN)
	);
	const minting = [held(900), slot(40, 'reserved'), slot(25, 'placed'), slot(5, 'in-flight')];
	assert.ok(admissionFullVerdicts([...minting, minted(60)], jobs(), NOW).has(RUN));
});

test('past the grace the slot is a mint nothing took: the run is back in the p95 (#174)', () => {
	const why = (records) => admissionFullJudgement(records, jobs(), NOW).why.get(RUN);
	const late = SLOT_GRACE_MS / 1000 + 30;
	assert.match(
		why([held(900), slot(late, 'placed'), slot(late - 20, 'in-flight'), minted(40)]),
		/^update \(\d+\): latest row `in-flight` at /
	);
	// scraper `report`, 23:02-23:42Z: minted five times, each runner taken by
	// another job. A fresh mint does not restart the grace; only a refusal does.
	const stolen = [held(900), slot(600, 'placed'), slot(580, 'in-flight'), slot(20, 'placed')];
	assert.match(why([...stolen, minted(40)]), /latest row `placed` at /);
	const again = [...stolen, held(15), slot(5, 'reserved')];
	assert.ok(admissionFullVerdicts([...again, minted(40)], jobs(), NOW).has(RUN), 'refused afresh');
});

test('a slot with no refusal before it, or a failed mint, stands for nothing', () => {
	const why = (records) => admissionFullJudgement(records, jobs(), NOW).why.get(RUN);
	assert.match(why([slot(10, 'placed'), minted(40)]), /latest row `placed` at /);
	assert.match(why([slot(10, 'reserved'), minted(40)]), /latest row `reserved` at /);
	const failed = slot(10, 'placed', { outcome: 'mint-failed' });
	assert.match(why([held(900), failed, minted(40)]), /latest row `placed` at /);
	// A row of any other kind between the refusal and the slot breaks the run of rows.
	const gap = slot(30, 'listing-gap');
	assert.match(
		why([held(900), gap, slot(10, 'reserved'), minted(40)]),
		/latest row `reserved` at /
	);
});
