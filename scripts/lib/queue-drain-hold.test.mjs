/**
 * fleet-manager#186: a run every carrier of which is under a dated drain is
 * HELD, not a casualty. On 2026-11-29 hadoku-tenhands 46261450439 (`pm2-host,
 * taskauto`, hokon only) paged `stranded` from 17:51Z while hokon sat under the
 * cardtable tournament lease, until 2026-11-30T08:00Z.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { drainHoldOf, describeDrainHold, MAX_HOLD_WINDOW_MS } from './queue-drain-hold.mjs';
import { summariseQueue, queueFindings } from './queue-health.mjs';

const NOW = Date.now();
const H = 3_600_000;
const at = (ms) => new Date(NOW + ms).toISOString();
const STUCK_MS = 3_600_000;
const TASKAUTO = ['self-hosted', 'pm2-host', 'taskauto'];
const BUILDER = ['self-hosted', 'hadoku-builder'];
const offers = [
	['hokon', ['hadoku-builder', 'pm2-host', 'taskauto', 'av1-nvenc']],
	['claw-4', ['hadoku-builder', 'jdk21']],
	['claw-8', ['hadoku-builder', 'jdk21']],
];
const tournament = {
	since: at(-6.7 * H),
	kind: 'lease',
	reason: 'cardtable tournament hold',
	by: 'hadoku',
	until: at(13.8 * H),
};
const hold = (labels, drains, nowMs = NOW) => drainHoldOf([{ labels }], { offers, drains, nowMs });

test('THE TENHANDS RUN: the only carrier under a dated lease holds the run, with its reason and end', () => {
	const h = hold(TASKAUTO, { hokon: tournament });
	assert.deepEqual(h, {
		until: tournament.until,
		nodes: [
			{
				node: 'hokon',
				kind: 'lease',
				reason: 'cardtable tournament hold',
				until: tournament.until,
			},
		],
	});
});

test('one carrier NOT drained means the run is not held: the fleet could serve it', () => {
	assert.equal(hold(BUILDER, { hokon: tournament, 'claw-8': tournament }), null);
});

test('every carrier drained holds it, and `until` is the soonest end', () => {
	const early = { ...tournament, until: at(2 * H) };
	const h = hold(BUILDER, { hokon: tournament, 'claw-4': early, 'claw-8': tournament });
	assert.equal(h?.until, at(2 * H));
	assert.deepEqual(h?.nodes.map((n) => n.node).sort(), ['claw-4', 'claw-8', 'hokon']);
});

test('a drain with NO `until` holds nothing: a forgotten drain still pages', () => {
	const { until: _, ...open } = tournament;
	assert.equal(hold(TASKAUTO, { hokon: open }), null);
});

test('an unparseable `until` holds nothing', () => {
	assert.equal(hold(TASKAUTO, { hokon: { ...tournament, until: 'Monday-ish' } }), null);
});

test('once `until` has passed the run counts again', () => {
	assert.equal(hold(TASKAUTO, { hokon: tournament }, Date.parse(tournament.until) + 1000), null);
});

test('a drain window longer than two days holds nothing: a long lease must not manufacture held runs', () => {
	const week = {
		...tournament,
		until: new Date(Date.parse(tournament.since) + MAX_HOLD_WINDOW_MS + 1).toISOString(),
	};
	assert.equal(hold(TASKAUTO, { hokon: week }), null);
	const twoDays = {
		...tournament,
		until: new Date(Date.parse(tournament.since) + MAX_HOLD_WINDOW_MS).toISOString(),
	};
	assert.notEqual(hold(TASKAUTO, { hokon: twoDays }), null);
});

test('a label set NO node offers is not held: nothing proves a drain is what it waits on', () => {
	assert.equal(hold(['self-hosted', 'nothing-carries-this'], { hokon: tournament }), null);
});

test('unread jobs, an empty job list and a job with no labels are never held', () => {
	const drains = { hokon: tournament };
	assert.equal(drainHoldOf(undefined, { offers, drains, nowMs: NOW }), null);
	assert.equal(drainHoldOf([], { offers, drains, nowMs: NOW }), null);
	assert.equal(drainHoldOf([{}], { offers, drains, nowMs: NOW }), null);
});

test('a run with two jobs is held only if BOTH are', () => {
	const drains = { hokon: tournament };
	const jobs = [{ labels: TASKAUTO }, { labels: BUILDER }];
	assert.equal(drainHoldOf(jobs, { offers, drains, nowMs: NOW }), null);
});

test('summariseQueue: a held run past the stuck ceiling is drainHeld, stays in `stuck`, and is NOT a finding', () => {
	const drainHeld = hold(TASKAUTO, { hokon: tournament });
	const q = summariseQueue(
		[
			{
				repo: 'WolffM/hadoku-tenhands',
				id: '46261450439',
				createdAt: at(-5.9 * H),
				drainHeld,
			},
		],
		{ stuckMs: STUCK_MS, nowMs: NOW }
	);
	assert.equal(q.stuck.length, 1);
	assert.equal(q.stranded.length, 0);
	assert.equal(q.drainHeld.length, 1);
	assert.equal(q.drainHeld[0].id, '46261450439');
	assert.deepEqual(queueFindings(q, []), []);
	assert.match(describeDrainHold(q.drainHeld[0]), /hokon lease: cardtable tournament hold/);
});

test('summariseQueue: the SAME run with no hold is stranded and fails — red before green', () => {
	const q = summariseQueue(
		[{ repo: 'WolffM/hadoku-tenhands', id: '46261450439', createdAt: at(-5.9 * H) }],
		{ stuckMs: STUCK_MS, nowMs: NOW }
	);
	assert.equal(q.stranded.length, 1);
	assert.match(queueFindings(q, []).join(' '), /casualties: WolffM\/hadoku-tenhands/);
});

test('summariseQueue: a held run under the ceiling leaves the percentile', () => {
	const drainHeld = hold(TASKAUTO, { hokon: tournament });
	const q = summariseQueue(
		[
			{
				repo: 'WolffM/hadoku-tenhands',
				id: '1',
				createdAt: new Date(NOW - 1200_000).toISOString(),
				drainHeld,
			},
		],
		{ stuckMs: STUCK_MS, nowMs: NOW }
	);
	assert.equal(q.p95, 0);
	assert.equal(q.drainHeld.length, 1);
	assert.deepEqual(queueFindings(q, []), []);
});

test('summariseQueue: a days-old run stays a zombie even under a drain', () => {
	const drainHeld = hold(TASKAUTO, { hokon: tournament });
	const q = summariseQueue(
		[
			{
				repo: 'WolffM/x',
				id: '2',
				createdAt: new Date(NOW - 3 * 86_400_000).toISOString(),
				drainHeld,
			},
		],
		{ stuckMs: STUCK_MS, nowMs: NOW }
	);
	assert.equal(q.zombie.length, 1);
	assert.equal(q.drainHeld.length, 0);
});
