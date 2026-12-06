/**
 * The cron clock (src/lib/cron-clock.ts) against every schedule hadoku_site's
 * services/cron-worker/profiles.json declared on 2026-12-05, with each day's
 * fires counted by hand, and against both daylight-saving edges in the one
 * other zone those schedules use.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { cronMatches, firesBetween, parseCron, wallClock } from '../lib/cron-clock.js';

const at = (iso: string): number => Date.parse(iso);
const hhmm = (ms: number): string => new Date(ms).toISOString().slice(11, 16);
/** Fires on the UTC day `day` (YYYY-MM-DD). */
const firesOn = (expr: string, tz: string, day: string): number[] =>
	firesBetween(parseCron(expr), tz, at(`${day}T00:00:00Z`) - 60_000, at(`${day}T23:59:00Z`));

// Every distinct (cron, timezone) in profiles.json on 2026-12-05, and how many
// times it fires on Saturday 2026-12-05, Sunday 2026-12-06 and Tuesday
// 2026-12-01 (UTC days).
const DECLARED: Array<[string, string, number, number, number]> = [
	['0 3 * * *', 'Etc/UTC', 1, 1, 1],
	['0 6 * * SUN', 'Etc/UTC', 0, 1, 0],
	['0 7 * * *', 'Etc/UTC', 1, 1, 1],
	['7-59/15 * * * *', 'Etc/UTC', 96, 96, 96],
	['3-59/10 * * * *', 'Etc/UTC', 144, 144, 144],
	['1-59/15 * * * *', 'Etc/UTC', 96, 96, 96],
	['30 22 * * *', 'America/Los_Angeles', 1, 1, 1],
	['0 23 * * *', 'America/Los_Angeles', 1, 1, 1],
	['0 8 * * *', 'America/Los_Angeles', 1, 1, 1],
	['0 10 * * *', 'Etc/UTC', 1, 1, 1],
	['45 10 * * SUN', 'Etc/UTC', 0, 1, 0],
	['45 11 1 * *', 'Etc/UTC', 0, 0, 1],
	['0 8 * * *', 'Etc/UTC', 1, 1, 1],
	['0 13 * * *', 'Etc/UTC', 1, 1, 1],
	['45 12 * * *', 'Etc/UTC', 1, 1, 1],
	['15 13 * * *', 'Etc/UTC', 1, 1, 1],
	['15 * * * *', 'Etc/UTC', 24, 24, 24],
	['35 * * * *', 'Etc/UTC', 24, 24, 24],
	['0 12 * * *', 'Etc/UTC', 1, 1, 1],
	['25 * * * *', 'Etc/UTC', 24, 24, 24],
	['*/10 * * * *', 'Etc/UTC', 144, 144, 144],
	['*/30 * * * *', 'Etc/UTC', 48, 48, 48],
	['40 * * * *', 'Etc/UTC', 24, 24, 24],
	['30 10 * * *', 'Etc/UTC', 1, 1, 1],
	['20 11 * * *', 'Etc/UTC', 1, 1, 1],
	['0 */6 * * *', 'Etc/UTC', 4, 4, 4],
	['30 */6 * * *', 'Etc/UTC', 4, 4, 4],
];

for (const [expr, tz, sat, sun, tue] of DECLARED) {
	test(`${expr} (${tz}) fires ${sat}/${sun}/${tue} times on a Saturday/Sunday/the 1st`, () => {
		assert.equal(firesOn(expr, tz, '2026-12-05').length, sat);
		assert.equal(firesOn(expr, tz, '2026-12-06').length, sun);
		assert.equal(firesOn(expr, tz, '2026-12-01').length, tue);
	});
}

