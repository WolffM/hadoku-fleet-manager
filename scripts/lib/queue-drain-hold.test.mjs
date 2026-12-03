/**
 * fleet-manager#186: a run every carrier of which is under a dated drain is
 * HELD, not a casualty. On 2026-11-29 hadoku-tenhands 46261450439 (`pm2-host,
 * taskauto`, hokon only) paged `stranded` from 17:51Z while hokon sat under the
 * cardtable tournament lease, until 2026-11-30T08:00Z.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	carryHolds,
	drainHoldOf,
	describeDrainHold,
	nextHeldRuns,
	nodeFit,
	readRepoFloors,
	MAX_HOLD_WINDOW_MS,
} from './queue-drain-hold.mjs';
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

// --- #188 gap 2: a carrier is a node that could EVER take the job ----------

/**
 * 11-30 07:12Z, bomberman `game-check` (run 46371935177): its own floor is
 * 13,596 MB, which needs a 14,956 MB slice. MemTotal − minFreeMb from the
 * manifest's `$measured`: claw-9 27,907; claw-5 13,829; claw-8 13,862.
 * Only claw-9 clears it, and claw-9 was drained.
 */
const machines = {
	'claw-5': {
		$measured: { memTotalMb: 15877 },
		minFreeMb: 2048,
		excludeRepos: { 'WolffM/hadoku-cardtable': 'HDD' },
	},
	'claw-8': { $measured: { memTotalMb: 15910 }, minFreeMb: 2048 },
	'claw-9': { $measured: { memTotalMb: 32003 }, minFreeMb: 4096 },
};
const fitOffers = Object.entries(machines).map(([n, m]) => [n, BUILDER.slice(1), nodeFit(m)]);
const floors = readRepoFloors({
	facets: {
		'WolffM/hadoku-bomberman': {
			jobP95Mb: {
				mb: 13596,
				lowerBound: true,
				jobFloorsMb: { 'game-check': 13596 },
				unclippedJobs: ['update'],
			},
		},
		'WolffM/ordinary': { jobP95Mb: { mb: 20000, lowerBound: false } },
	},
});
const gameCheck = (name, drains, repo = 'WolffM/hadoku-bomberman') =>
	drainHoldOf([{ name, labels: BUILDER }], { offers: fitOffers, drains, nowMs: NOW, repo, floors });

test('#188: game-check is held when claw-9, the only node its floor fits, is drained', () => {
	const h = gameCheck('game-check', { 'claw-9': tournament });
	assert.deepEqual(
		h?.nodes.map((n) => n.node),
		['claw-9']
	);
});

test('#188: red before green — on labels alone claw-5 and claw-8 are carriers and nothing is held', () => {
	const labelsOnly = fitOffers.map(([n, l]) => [n, l]);
	const h = drainHoldOf([{ name: 'game-check', labels: BUILDER }], {
		offers: labelsOnly,
		drains: { 'claw-9': tournament },
		nowMs: NOW,
		repo: 'WolffM/hadoku-bomberman',
		floors,
	});
	assert.equal(h, null);
});

test('#188: a sibling job with no floor of its own is NOT held: every node fits it', () => {
	assert.equal(gameCheck('update', { 'claw-9': tournament }), null);
});

test('#187: a job with no history of its own drops no carrier: its floor is a lifted hold', () => {
	// Placement lifts an unseen job's repo floor after UNSEEN_JOB_FLOOR_HOLD_SEC,
	// so claw-5 and claw-8 can take it and claw-9's drain holds nothing.
	assert.equal(gameCheck('Static Analysis', { 'claw-9': tournament }), null);
});

test('#188: no $measured falls back to (ramGb + 1) GiB, an upper bound on MemTotal', () => {
	// claw-3: ramGb 15, MemTotal 15918 measured 11-30; 16384 − 2048 still misses 14956.
	assert.equal(nodeFit({ ramGb: 15, minFreeMb: 2048 }).ceilingMb, 14336);
	assert.equal(nodeFit({ ramGb: 31, minFreeMb: 4096 }).ceilingMb, 28672);
	assert.equal(
		nodeFit({ ramGb: 31, $measured: { memTotalMb: 32003 }, minFreeMb: 4096 }).ceilingMb,
		27907,
		'a measured total wins'
	);
});

test('#188: a node with no known MemTotal stays a carrier: an unknown fit never holds more', () => {
	const unmeasured = [...fitOffers, ['claw-x', BUILDER.slice(1), nodeFit({ minFreeMb: 2048 })]];
	const h = drainHoldOf([{ name: 'game-check', labels: BUILDER }], {
		offers: unmeasured,
		drains: { 'claw-9': tournament },
		nowMs: NOW,
		repo: 'WolffM/hadoku-bomberman',
		floors,
	});
	assert.equal(h, null);
});

