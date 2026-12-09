/**
 * deploy/systemd/pm2-protection/pm2-split.sh, run against a fake cgroupfs and
 * a fake /proc. The fake cannot do what the kernel does on a move (take the pid
 * out of the source cgroup), so each case sets up the state the kernel would
 * leave and asserts what the script WROTE.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(
	import.meta.dirname,
	'..',
	'..',
	'deploy',
	'systemd',
	'pm2-protection',
	'pm2-split.sh'
);
const UNIT = 'system.slice/pm2-hadoku.service';
const GiB = 1024 ** 3;
const MiB = 1024 ** 2;
/** main/'s floor for the rig's default unit floor: the unit's 12G less the tunnel's 256M. */
const MAIN_MIN = String(12 * GiB - 256 * MiB);

/**
 * procs: { pid: pm2AppName | null }; layout: { '': [pids], main: [pids], ppe: [pids] }.
 * unitHigh / unitMin: the unit's memory.high / memory.min as the kernel would
 * read them (systemd's knobs); null leaves the file out.
 */
function rig({
	procs,
	layout,
	subtree = '',
	unitHigh = 'max',
	unitHighEvents = 0,
	unitMin = String(12 * GiB),
}) {
	const root = mkdtempSync(join(tmpdir(), 'pm2-split-'));
	const cg = join(root, 'cg');
	const proc = join(root, 'proc');
	const unit = join(cg, UNIT);
	mkdirSync(cg);
	for (const [sub, pids] of Object.entries(layout)) {
		const dir = join(unit, sub);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'cgroup.procs'), pids.map((p) => `${p}\n`).join(''));
	}
	if (existsSync(unit)) {
		writeFileSync(join(unit, 'cgroup.subtree_control'), subtree);
		if (unitHigh !== null) writeFileSync(join(unit, 'memory.high'), `${unitHigh}\n`);
		if (unitMin !== null) writeFileSync(join(unit, 'memory.min'), `${unitMin}\n`);
		writeFileSync(join(unit, 'memory.events.local'), `low 0\nhigh ${unitHighEvents}\nmax 0\n`);
	}
	for (const [pid, name] of Object.entries(procs)) {
		mkdirSync(join(proc, pid), { recursive: true });
		const env = ['PATH=/usr/bin', ...(name ? [`name=${name}`, 'pm_id=7'] : [])];
		writeFileSync(join(proc, pid, 'environ'), env.map((e) => `${e}\0`).join(''));
	}
	return { root, cg, proc, unit, statusFile: join(root, 'status.json') };
}

function run(r, ...args) {
	const res = spawnSync('bash', [SCRIPT, '--once', ...args], {
		encoding: 'utf8',
		env: {
			...process.env,
			CG_ROOT: r.cg,
			PROC_ROOT: r.proc,
			STATUS_FILE: r.statusFile,
			PPE_APPS: 'cardtable-ppe',
			TUNNEL_APPS: 'tunnel',
			TUNNEL_GRACE: r.tunnelGrace ?? '60',
		},
	});
	const st = existsSync(r.statusFile) ? JSON.parse(readFileSync(r.statusFile, 'utf8')) : null;
	return { code: res.status, out: res.stdout, err: res.stderr, st };
}

const lines = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean) : []);
const read = (f) => (existsSync(f) ? readFileSync(f, 'utf8').trim() : null);