test('steps land on the declared minutes', () => {
	assert.deepEqual(firesOn('7-59/15 * * * *', 'Etc/UTC', '2026-12-05').slice(0, 4).map(hhmm), [
		'00:07',
		'00:22',
		'00:37',
		'00:52',
	]);
	assert.deepEqual(firesOn('30 */6 * * *', 'Etc/UTC', '2026-12-05').map(hhmm), [
		'00:30',
		'06:30',
		'12:30',
		'18:30',
	]);
});

test('a zoned schedule follows its zone across daylight saving', () => {
	// 22:30 Pacific: 06:30Z the next UTC day in winter (PST, -8), 05:30Z in summer (PDT, -7).
	assert.deepEqual(firesOn('30 22 * * *', 'America/Los_Angeles', '2026-01-16').map(hhmm), [
		'06:30',
	]);
	assert.deepEqual(firesOn('30 22 * * *', 'America/Los_Angeles', '2026-07-16').map(hhmm), [
		'05:30',
	]);
	// 2026-03-08 02:00 Pacific jumps to 03:00: 02:30 does not exist and never fires.
	const spring = firesBetween(
		parseCron('30 2 * * *'),
		'America/Los_Angeles',
		at('2026-03-08T07:00:00Z'),
		at('2026-03-08T12:00:00Z')
	);
	assert.deepEqual(spring, []);
	// 2026-11-01 02:00 Pacific falls back to 01:00: 01:30 happens twice.
	const fall = firesBetween(
		parseCron('30 1 * * *'),
		'America/Los_Angeles',
		at('2026-11-01T07:00:00Z'),
		at('2026-11-01T11:00:00Z')
	);
	assert.deepEqual(fall.map(hhmm), ['08:30', '09:30']);
});

test('both day fields restricted: either matches (the Vixie rule)', () => {
	const spec = parseCron('0 0 1 * MON');
	assert.ok(cronMatches(spec, at('2026-12-01T00:00:00Z'), 'Etc/UTC'), 'the 1st, a Tuesday');
	assert.ok(cronMatches(spec, at('2026-12-07T00:00:00Z'), 'Etc/UTC'), 'a Monday, the 7th');
	assert.ok(!cronMatches(spec, at('2026-12-08T00:00:00Z'), 'Etc/UTC'), 'a Tuesday, the 8th');
});

test('day names, month names, 7 as Sunday, lists and ranges', () => {
	const sun7 = parseCron('0 0 * * 7');
	assert.ok(cronMatches(sun7, at('2026-12-06T00:00:00Z'), 'Etc/UTC'));
	assert.deepEqual(
		[...parseCron('0 0 * JAN-MAR,DEC mon-fri').month].sort((a, b) => a - b),
		[1, 2, 3, 12]
	);
	assert.deepEqual([...parseCron('0 0 * * mon-fri').dow].sort(), [1, 2, 3, 4, 5]);
	assert.deepEqual(
		[...parseCron('5,10-12 * * * *').minute].sort((a, b) => a - b),
		[5, 10, 11, 12]
	);
});

test('anything it does not understand throws, naming the expression', () => {
	for (const bad of [
		'* * * *',
		'61 * * * *',
		'*/0 * * * *',
		'0 0 * * FOO',
		'5-1 * * * *',
		'1/2/3 * * * *',
		'0 24 * * *',
	]) {
		assert.throws(
			() => parseCron(bad),
			new RegExp(`cron ${JSON.stringify(bad).replaceAll('*', '\\*').replaceAll('/', '\\/')}`),
			bad
		);
	}
});

test('an unknown zone throws rather than being read as UTC', () => {
	assert.throws(() => wallClock(0, 'Mars/Olympus_Mons'), RangeError);
});

test("firesBetween is (after, upto]: a fire exactly at `after` is the previous pass's", () => {
	const spec = parseCron('*/10 * * * *');
	assert.deepEqual(
		firesBetween(spec, 'Etc/UTC', at('2026-12-05T10:00:00Z'), at('2026-12-05T10:20:00Z')).map(hhmm),
		['10:10', '10:20']
	);
});
