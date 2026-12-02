/**
 * src/host-pressure.ts — the production host's early warning. Fixtures are the
 * measured numbers in that module's header: each real event must warn, the
 * harmless capped write storm must not.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	cgroupAncestry,
	heaviestCgroups,
	humanDuration,
	initialPressureState,
	ownCgroup,
	parseHighEvents,
	parsePsi,
	pressureMessage,
	pressureReasons,
	pressureStatePath,
	readThrottles,
	stepPressure,
	unreadableParts,
	PRESSURE_CLEAR_SAMPLES,
	PRESSURE_REPOST_MS,
	PRESSURE_SAMPLE_MS,
	PRESSURE_SUSTAIN_MS,
	type PressureSample,
	type PressureState,
} from '../host-pressure.js';

const psi = (some10: number, full10 = 0) => ({ some10, full10 });
const sample = (o: {
	hostIo?: [number, number];
	hostMem?: number;
	prodIo?: number;
	prodMem?: number;
}): PressureSample => ({
	host: { io: psi(...(o.hostIo ?? [3, 2])), mem: psi(o.hostMem ?? 0) },
	prod: {
		cgroup: '/system.slice/pm2-hadoku.service',
		io: psi(o.prodIo ?? 0),
		mem: psi(o.prodMem ?? 0),
		throttles: [],
	},
});

const QUIET = sample({});
// 2026-11-28 app.slice small-file storm under the 60M cap: harmless to prod.
const CAPPED_STORM = sample({ hostIo: [64.1, 44.5], prodIo: 22.9, hostMem: 2.8 });
const E1_WRITE_STORM = sample({ hostIo: [97.3, 58], prodIo: 45 });
const E2_IO_FULL = sample({ hostIo: [94.7, 64.9], prodIo: 12 });
const E4_PROD_MEMORY = sample({ hostMem: 44, prodMem: 84 });

test('parsePsi reads avg10 of some and full', () => {
	const t =
		'some avg10=1.76 avg60=1.03 avg300=1.07 total=47950326105\nfull avg10=0.92 avg60=0.61 avg300=0.60 total=1\n';
	assert.deepEqual(parsePsi(t), { some10: 1.76, full10: 0.92 });
	assert.equal(parsePsi('garbage'), null);
});

test('ownCgroup takes the cgroup v2 line', () => {
	assert.equal(
		ownCgroup('0::/system.slice/pm2-hadoku.service\n'),
		'/system.slice/pm2-hadoku.service'
	);
	assert.equal(ownCgroup('1:name=systemd:/x\n'), null);
});

test('every measured event crosses a line; quiet and the capped storm do not', () => {
	assert.deepEqual(pressureReasons(QUIET), []);
	assert.deepEqual(pressureReasons(CAPPED_STORM), []);
	assert.match(pressureReasons(E1_WRITE_STORM).join(), /prod io some 45%/);
	assert.match(pressureReasons(E2_IO_FULL).join(), /host io full 64.9%/);
	assert.match(pressureReasons(E4_PROD_MEMORY).join(), /prod memory some 84%/);
	assert.match(pressureReasons(E4_PROD_MEMORY).join(), /host memory some 44%/);
});

test('one sample over a line does not warn; two do, for the state file, without a post', () => {
	let s: PressureState = initialPressureState();
	let r = stepPressure(s, E4_PROD_MEMORY, 1_000_000);
	assert.equal(r.event, null);
	assert.equal(r.next.level, 'ok');
	s = r.next;
	r = stepPressure(s, E4_PROD_MEMORY, 1_002_000);
	assert.equal(r.event, 'enter');
	assert.equal(r.post, null, 'a PSI line posts only once sustained (#195)');
	assert.equal(r.next.level, 'warn');
	s = r.next;
	r = stepPressure(s, E4_PROD_MEMORY, 1_004_000);
	assert.equal(r.event, null, 'staying in warn is not a second enter');
});

/**
 * Run one episode of `overMs` over a line, then calm until it clears, every
 * PRESSURE_SAMPLE_MS from `t0`. Returns every post it made, in order.
 */
