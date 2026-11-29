import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	OFFBOOKS_CORES,
	OFFBOOKS_IO_PCT,
	OFFBOOKS_MIN_TICKS,
	offbooksFacet,
	offbooksFindings,
} from './doctor-findings-offbooks.mjs';
import { doctorFindings } from './doctor-findings.mjs';
import { healthRecord } from './doctor-facet.mjs';

// Anchored to now, floored to the minute, so no fixture date ages past a window.
const T0 = Math.floor((Date.now() - 12 * 3.6e6) / 60_000) * 60_000;
const TICK = 300;

/**
 * Rows every 5 minutes whose admin-session counters grow at `cores` and
 * `ioPct` per tick. The rates are the ones read off claw-1 and claw-4 on
 * 2026-11-29: the cargo run stalled ~70 % on IO at ~0.4 cores, Forge ran
 * ~2.5 cores, and fleet tooling alone is ~0.03 cores.
 */
function series(spec, { start = T0, bootId = 'b1', top = null } = {}) {
	const rows = [];
	let cpu = 1e9;
	let io = 1e9;
	let at = start;
	rows.push(row(at, cpu, io, bootId, top));
	for (const [n, cores, ioPct] of spec)
		for (let k = 0; k < n; k++) {
			at += TICK * 1000;
			cpu += cores * TICK * 1e6;
			io += (ioPct / 100) * TICK * 1e6;
			rows.push(row(at, cpu, io, bootId, top));
		}
	return rows;
}
function row(atMs, cpuUsec, ioSomeUsec, bootId, top) {
	return {
		ok: true,
		node: 'claw-fixture',
		at: new Date(atMs).toISOString(),
		bootId,
		adminSessions: {
			inSession: true,
			cpuUsec,
			ioBytes: 0,
			ioSomeUsec,
			ioFullUsec: ioSomeUsec,
			scopes: 1,
			top,
		},
	};
}

test('the claw-1 cargo run (io-bound, under a core) is one off-books stretch, named by its process', () => {
	const rows = series([
		[6, 0.03, 0],
		[108, 0.4, 70],
		[6, 0.03, 0],
	]).map((r) => ({
		...r,
		adminSessions: { ...r.adminSessions, top: { comm: 'cargo', cpuSec: 9000 } },
	}));
	const o = offbooksFacet(rows);
	assert.equal(o.judged, true);
	assert.equal(o.episodes.length, 1);
	assert.equal(o.episodes[0].ticks, 108);
	assert.equal(o.episodes[0].peakIoPct, 70);
	const [fd] = offbooksFindings({ node: 'claw-fixture', offbooksWork: o });
	assert.equal(fd.category, 'offbooks-work');
	assert.equal(fd.class, 'advisory');
	assert.equal(fd.status, 'offbooks-work');
	assert.match(fd.why, /540 min/);
	assert.match(fd.why, /top process cargo/);
	assert.match(fd.why, /dev role/);
	assert.equal(fd.longestMin, 540);
});

test('Forge on claw-4 (CPU-bound, no IO stall) is caught on cores alone', () => {
	const o = offbooksFacet(series([[24, 2.5, 0]]));
	assert.equal(o.episodes.length, 1);
	assert.equal(o.episodes[0].peakCores, 2.5);
	assert.equal(o.episodes[0].cpuHours, 2.5 * 2);
});

test("a day of the fleet's own tooling (~0.03 cores) is no finding", () => {
	const o = offbooksFacet(series([[288, 0.03, 1]]));
	assert.equal(o.judged, true);
	assert.equal(o.hotTicks, 0);
	assert.deepEqual(offbooksFindings({ node: 'claw-fixture', offbooksWork: o }), []);
});