test('#188: an ordinary repo figure (not a lower bound) drops no carrier', () => {
	assert.equal(floors.has('WolffM/ordinary'), false);
	assert.equal(gameCheck('build', { 'claw-9': tournament }, 'WolffM/ordinary'), null);
});

test('#188: a node whose excludeRepos names the repo is not a carrier', () => {
	const drains = { 'claw-8': tournament, 'claw-9': tournament };
	const h = gameCheck('anything', drains, 'WolffM/hadoku-cardtable');
	assert.deepEqual(h?.nodes.map((n) => n.node).sort(), ['claw-8', 'claw-9']);
	assert.equal(
		gameCheck('anything', drains, 'WolffM/other'),
		null,
		'claw-5 still carries other repos'
	);
});

// --- #188 gap 1: a run once held is aged from the hold's end ---------------

/** A fresh state dir per test; the record is `<HADOKU_STATE_DIR>/queue-drain-held.json`. */
const tmpRecord = () => {
	process.env.HADOKU_STATE_DIR = mkdtempSync(join(tmpdir(), 'drain-held-'));
	return join(process.env.HADOKU_STATE_DIR, 'queue-drain-held.json');
};
const quiet = () => {};

test('#188: 11-30 08:01Z — a run held 19.7 h, 85 s after the drain lifted, is waiting, not stranded', () => {
	tmpRecord();
	const lifted = at(-85_000);
	const created = at(-19.7 * H);
	// 07:52Z sweep: held.
	const before = [
		{
			repo: 'WolffM/hadoku-tenhands',
			id: '46261450439',
			createdAt: created,
			drainHeld: { until: lifted, nodes: [] },
		},
	];
	carryHolds(before, { log: quiet, nowMs: NOW - 9 * 60_000 });
	// 08:01Z sweep: the drain record is pruned, so nothing holds it now.
	const after = [{ repo: 'WolffM/hadoku-tenhands', id: '46261450439', createdAt: created }];
	carryHolds(after, { log: quiet, nowMs: NOW });
	assert.equal(after[0].heldUntil, lifted);
	const q = summariseQueue(after, { stuckMs: STUCK_MS, nowMs: NOW });
	assert.equal(q.stranded.length, 0);
	assert.deepEqual(
		q.waiting.map((w) => w.ageSec),
		[85]
	);
	// Red before green: without the record the same run is a casualty.
	const bare = summariseQueue([{ ...after[0], heldUntil: undefined }], {
		stuckMs: STUCK_MS,
		nowMs: NOW,
	});
	assert.equal(bare.stranded.length, 1);
});

test('#188: the credit is bounded — a run the dispatcher still has not served after the hold pages again', () => {
	tmpRecord();
	const lifted = at(-2 * H);
	carryHolds(
		[
			{
				repo: 'WolffM/x',
				id: '9',
				createdAt: at(-10 * H),
				drainHeld: { until: lifted, nodes: [] },
			},
		],
		{
			log: quiet,
			nowMs: Date.parse(lifted) - 60_000,
		}
	);
	const runs = [{ repo: 'WolffM/x', id: '9', createdAt: at(-10 * H) }];
	carryHolds(runs, { log: quiet, nowMs: NOW });
	const q = summariseQueue(runs, { stuckMs: STUCK_MS, nowMs: NOW });
	assert.equal(q.stranded.length, 1);
	assert.equal(q.stranded[0].ageSec, 2 * 3600);
});

test('#188: a run never seen held gets no credit, and an unreadable record gives none either', () => {
	const path = tmpRecord();
	writeFileSync(path, '{not json');
	const logs = [];
	const runs = [{ repo: 'WolffM/x', id: '1', createdAt: at(-2 * H) }];
	carryHolds(runs, { log: (l) => logs.push(l), nowMs: NOW });
	assert.equal(runs[0].heldUntil, undefined);
	assert.match(logs.join('\n'), /held-run record unreadable/);
	assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).runs, {});
});

test('#188: the record keeps a run only while it is queued, or its repo was unread, and its hold is recent', () => {
	const prev = new Map([
		['1', { repo: 'WolffM/a', until: at(-H) }],
		['2', { repo: 'WolffM/b', until: at(-H) }],
		['3', { repo: 'WolffM/c', until: at(-H) }],
		['4', { repo: 'WolffM/a', until: new Date(NOW - MAX_HOLD_WINDOW_MS - 1).toISOString() }],
	]);
	const next = nextHeldRuns(
		prev,
		[
			{ repo: 'WolffM/a', id: '1' },
			{ repo: 'WolffM/a', id: '4' },
			{ repo: 'WolffM/d', id: '5', drainHeld: { until: at(H) } },
		],
		{ unread: new Set(['WolffM/b']), nowMs: NOW }
	);
	assert.deepEqual([...next.keys()].sort(), ['1', '2', '5']);
	assert.equal(next.get('5').until, at(H));
});
