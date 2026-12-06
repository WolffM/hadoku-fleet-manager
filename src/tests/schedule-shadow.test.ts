/**
 * Step 7's shadow clock (src/schedule-shadow.ts): predicting profiles' fires
 * and judging them against the dispatches node-reservation.ts records.
 */
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

import {
	__resetReservationForTesting,
	noteCronEnd,
	noteCronStart,
	recentCronDispatches,
	DISPATCH_HISTORY_MS,
} from '../node-reservation.js';
import {
	MATCH_AFTER_MS,
	SHADOW_DAY_FILE,
	freshState,
	readProfiles,
	shadowDayFile,
	shadowTick,
	type ShadowProfile,
} from '../schedule-shadow.js';

const at = (iso: string): number => Date.parse(iso);
const MIN = 60_000;

/** The shape of hadoku_site's profiles.json, three of its real profiles. */
const PROFILES_JSON = JSON.stringify({
	$comment: 'fixture',
	profiles: [
		{
			name: 'fleet-pulse',
			schedule: { cron: '*/10 * * * *', window: 'intraday', timezone: 'Etc/UTC', overlap: 'skip' },
			jobs: [
				{ name: 'ci:pulse', http: { url: 'http://127.0.0.1:4000/api/cron/run/ci:pulse' } },
				{ name: 'ci:second', http: { url: 'http://127.0.0.1:4000/api/cron/run/ci:second' } },
			],
		},
		{
			name: 'local-daily',
			schedule: { cron: '0 8 * * *', timezone: 'Etc/UTC', overlap: 'skip' },
			jobs: [
				{
					name: 'keys:fleet-credentials',
					http: { url: 'http://127.0.0.1:4000/api/cron/privileged/run/fleet-credentials' },
				},
			],
		},
		{
			name: 'memtriage',
			schedule: { trigger: { kind: 'psi', resource: 'memory' }, overlap: 'skip' },
			jobs: [
				{
					name: 'ops:memtriage-park',
					http: { url: 'http://127.0.0.1:4000/api/cron/run/ops:memtriage-park' },
				},
			],
		},
	],
});

afterEach(() => __resetReservationForTesting());

test('readProfiles: jobs are named as mgmt-api dispatches them; a PSI profile has no clock', () => {
	const { profiles, unclocked } = readProfiles(PROFILES_JSON);
	assert.deepEqual(
		profiles.map((p) => [p.name, p.tz, p.jobs]),
		[
			['fleet-pulse', 'Etc/UTC', ['ci:pulse', 'ci:second']],
			['local-daily', 'Etc/UTC', ['fleet-credentials']],
		]
	);
	assert.deepEqual(unclocked, ['memtriage']);
});

test('readProfiles throws on a cron or a zone it cannot read', () => {
	const bad = (schedule: object) =>
		JSON.stringify({ profiles: [{ name: 'x', schedule, jobs: [] }] });
	assert.throws(() => readProfiles(bad({ cron: '0 25 * * *' })), /outside 0-23/);
	assert.throws(
		() => readProfiles(bad({ cron: '0 1 * * *', timezone: 'Nowhere/Here' })),
		RangeError
	);
	assert.throws(() => readProfiles('{}'), /no profiles array/);
});

/** Run the clock pass by pass, one a minute, from `fromIso` to `toIso`. */
function runClock(profiles: ShadowProfile[], fromIso: string, toIso: string) {
	const state = freshState();
	const judged = [];
	const unpredicted = [];
	for (let t = at(fromIso); t <= at(toIso); t += MIN) {
		const r = shadowTick(state, profiles, recentCronDispatches(), t);
		judged.push(...r.judged);
		unpredicted.push(...r.unpredicted);
	}
	return { judged, unpredicted };
}

test('a fire whose first job starts 20 s late is dispatched, with its lag', () => {
	const { profiles } = readProfiles(PROFILES_JSON);
	noteCronStart('ci:pulse', at('2026-12-05T10:10:20Z'));
	noteCronEnd('ci:pulse', at('2026-12-05T10:11:00Z'));
	noteCronStart('ci:second', at('2026-12-05T10:11:00Z'));
	noteCronEnd('ci:second', at('2026-12-05T10:12:00Z'));
	const { judged, unpredicted } = runClock(
		profiles,
		'2026-12-05T10:05:30Z',
		'2026-12-05T10:21:30Z'
	);
	const pulse = judged.filter((j) => j.profile === 'fleet-pulse');
	assert.deepEqual(
		pulse.map((j) => [new Date(j.fireMs).toISOString().slice(11, 16), j.verdict, j.lagMs ?? null]),
		[['10:10', 'dispatched', 20_000]]
	);
	assert.deepEqual(unpredicted, []);
});

