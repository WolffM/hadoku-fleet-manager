/**
 * toolchain-deferral-streak: a node deferred four nights running pages; three
 * or fewer, or any run that actually reached a verdict, does not.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	DEFERRAL_REASONS_KEPT,
	DEFERRAL_STREAK_PAGE_AFTER,
	deferralStreakFindings,
	nextDeferralStreaks,
	readDeferralStreaks,
	writeDeferralStreaks,
} from './toolchain-deferral-streak.mjs';

function withDir(fn) {
	const dir = mkdtempSync(join(tmpdir(), 'deferral-streak-'));
	try {
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('a missing file reads as no streaks, not a throw', () => {
	withDir((dir) => {
		assert.deepEqual(readDeferralStreaks(join(dir, 'nope.json')), {});
	});
});

test('an unparseable or non-object file reads as no streaks', () => {
	withDir((dir) => {
		const p = join(dir, 's.json');
		writeFileSync(p, '{ not json');
		assert.deepEqual(readDeferralStreaks(p), {});
		writeFileSync(p, '[1,2,3]');
		assert.deepEqual(readDeferralStreaks(p), {});
		writeFileSync(p, 'null');
		assert.deepEqual(readDeferralStreaks(p), {});
	});
});

test('a non-numeric or negative entry is dropped, not propagated', () => {
	withDir((dir) => {
		const p = join(dir, 's.json');
		writeFileSync(
			p,
			JSON.stringify({ a: 'two', b: -1, c: 2, d: { nights: 'x' }, e: { nights: 1, reasons: 'no' } })
		);
		assert.deepEqual(readDeferralStreaks(p), {
			c: { nights: 2, reasons: [] },
			e: { nights: 1, reasons: [] },
		});
	});
});

test('the legacy bare count (the file before #209) still reads, as nights with no reasons', () => {
	withDir((dir) => {
		const p = join(dir, 's.json');
		writeFileSync(p, JSON.stringify({ 'claw-8': 4 }));
		assert.deepEqual(readDeferralStreaks(p), { 'claw-8': { nights: 4, reasons: [] } });
	});
});

const st = (nights, ...reasons) => ({
	nights,
	reasons: reasons.map((reason, i) => ({ at: `2026-12-0${i + 1}T12:30:00.000Z`, reason })),
});

test('a deferred node EXTENDS its streak and keeps its reason; any other status resets it', () => {
	const previous = { 'claw-a': st(2, 'r1', 'r2'), 'claw-b': st(5), 'claw-c': st(1, 'x') };
	const statuses = [
		{ node: 'claw-a', status: 'deferred', reason: 'queue under pressure: 3 run(s) waiting' },
		{ node: 'claw-b', status: 'updated' }, // reset: the cycle reached it
		{ node: 'claw-c', status: 'current' }, // reset
		{ node: 'claw-d', status: 'deferred' }, // new, and no reason given
	];
	const at = new Date().toISOString();
	assert.deepEqual(nextDeferralStreaks(previous, statuses, at), {
		'claw-a': {
			nights: 3,
			reasons: [
				...previous['claw-a'].reasons,
				{ at, reason: 'queue under pressure: 3 run(s) waiting' },
			],
		},
		'claw-d': { nights: 1, reasons: [{ at, reason: 'no reason given' }] },
	});
});

test('the reasons kept are bounded, newest last', () => {
	let s = {};
	for (let i = 0; i < 12; i++) {
		s = nextDeferralStreaks(s, [{ node: 'n', status: 'deferred', reason: `r${i}` }], `t${i}`);
	}
	assert.equal(s.n.nights, 12);
	assert.equal(s.n.reasons.length, DEFERRAL_REASONS_KEPT);
	assert.equal(s.n.reasons.at(-1).reason, 'r11');
});

test('round trip: write then read gives back the same streaks', () => {
	withDir((dir) => {
		const p = join(dir, 's.json');
		const streaks = { 'claw-a': st(4, 'a', 'b', 'c', 'd') };
		writeDeferralStreaks(streaks, p);
		assert.deepEqual(readDeferralStreaks(p), streaks);
	});
});

test("PAGE RULE: more than 3 nights in a row pages, named with the node and each night's reason", () => {
	const findings = deferralStreakFindings({
		'claw-a': st(
			4,
			'already drained by someone else',
			'queue under pressure: 2 run(s) waiting',
			'c',
			'd'
		),
		'claw-b': st(3),
		'claw-c': st(0),
	});
	assert.deepEqual(
		findings.map((f) => f.node),
		['claw-a']
	);
	assert.equal(findings[0].kind, 'deferral-streak');
	assert.match(findings[0].reason, /4 night/);
	assert.match(
		findings[0].reason,
		/2026-12-01: already drained by someone else; 2026-12-02: queue under pressure/
	);
	assert.doesNotMatch(findings[0].reason, /not recorded/);
});

test('nights from before the reasons were kept are said to be unrecorded, never guessed', () => {
	const [f] = deferralStreakFindings({ 'claw-8': st(5, 'queue under pressure: x') });
	assert.match(
		f.reason,
		/4 earlier night\(s\): reason not recorded; 2026-12-01: queue under pressure: x/
	);
});

test('MUTATION: reverting the threshold check (always finding, or never) fails against this fixture', () => {
	const streaks = { exactly3: st(3), four: st(4), zero: st(0) };

	// REVERTED to ">= pageAfter" (one off): exactly3 would wrongly page.
	const tooEager = Object.entries(streaks)
		.filter(([, v]) => v.nights >= DEFERRAL_STREAK_PAGE_AFTER)
		.map(([node]) => node);
	assert.deepEqual(
		tooEager,
		['exactly3', 'four'],
		'sanity: the off-by-one variant would page on exactly3 too'
	);

	// RESTORED: the real function pages only past the threshold.
	const real = deferralStreakFindings(streaks).map((f) => f.node);
	assert.deepEqual(real, ['four'], 'exactly 3 must not page; only strictly more than 3 does');
});

test('DEFERRAL_STREAK_PAGE_AFTER is 3', () => {
	assert.equal(DEFERRAL_STREAK_PAGE_AFTER, 3);
});