test('first pass: every pid in the flat unit goes to main/, PPE-named ones to ppe/', () => {
	const r = rig({
		procs: { 10: null, 11: 'cardtable', 12: 'cardtable-ppe', 13: 'scraper' },
		layout: { '': [10, 11, 12, 13] },
	});
	const { st, code } = run(r);
	assert.deepEqual(lines(join(r.unit, 'main', 'cgroup.procs')).sort(), ['10', '11', '13']);
	assert.deepEqual(lines(join(r.unit, 'ppe', 'cgroup.procs')), ['12']);
	// The fake parent still lists them (no kernel), so memory cannot be
	// delegated yet: that is reported as a failure, never passed.
	assert.equal(st.ok, false);
	assert.equal(st.memoryDelegated, false);
	assert.ok(
		st.problems.some((p) => /still in the unit's own cgroup/.test(p)),
		st.problems.join('; ')
	);
	assert.notEqual(code, 0);
});

test('a PPE process that started in main/ is moved; a scraper Xvfb with no PPE name stays', () => {
	const r = rig({
		procs: { 10: null, 11: 'cardtable', 20: 'cardtable-ppe', 21: 'scraper' },
		layout: { '': [], main: [10, 11, 20, 21], ppe: [] },
		subtree: 'memory',
	});
	run(r);
	assert.deepEqual(lines(join(r.unit, 'ppe', 'cgroup.procs')), ['20']);
	assert.deepEqual(
		lines(join(r.unit, 'main', 'cgroup.procs')),
		['10', '11', '20', '21'],
		'nothing re-written into main/'
	);
});

test('with the parent empty, memory is delegated and the knobs set: main claims the floor, ppe none', () => {
	const r = rig({
		procs: { 10: null, 12: 'cardtable-ppe' },
		layout: { '': [], main: [10], ppe: [12] },
	});
	const { st, code, out, err } = run(r);
	assert.match(read(join(r.unit, 'cgroup.subtree_control')), /memory/);
	// FINITE, never max: at the unit's own limit a min=max main/ cannot give
	// back even its page cache (hadoku-fleet-manager#260).
	assert.equal(read(join(r.unit, 'main', 'memory.min')), MAIN_MIN);
	assert.equal(read(join(r.unit, 'main', 'memory.low')), 'max');
	// Prod never swaps (2026-11-28 20:07:37Z: prod's loop froze 19 s faulting
	// its own swapped pages back behind another slice's swap storm).
	assert.equal(read(join(r.unit, 'main', 'memory.swap.max')), '0');
	// Prod is never throttled (hadoku-fleet-manager#183: 5h44m at a 26G cap).
	assert.equal(read(join(r.unit, 'main', 'memory.high')), 'max');
	assert.equal(read(join(r.unit, 'ppe', 'memory.min')), '0');
	assert.equal(read(join(r.unit, 'ppe', 'memory.low')), '0');
	assert.equal(read(join(r.unit, 'ppe', 'memory.high')), String(12 * GiB));
	assert.equal(read(join(r.unit, 'ppe', 'memory.swap.max')), String(GiB));
	assert.equal(st.ok, true, out + err);
	assert.equal(code, 0);
	assert.equal(st.memoryDelegated, true);
	assert.equal(st.unitProcs, 0);
	assert.equal(st.mainProcs, 1);
	assert.deepEqual(st.ppe, ['12']);
	assert.deepEqual(st.problems, []);
	assert.equal(st.knobs['ppe/memory.high'], String(12 * GiB));
	assert.equal(st.knobs['main/memory.low'], 'max');
	assert.equal(st.knobs['main/memory.swap.max'], '0');
	assert.equal(st.knobs['main/memory.high'], 'max');
	assert.equal(st.knobs['main/memory.min'], MAIN_MIN);
	assert.equal(read(join(r.unit, 'tunnel', 'memory.min')), String(256 * MiB));
	assert.equal(read(join(r.unit, 'tunnel', 'memory.low')), 'max');
	assert.equal(read(join(r.unit, 'tunnel', 'memory.high')), 'max');
	assert.equal(read(join(r.unit, 'tunnel', 'memory.swap.max')), '0');
	assert.deepEqual(st.tunnel, []);
	assert.equal(st.unitMemoryHigh, 'max');
	assert.equal(st.unitHighEvents, '0');
});

test('a memory.high on the unit fails every pass, with its own throttle count, and is not rewritten', () => {
	const r = rig({
		procs: { 10: null, 12: 'cardtable-ppe' },
		layout: { '': [], main: [10], ppe: [12] },
		subtree: 'memory',
		unitHigh: '27917287424',
		unitHighEvents: 77540386,
	});
	const { st, code } = run(r);
	assert.notEqual(code, 0);
	assert.equal(st.ok, false);
	assert.match(st.problems.join('; '), /memory\.high=27917287424 throttles all of prod/);
	assert.equal(st.unitMemoryHigh, '27917287424');
	assert.equal(st.unitHighEvents, '77540386');
	assert.equal(read(join(r.unit, 'memory.high')), '27917287424', "systemd's knob, not ours");
	// The split itself still converged: the cap is the only problem.
	assert.equal(st.problems.length, 1, st.problems.join('; '));
	assert.equal(read(join(r.unit, 'main', 'memory.high')), 'max');
});

test('an unreadable unit memory.high is a problem, never read as no cap', () => {
	const r = rig({
		procs: { 10: null },
		layout: { '': [], main: [10], ppe: [] },
		subtree: 'memory',
		unitHigh: null,
	});
	const { st } = run(r);
	assert.equal(st.ok, false);
	assert.equal(st.unitMemoryHigh, 'unreadable');
	assert.match(st.problems.join('; '), /could not read .*memory\.high/);
});

test('a second pass over a settled split writes nothing', () => {
	const r = rig({
		procs: { 10: null, 12: 'cardtable-ppe' },
		layout: { '': [], main: [10], ppe: [12] },
	});
	run(r);
	const again = run(r);
	assert.equal(again.out.trim(), '', `second pass wrote: ${again.out}`);
	assert.equal(again.st.ok, true);
});

test('the unit cgroup missing is a failure, not an empty healthy split', () => {
	const r = rig({ procs: {}, layout: {} });
	const { st, code } = run(r);
	assert.notEqual(code, 0);
	assert.equal(st.ok, false);
	assert.match(st.problems.join(' '), /not running/);
});

test('a PPE pid that cannot be moved is named in the status and fails the pass', () => {
	const r = rig({
		procs: { 10: null, 20: 'cardtable-ppe' },
		layout: { '': [], main: [10, 20], ppe: [] },
		subtree: 'memory',
	});
	chmodSync(join(r.unit, 'ppe', 'cgroup.procs'), 0o444);
	const { st, code } = run(r);
	assert.equal(st.ok, false);
	assert.ok(
		st.problems.some((p) => /\b20\b/.test(p)),
		st.problems.join('; ')
	);
	assert.notEqual(code, 0);
});

test('--dry-run writes nothing and says what it would do', () => {
	const r = rig({ procs: { 10: null, 12: 'cardtable-ppe' }, layout: { '': [10, 12] } });
	const { out } = run(r, '--dry-run');
	assert.equal(existsSync(join(r.unit, 'main')), false);
	assert.equal(existsSync(r.statusFile), false);
	assert.match(out, /would move 12 .*ppe/);
	assert.match(out, /would move 10 .*main/);
});

test('cgroupProcCount sums the subtree (a delegated unit holds none of its own); unreadable is null', async () => {
	const { cgroupProcCount } = await import('./proc-tree.mjs');
	const r = rig({ procs: {}, layout: { '': [], main: [10, 11], ppe: [12] } });
	assert.equal(cgroupProcCount(r.unit), 3);
	assert.equal(cgroupProcCount(join(r.root, 'absent')), null);
});

test('the tunnel (PM2 wrapper and the cloudflared it spawned) goes to tunnel/, from main/ or the unit', () => {
	const r = rig({
		procs: { 10: null, 11: 'cardtable', 30: 'tunnel', 31: 'tunnel', 32: 'tunnel' },
		layout: { '': [32], main: [10, 11, 30, 31], ppe: [], tunnel: [] },
		subtree: 'memory',
	});
	const { out, st } = run(r);
	assert.deepEqual(lines(join(r.unit, 'tunnel', 'cgroup.procs')).sort(), ['30', '31', '32']);
	assert.match(out, /moved 30 \(tunnel\) -> tunnel/);
	assert.deepEqual(lines(join(r.unit, 'ppe', 'cgroup.procs')), []);
	// The fake kernel leaves them listed in main/ too: that is what a move
	// that did not take looks like, and it is named.
	assert.ok(
		st.problems.some((p) => /tunnel pid 30 \(tunnel\) still in main\//.test(p)),
		st.problems.join('; ')
	);
});

test("main/'s floor follows the unit's, less the tunnel's share", () => {
	const r = rig({
		procs: { 10: null, 30: 'tunnel' },
		layout: { '': [], main: [10], ppe: [], tunnel: [30] },
		subtree: 'memory',
		unitMin: String(4 * GiB),
	});
	const first = run(r);
	assert.equal(read(join(r.unit, 'main', 'memory.min')), String(4 * GiB - 256 * MiB));
	assert.equal(first.st.ok, true, first.st.problems.join('; '));
	assert.deepEqual(first.st.tunnel, ['30']);
	writeFileSync(join(r.unit, 'memory.min'), `${8 * GiB}\n`);
	const again = run(r);
	assert.match(again.out, /set main\/memory\.min \d+ -> 8321499136/);
	assert.equal(read(join(r.unit, 'main', 'memory.min')), String(8 * GiB - 256 * MiB));
	writeFileSync(join(r.unit, 'memory.min'), `${128 * MiB}\n`);
	run(r);
	assert.equal(
		read(join(r.unit, 'main', 'memory.min')),
		'0',
		"a floor below the tunnel's leaves main/ none, never negative"
	);
});

test("an unreadable unit floor is a problem and leaves main/'s alone, never max", () => {
	const r = rig({
		procs: { 10: null, 30: 'tunnel' },
		layout: { '': [], main: [10], ppe: [], tunnel: [30] },
		subtree: 'memory',
		unitMin: null,
	});
	writeFileSync(join(r.unit, 'main', 'memory.min'), '1234\n');
	const { st, code } = run(r);
	assert.notEqual(code, 0);
	assert.equal(st.ok, false);
	assert.match(st.problems.join('; '), /could not read .*memory\.min.*left at 1234/);
	assert.equal(read(join(r.unit, 'main', 'memory.min')), '1234');
});

test('no tunnel process is a problem once the grace has run out, and not before', () => {
	const r = rig({
		procs: { 10: null },
		layout: { '': [], main: [10], ppe: [], tunnel: [] },
		subtree: 'memory',
	});
	const within = run(r);
	assert.equal(within.st.ok, true, within.st.problems.join('; '));
	r.tunnelGrace = '0';
	const past = run(r);
	assert.equal(past.st.ok, false);
	assert.match(past.st.problems.join('; '), /no process of PM2 app\(s\) 'tunnel'/);
	// It comes back: the clock resets.
	writeFileSync(join(r.unit, 'tunnel', 'cgroup.procs'), '30\n');
	mkdirSync(join(r.proc, '30'));
	writeFileSync(join(r.proc, '30', 'environ'), 'name=tunnel\0');
	const back = run(r);
	assert.equal(back.st.ok, true, back.st.problems.join('; '));
	assert.deepEqual(back.st.tunnel, ['30']);
});