test('a fire with nothing started is missed; with the previous run still going it is overlap', () => {
	const { profiles } = readProfiles(PROFILES_JSON);
	// The 10:10 run is still in its second job at 10:20, so cron-worker skips 10:20.
	noteCronStart('ci:pulse', at('2026-12-05T10:10:05Z'));
	noteCronEnd('ci:pulse', at('2026-12-05T10:11:00Z'));
	noteCronStart('ci:second', at('2026-12-05T10:11:00Z'));
	noteCronEnd('ci:second', at('2026-12-05T10:25:00Z'));
	const { judged } = runClock(profiles, '2026-12-05T10:05:30Z', '2026-12-05T10:41:30Z');
	assert.deepEqual(
		judged
			.filter((j) => j.profile === 'fleet-pulse')
			.map((j) => [new Date(j.fireMs).toISOString().slice(11, 16), j.verdict]),
		[
			['10:10', 'dispatched'],
			['10:20', 'overlap'],
			['10:30', 'missed'],
		]
	);
});

test('a first job started with no fire near it is unpredicted (a manual run); a later job is not judged', () => {
	const { profiles } = readProfiles(PROFILES_JSON);
	noteCronStart('fleet-credentials', at('2026-12-05T15:00:00Z'));
	noteCronEnd('fleet-credentials', at('2026-12-05T15:05:00Z'));
	noteCronStart('ci:second', at('2026-12-05T15:03:00Z'));
	noteCronEnd('ci:second', at('2026-12-05T15:04:00Z'));
	const { unpredicted } = runClock(profiles, '2026-12-05T14:40:30Z', '2026-12-05T15:20:30Z');
	assert.deepEqual(unpredicted, [
		{ profile: 'local-daily', job: 'fleet-credentials', startMs: at('2026-12-05T15:00:00Z') },
	]);
});

test('after a boot nothing before it is judged: a run already going is not unpredicted', () => {
	const { profiles } = readProfiles(PROFILES_JSON);
	// The 08:00 fire happened before this process booted at 08:02; its job starts at 08:03.
	noteCronStart('fleet-credentials', at('2026-12-05T08:03:00Z'));
	const { judged, unpredicted } = runClock(
		profiles,
		'2026-12-05T08:02:00Z',
		'2026-12-05T08:30:00Z'
	);
	assert.deepEqual(unpredicted, []);
	assert.ok(judged.every((j) => j.fireMs > at('2026-12-05T08:02:00Z')));
});

test('a fire is judged only once its window has closed', () => {
	const { profiles } = readProfiles(PROFILES_JSON);
	const state = freshState();
	shadowTick(state, profiles, [], at('2026-12-05T10:05:00Z'));
	const early = shadowTick(state, profiles, [], at('2026-12-05T10:10:00Z') + MATCH_AFTER_MS - MIN);
	assert.deepEqual(
		early.judged.map((j) => j.profile),
		[]
	);
	const late = shadowTick(state, profiles, [], at('2026-12-05T10:10:00Z') + MATCH_AFTER_MS);
	assert.deepEqual(
		late.judged.map((j) => [j.profile, j.verdict]),
		[['fleet-pulse', 'missed']]
	);
});

test('the dispatch history keeps a run going however old, and drops finished ones past the window', () => {
	const t0 = at('2026-12-05T00:00:00Z');
	noteCronStart('long', t0);
	noteCronStart('short', t0 + MIN);
	noteCronEnd('short', t0 + 2 * MIN);
	noteCronStart('recent', t0 + 3 * MIN);
	noteCronEnd('recent', t0 + DISPATCH_HISTORY_MS);
	noteCronStart('later', t0 + DISPATCH_HISTORY_MS + 10 * MIN);
	assert.deepEqual(
		recentCronDispatches().map((d) => [d.name, d.endMs === null]),
		[
			['long', true],
			['recent', false],
			['later', true],
		]
	);
});

test('a job run twice at once: each end closes the newest open run of its name', () => {
	noteCronStart('dup', 1_000);
	noteCronStart('dup', 2_000);
	noteCronEnd('dup', 3_000);
	assert.deepEqual(
		recentCronDispatches().map((d) => [d.startMs, d.endMs]),
		[
			[1_000, null],
			[2_000, 3_000],
		]
	);
});

test("a day's verdict file is named for its UTC day, and its reader's pattern knows it", () => {
	const name = shadowDayFile(at('2026-12-05T23:59:59Z'));
	assert.equal(name, 'shadow-2026-12-05.jsonl');
	assert.equal(SHADOW_DAY_FILE.exec(name)?.[1], '2026-12-05');
	assert.equal(
		SHADOW_DAY_FILE.exec('2026-12-05.jsonl'),
		null,
		"decision-log's day files are not ours"
	);
});