function episode(
	s: PressureState,
	over: PressureSample,
	overMs: number,
	t0: number
): { posts: string[]; next: PressureState; end: number } {
	const posts: string[] = [];
	let t = t0;
	for (; t < t0 + overMs; t += PRESSURE_SAMPLE_MS) {
		const r = stepPressure(s, over, t);
		if (r.post) posts.push(r.post);
		s = r.next;
	}
	for (let i = 0; i < PRESSURE_CLEAR_SAMPLES; i++, t += PRESSURE_SAMPLE_MS) {
		const r = stepPressure(s, QUIET, t);
		if (r.post) posts.push(r.post);
		s = r.next;
	}
	assert.equal(s.level, 'ok', 'the episode cleared');
	return { posts, next: s, end: t };
}

test('#195: the recorded episode lengths: 42 s posts nothing, 5 min+ posts once and its end', () => {
	// 11-28..12-02: median episode 42 s, p90 94 s; the one that mattered ran 5h44m.
	const T = 1_000_000_000;
	let r = episode(initialPressureState(), E4_PROD_MEMORY, 42_000, T);
	assert.deepEqual(r.posts, [], 'a 42 s episode, the median, is silent, its clearing too');
	r = episode(r.next, E2_IO_FULL, 94_000, r.end);
	assert.deepEqual(r.posts, [], 'the p90, 94 s, is silent');
	r = episode(r.next, E4_PROD_MEMORY, PRESSURE_SUSTAIN_MS - 4_000, r.end);
	assert.deepEqual(r.posts, [], 'just under the sustain window is silent');
	r = episode(r.next, E4_PROD_MEMORY, 20_724_000, r.end);
	assert.deepEqual(
		r.posts,
		['warn', 'clear'],
		'the 5h44m stall posts once, and once more as it ends'
	);
});

test('#195: the post lands when the episode has held the sustain window, and a calm blip does not reset it', () => {
	const B = 1_000_000_000; // past the first repost window, as the live loop always is
	let s = stepPressure(initialPressureState(), E4_PROD_MEMORY, B).next;
	s = stepPressure(s, E4_PROD_MEMORY, B + 2_000).next;
	const since = Date.parse(s.since ?? '');
	// Calm for less than the clear window, mid-episode: still one episode.
	for (let i = 1; i < PRESSURE_CLEAR_SAMPLES; i++)
		s = stepPressure(s, QUIET, B + 2_000 + i * 2_000).next;
	assert.equal(s.level, 'warn');
	let r = stepPressure(s, E4_PROD_MEMORY, since + PRESSURE_SUSTAIN_MS - 2_000);
	assert.equal(r.post, null);
	r = stepPressure(r.next, E4_PROD_MEMORY, since + PRESSURE_SUSTAIN_MS);
	assert.equal(r.post, 'warn');
	assert.equal(
		stepPressure(r.next, E4_PROD_MEMORY, since + PRESSURE_SUSTAIN_MS + 10_000).post,
		null
	);
});

test('a blip between over samples resets the count', () => {
	let s = stepPressure(initialPressureState(), E1_WRITE_STORM, 0).next;
	s = stepPressure(s, QUIET, 2_000).next;
	const r = stepPressure(s, E1_WRITE_STORM, 4_000);
	assert.equal(r.event, null);
});

test('clears only after PRESSURE_CLEAR_SAMPLES calm samples', () => {
	let s = stepPressure(initialPressureState(), E2_IO_FULL, 0).next;
	s = stepPressure(s, E2_IO_FULL, 2_000).next;
	assert.equal(s.level, 'warn');
	for (let i = 1; i < PRESSURE_CLEAR_SAMPLES; i++) {
		const r = stepPressure(s, QUIET, 2_000 + i * 2_000);
		assert.equal(r.event, null);
		s = r.next;
	}
	const r = stepPressure(s, QUIET, 100_000);
	assert.equal(r.event, 'clear');
	assert.equal(r.next.level, 'ok');
});

test('a sustained episode re-entering inside the repost window does not post again', () => {
	const T = 1_000_000_000;
	let r = episode(initialPressureState(), E2_IO_FULL, PRESSURE_SUSTAIN_MS + 10_000, T);
	assert.deepEqual(r.posts, ['warn', 'clear']);
	// The next sustained episode starts well inside 10 min of the first post.
	r = episode(r.next, E2_IO_FULL, PRESSURE_SUSTAIN_MS + 10_000, r.end);
	assert.deepEqual(
		r.posts,
		[],
		'inside the repost window, and an unposted episode clears silently'
	);
	r = episode(r.next, E2_IO_FULL, PRESSURE_SUSTAIN_MS + 10_000, T + 2 * PRESSURE_REPOST_MS);
	assert.deepEqual(r.posts, ['warn', 'clear']);
});