test('hot ticks shorter than an episode, or split by a missed tick, are no stretch', () => {
	const short = offbooksFacet(
		series([
			[OFFBOOKS_MIN_TICKS - 1, 3, 0],
			[5, 0, 0],
		])
	);
	assert.equal(short.episodes.length, 0);
	assert.equal(short.hotTicks, OFFBOOKS_MIN_TICKS - 1);
	// One row missing leaves a 10-minute pair, still one interval (the gap limit is 15).
	const holed = offbooksFacet(series([[4, 3, 0]]).filter((_, k) => k !== 2));
	assert.equal(holed.ticks, 3);
	assert.equal(holed.episodes.length, 1);
	// Three rows missing is a 20-minute hole: the run on each side is too short.
	const gapped = series([[6, 3, 0]]);
	gapped.splice(3, 3);
	const g = offbooksFacet(gapped);
	assert.equal(g.ticks, 2);
	assert.equal(g.episodes.length, 0);
});

test('the thresholds are the line, inclusive', () => {
	assert.equal(offbooksFacet(series([[3, OFFBOOKS_CORES, 0]])).episodes.length, 1);
	assert.equal(offbooksFacet(series([[3, 0, OFFBOOKS_IO_PCT]])).episodes.length, 1);
	assert.equal(
		offbooksFacet(series([[3, OFFBOOKS_CORES - 0.01, OFFBOOKS_IO_PCT - 1]])).episodes.length,
		0
	);
});

test('a reboot or a recreated slice is never read as work, or as negative work', () => {
	const before = series([[3, 0.03, 0]]);
	const after = series([[3, 0.03, 0]], { start: T0 + 4 * TICK * 1000, bootId: 'b2' });
	// The new boot's counters happen to sit far ABOVE the old ones: only the
	// boot id says the pair across it is not one interval.
	after.forEach((r) => (r.adminSessions.cpuUsec += 1e12));
	const o = offbooksFacet([...before, ...after]);
	assert.equal(o.ticks, 6);
	assert.equal(o.hotTicks, 0);
	const reset = series([[4, 0.03, 0]]);
	reset[3].adminSessions.cpuUsec = 10;
	reset[4].adminSessions.cpuUsec = 10 + 0.03 * TICK * 1e6;
	assert.equal(offbooksFacet(reset).ticks, 3, 'the pair whose counter went down is dropped');
});

test('a qualify result on the node in the window is named in the finding', () => {
	const o = offbooksFacet(series([[12, 0.1, 60]]), {
		qualified: [{ check: 'disk-burnin', at: new Date(T0 + 55 * 60_000).toISOString() }],
	});
	const [fd] = offbooksFindings({ node: 'claw-fixture', offbooksWork: o });
	const at = new Date(T0 + 55 * 60_000).toISOString();
	assert.ok(
		fd.why.includes(`qualify recorded disk-burnin at ${at.slice(5, 10)} ${at.slice(11, 16)}Z`),
		fd.why
	);
	assert.equal(fd.qualified, 1);
});

test('could not look is an advisory with its reason; the backstop is not judged at all', () => {
	const none = offbooksFacet([]);
	assert.equal(none.judged, false);
	const [fd] = offbooksFindings({ node: 'claw-fixture', offbooksWork: none });
	assert.equal(fd.status, 'unjudged');
	assert.match(fd.why, /no perf samples/);

	const outside = offbooksFacet(
		series([[3, 0, 0]]).map((r) => ({
			...r,
			adminSessions: { ...r.adminSessions, inSession: false },
		}))
	);
	assert.match(outside.why, /does not run in an ssh session/);

	const older = offbooksFacet(series([[3, 0, 0]]).map(({ adminSessions: _a, ...r }) => r));
	assert.match(older.why, /0 carrying the admin sessions' counters/);

	assert.match(
		offbooksFacet([], { unreadable: 'perf day file(s) unreadable: x' }).why,
		/unreadable/
	);

	const backstop = offbooksFacet(series([[24, 4, 90]]), { backstop: true });
	assert.equal(backstop.applies, false);
	assert.deepEqual(offbooksFindings({ node: 'hokon', offbooksWork: backstop }), []);
});

test('doctor reports it, and the stored record never carries it', () => {
	const o = offbooksFacet(series([[6, 2, 0]]));
	const health = { node: 'claw-fixture', reachable: true, offbooksWork: o };
	assert.ok(doctorFindings(health).some((fd) => fd.category === 'offbooks-work'));
	assert.equal('offbooksWork' in healthRecord(health), false);
});
