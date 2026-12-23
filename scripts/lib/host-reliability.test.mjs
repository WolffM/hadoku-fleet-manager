import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
	EARN,
	KEEP,
	darkTicks,
	MIN_EVIDENCE_MS,
	RELIABILITY_WINDOW_MS,
	SAMPLE_MS,
	judgeNode,
	reliabilityOf,
} from './host-reliability.mjs';

const NOW = Date.now();
const ENOUGH = MIN_EVIDENCE_MS / SAMPLE_MS;

/** `n` consecutive 5-minute rows ending at `endMs`, all up, with `down` overriding by index. */
function rows(n, { endMs = NOW, node = 'claw-x', down = {}, drained = {} } = {}) {
	return Array.from({ length: n }, (_, i) => ({
		at: new Date(endMs - (n - 1 - i) * SAMPLE_MS).toISOString(),
		node,
		state: down[i] ?? 'mintable',
		drained: drained[i] ?? false,
		unmeasured: false,
	}));
}
const span = (from, len, state = 'unreachable') =>
	Object.fromEntries(Array.from({ length: len }, (_, k) => [from + k, state]));

test('a node that stayed up earns and keeps', () => {
	const v = judgeNode(rows(ENOUGH));
	assert.equal(v.earn, true);
	assert.equal(v.keep, true);
	assert.equal(v.downMin, 0);
});

test('the 2026-11-03 cable: one 95 min outage fails EARN and passes KEEP', () => {
	const v = judgeNode(rows(ENOUGH, { down: span(500, 19) }));
	assert.equal(v.downMin, 95);
	assert.equal(v.outages.length, 1);
	assert.equal(v.earn, false);
	assert.equal(v.keep, true);
	assert.match(v.why, /95 min down, 1 outage.*a new slice needs ≤ 30 min/);
});

test('a single down tick is a blip: its minutes count, it is not an outage', () => {
	const v = judgeNode(rows(ENOUGH, { down: { 10: 'unreachable', 400: 'sick' } }));
	assert.equal(v.downMin, 10);
	assert.equal(v.outages.length, 0);
	assert.equal(v.earn, true);
});

test('flaky: many short outages fail KEEP even when the minutes are small', () => {
	const down = { ...span(100, 2), ...span(300, 2), ...span(500, 2), ...span(700, 2) };
	const v = judgeNode(rows(ENOUGH, { down }));
	assert.equal(v.outages.length, KEEP.outages + 1);
	assert.ok(v.downMin <= KEEP.downMin);
	assert.equal(v.keep, false);
	assert.match(v.why, /a held slice needs/);
});

test('a planned (drained) down is not counted; an undrained one is', () => {
	const planned = judgeNode(
		rows(ENOUGH, {
			down: span(200, 12),
			drained: Object.fromEntries([...Array(12)].map((_, k) => [200 + k, true])),
		})
	);
	assert.equal(planned.downMin, 0);
	assert.equal(planned.earn, true);
	const unplanned = judgeNode(rows(ENOUGH, { down: span(200, 12) }));
	assert.equal(unplanned.downMin, 60);
	assert.equal(unplanned.earn, false);
});

test('a gap in the samples ends a run: an outage is never merged into fewer', () => {
	const half = ENOUGH / 2;
	const after = rows(half, { down: span(0, 2) });
	// `before` ends an hour before `after` starts: mgmt-api was down in between.
	const before = rows(half, {
		endMs: Date.parse(after[0].at) - 60 * 60_000,
		down: span(half - 2, 2),
	});
	assert.equal(judgeNode([...before, ...after]).outages.length, 2);
	const joined = rows(ENOUGH, { down: span(half - 2, 4) });
	assert.equal(
		judgeNode(joined).outages.length,
		1,
		'the same four ticks with no gap are one outage'
	);
});

test('not enough evidence is null on both bars, and says how much there is', () => {
	const v = judgeNode(rows(ENOUGH - 1));
	assert.equal(v.earn, null);
	assert.equal(v.keep, null);
	assert.match(v.why, /h are needed to judge/);
});