test('an unreadable PSI is named, never read as calm', () => {
	const blind: PressureSample = {
		host: { io: null, mem: psi(0) },
		prod: { cgroup: null, io: null, mem: null, throttles: null },
	};
	assert.deepEqual(unreadableParts(blind), ['host io', 'prod io', 'prod memory', 'prod throttle']);
	assert.deepEqual(unreadableParts(QUIET), []);
});

test('the state file lives on the runtime tmpfs', () => {
	assert.equal(
		pressureStatePath({ XDG_RUNTIME_DIR: '/run/user/1000' }),
		'/run/user/1000/fleet/host-pressure.json'
	);
});

// 2026-11-29 12:06-17:50Z: the unit's own count rose by thousands a second
// under a 26G memory.high (hadoku-fleet-manager#183).
const UNIT = '/system.slice/pm2-hadoku.service';
// Past the first repost window, as the live loop always is.
const T0 = 1_000_000_000;
const throttled = (events: number, high = '27917287424'): PressureSample => ({
	...QUIET,
	prod: {
		...QUIET.prod,
		cgroup: `${UNIT}/main`,
		throttles: [
			{ cgroup: `${UNIT}/main`, high: 'max', events: 0 },
			{ cgroup: UNIT, high, events },
			{ cgroup: '/system.slice', high: 'max', events: 0 },
		],
	},
});

test('a rising memory.high count above prod warns, at any PSI; the first sample only records it', () => {
	let r = stepPressure(initialPressureState(), throttled(77_540_386), T0);
	assert.deepEqual(r.reasons, [], 'a cumulative count from before is history');
	r = stepPressure(r.next, throttled(77_548_000), T0 + 2_000);
	assert.match(
		r.reasons.join(),
		/prod throttled by memory\.high=26\.0G on \/system\.slice\/pm2-hadoku\.service \(\+7614 high events\)/
	);
	assert.equal(r.event, null, 'one rising sample is not yet a warning');
	r = stepPressure(r.next, throttled(77_556_000), T0 + 4_000);
	assert.equal(r.event, 'enter');
	assert.equal(r.post, 'warn', 'a throttle still posts at once (#195)');
});

test('#195: a throttle that appears inside a PSI episode posts at once', () => {
	const both = (events: number): PressureSample => ({
		...throttled(events),
		prod: { ...throttled(events).prod, mem: psi(84) },
	});
	let r = stepPressure(initialPressureState(), both(100), T0);
	r = stepPressure(r.next, E4_PROD_MEMORY, T0 + 2_000);
	assert.equal(r.event, 'enter');
	assert.equal(r.post, null);
	r = stepPressure(r.next, both(100), T0 + 4_000);
	assert.equal(r.post, null, 'a count that has not risen is not a throttle');
	r = stepPressure(r.next, both(900), T0 + 6_000);
	assert.equal(r.post, 'warn');
});

test('#195: the post says in plain words what is short, for how long, and who is stalling most', () => {
	const msg = pressureMessage({
		host: 'hokon',
		findings: [
			{ line: 'prodMemSome', pct: 26 },
			{ line: 'hostMemSome', pct: 31 },
		],
		heldMs: 300_000,
		heavy: [
			{ cgroup: 'app.slice/ci-claw-x', some10: 61 },
			{ cgroup: 'system.slice/pm2-hadoku.service', some10: 26 },
		],
	});
	assert.match(msg, /hokon has been short of memory for 5 min/);
	assert.match(msg, /prod tasks stalled 26% of the time; tasks host-wide stalled 31% of the time/);
	assert.match(
		msg,
		/Heaviest memory stall: app\.slice\/ci-claw-x 61%, system\.slice\/pm2-hadoku\.service 26%/
	);
	assert.match(msg, /Claws drop the coordinator after 10 s of stall/);
	assert.doesNotMatch(msg, /early warning|\(line \d+\)/);
	const io = pressureMessage({
		host: 'hokon',
		findings: [{ line: 'hostIoFull', pct: 64.9 }],
		heldMs: 20_724_000,
		heavy: null,
	});
	assert.match(io, /hokon has had its disk saturated for 5 h 45 min/);
	assert.match(io, /the cgroups could not be read/);
	assert.equal(humanDuration(42_000), '42 s');
});