test('reliabilityOf: the window, per node; could-not-look is null with the reason, never a pass', () => {
	const old = rows(ENOUGH, {
		endMs: NOW - RELIABILITY_WINDOW_MS - SAMPLE_MS,
		node: 'claw-a',
		down: span(0, 50),
	});
	const fresh = rows(ENOUGH, { node: 'claw-a' });
	const of = reliabilityOf({ rows: [...old, ...fresh], exists: true, unreadableLines: 0 }, NOW, {
		inService: ['claw-a'],
	});
	assert.equal(of('claw-a').earn, true, 'an outage past the window has aged out');
	assert.equal(of('claw-new').earn, null);

	const none = { inService: [] };
	assert.match(reliabilityOf({ error: 'EACCES' }, NOW, none)('claw-a').why, /unreadable: EACCES/);
	assert.equal(reliabilityOf({ rows: [], exists: false }, NOW, none)('claw-a').keep, null);
	assert.ok(EARN.downMin < KEEP.downMin && EARN.outages < KEEP.outages, 'EARN is the stricter bar');
});

// --- fleet-manager#329: a dark tick is the observer's, not the claw's --------

/** Enough samples to judge even with a 210 min dark window dropped. */
const MORE = ENOUGH + 100;
const CLAWS = ['claw-1', 'claw-2', 'claw-4', 'claw-5', 'claw-6', 'claw-8', 'claw-9', 'claw-10'];
/** Every claw's rows over the same ticks; `downFor(node)` gives that node's down map. */
function fleetRows(downFor, { drainedFor = () => ({}) } = {}) {
	return CLAWS.flatMap((node) =>
		rows(MORE, { node, down: downFor(node), drained: drainedFor(node) })
	);
}
const read = (r) => ({ rows: r, exists: true, unreadableLines: 0 });

test('the 12-21 shape: 7 of 8 claws down for 210 min at the same ticks is charged to none of them', () => {
	const of = reliabilityOf(read(fleetRows((n) => (n === 'claw-2' ? {} : span(300, 42)))), NOW, {
		inService: CLAWS,
	});
	for (const n of CLAWS) {
		assert.equal(of(n).downMin, 0, n);
		assert.equal(of(n).earn, true, n);
	}
	assert.match(of('claw-4').why, /210 min with the fleet dark not charged/);
	assert.doesNotMatch(
		of('claw-2').why,
		/not charged/,
		'claw-2 was up: none of its samples was dropped'
	);
});

test('a claw down on its own is charged in full, even in a fleet that also went dark', () => {
	const of = reliabilityOf(
		read(fleetRows((n) => ({ ...span(300, 42), ...(n === 'claw-5' ? span(600, 19) : {}) }))),
		NOW,
		{ inService: CLAWS }
	);
	assert.equal(of('claw-5').downMin, 95);
	assert.equal(of('claw-5').earn, false);
	assert.equal(of('claw-6').downMin, 0);
});

test('fewer than half the claws down together is NOT dark: each is charged', () => {
	const three = new Set(['claw-4', 'claw-5', 'claw-6']);
	const of = reliabilityOf(read(fleetRows((n) => (three.has(n) ? span(300, 8) : {}))), NOW, {
		inService: CLAWS,
	});
	for (const n of three) assert.equal(of(n).downMin, 40, n);
});

test('dark is judged over in-service claws: drained and out-of-service ones do not make a tick dark', () => {
	// 5 claws drained (a planned reboot wave) and down, 3 in service and up:
	// nothing in service went dark, so the one in-service claw that dips is charged.
	const drainedFive = new Set(CLAWS.slice(0, 5));
	const allTicks = Object.fromEntries(Array.from({ length: MORE }, (_, i) => [i, true]));
	const r = fleetRows(
		(n) => (drainedFive.has(n) ? span(300, 6) : n === 'claw-8' ? span(300, 6) : {}),
		{ drainedFor: (n) => (drainedFive.has(n) ? allTicks : {}) }
	);
	assert.equal(darkTicks(r, new Set(CLAWS)).size, 0);
	const of = reliabilityOf(read(r), NOW, { inService: CLAWS });
	assert.equal(of('claw-8').downMin, 30);
	// The backstop is not in service: its rows never make a claw's tick dark.
	assert.equal(
		darkTicks(rows(ENOUGH, { node: 'hokon', down: span(0, 5) }), new Set(CLAWS)).size,
		0
	);
});

test('a dark tick is not evidence: a fleet dark for most of the window cannot judge, never passes', () => {
	const of = reliabilityOf(read(fleetRows(() => span(0, 200))), NOW, { inService: CLAWS });
	assert.equal(of('claw-1').earn, null);
	assert.equal(of('claw-1').keep, null);
});