test('#195: heaviestCgroups ranks the children of system.slice, user.slice and app.slice by some avg10', async () => {
	const root = mkdtempSync(join(tmpdir(), 'heavy-'));
	const put = (c: string, some: number) => {
		mkdirSync(join(root, c), { recursive: true });
		writeFileSync(
			join(root, c, 'memory.pressure'),
			`some avg10=${some} avg60=0 avg300=0 total=1\nfull avg10=0 avg60=0 avg300=0 total=1\n`
		);
	};
	put('system.slice/pm2-hadoku.service', 26);
	put('system.slice/garage.service', 1.5);
	put('user.slice/user-1000.slice', 12);
	put('user.slice/user-1000.slice/user@1000.service/app.slice/ci-claw-x', 61);
	mkdirSync(join(root, 'system.slice/vanished.service'), { recursive: true });
	assert.deepEqual(await heaviestCgroups('memory', root), [
		{ cgroup: 'app.slice/ci-claw-x', some10: 61 },
		{ cgroup: 'system.slice/pm2-hadoku.service', some10: 26 },
		{ cgroup: 'user.slice/user-1000.slice', some10: 12 },
	]);
	assert.equal(await heaviestCgroups('memory', join(root, 'nothing')), null);
});

test('a count that stopped rising once the cap came off is calm', () => {
	// Live 2026-11-29 18:03Z: memory.high=max, the count frozen at 81,741,676.
	let s = stepPressure(initialPressureState(), throttled(81_741_676, 'max'), 0).next;
	for (let i = 1; i <= 3; i++) {
		const r = stepPressure(s, throttled(81_741_676, 'max'), i * 2_000);
		assert.deepEqual(r.reasons, []);
		s = r.next;
	}
});

test('an unreadable throttle read is named, and keeps the last counts across the gap', () => {
	const blind: PressureSample = { ...QUIET, prod: { ...QUIET.prod, throttles: null } };
	assert.deepEqual(unreadableParts(blind), ['prod throttle']);
	let s = stepPressure(initialPressureState(), throttled(100), 0).next;
	s = stepPressure(s, blind, 2_000).next;
	assert.equal(s.highEvents[UNIT], 100);
	assert.match(stepPressure(s, throttled(200), 4_000).reasons.join(), /\+100 high events/);
});

test('cgroupAncestry walks up to, not including, the root', () => {
	assert.deepEqual(cgroupAncestry(`${UNIT}/main`), [`${UNIT}/main`, UNIT, '/system.slice']);
	assert.equal(parseHighEvents('low 4096\nhigh 81741676\nmax 0\n'), 81741676);
	assert.equal(parseHighEvents('low 1\n'), null);
});

test('readThrottles reads memory.high and the LOCAL count of each ancestor; a missing file is null', async () => {
	const root = mkdtempSync(join(tmpdir(), 'throttle-'));
	const put = (c: string, high: string, local: number, hier: number) => {
		mkdirSync(join(root, c), { recursive: true });
		writeFileSync(join(root, c, 'memory.high'), `${high}\n`);
		writeFileSync(join(root, c, 'memory.events.local'), `low 0\nhigh ${local}\nmax 0\n`);
		writeFileSync(join(root, c, 'memory.events'), `low 0\nhigh ${hier}\nmax 0\n`);
	};
	put('system.slice', 'max', 0, 500);
	put('system.slice/pm2-hadoku.service', '27917287424', 400, 500);
	put('system.slice/pm2-hadoku.service/main', 'max', 0, 0);
	assert.deepEqual(await readThrottles(`${UNIT}/main`, root), [
		{ cgroup: `${UNIT}/main`, high: 'max', events: 0 },
		{ cgroup: UNIT, high: '27917287424', events: 400 },
		{ cgroup: '/system.slice', high: 'max', events: 0 },
	]);
	assert.equal(await readThrottles(`${UNIT}/ppe`, root), null);
});
