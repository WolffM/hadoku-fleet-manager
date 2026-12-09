/**
 * `compaction-trace.sh`, EXECUTED against a fake tracefs (hadoku_site#807).
 *
 * WHAT RUNS. The real script under `/bin/bash`, as this (non-root) user, with
 * COMPACTION_TRACE_FAKE_ROOT standing in for `/`: a fake tracefs, /proc/vmstat
 * and /proc/<pid>/{comm,cgroup}. The one stub is `sleep`, first on PATH: it
 * plays the kernel during the capture window (writes the trace the fixture
 * holds, bumps vmstat), records what the enables read while the window was
 * open, and in the TERM case signals the script mid-window, the way mgmt-api's
 * timeout would.
 *
 * WHAT IT GUARDS. The helper runs as root on the production host, started by
 * the host-pressure warning. The properties that matter there: the two
 * tracepoints are back as found on EVERY exit (normal, TERM, a SIGKILL
 * recovered by the next run), one capture at a time, at most one start per
 * gap, and the grant line validates.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'compaction-trace.sh');
const EVENTS = ['mm_compaction_begin', 'mm_compaction_try_to_compact_pages'];

function which(u) {
	for (const d of ['/usr/bin', '/bin', '/usr/sbin', '/sbin']) {
		if (existsSync(join(d, u))) return join(d, u);
	}
	throw new Error(`${u} not found on this host`);
}

// The format of /sys/kernel/tracing/trace on 6.12, with the cases the parser
// must survive: a comm with a space and a dash, an unresolved `<...>`, and a
// background kcompactd that starts compactions but allocates nothing.
const TRACE = `# tracer: nop
#
# entries-in-buffer/entries-written: 6/8   #P:12
#
#                                _-----=> irqs-off/BH-disabled
#                               / _----=> need-resched
#                              | / _---=> hardirq/softirq
#                              || / _--=> preempt-depth
#                              ||| / _-=> migrate-disable
#                              |||| /     delay
#           TASK-PID     CPU#  |||||  TIMESTAMP  FUNCTION
#              | |         |   |||||     |         |
            node-4242    [003] ..... 1234.567890: mm_compaction_try_to_compact_pages: order=9 gfp_mask=GFP_TRANSHUGE_LIGHT|__GFP_THISNODE priority=2
            node-4242    [003] ..... 1234.567900: mm_compaction_begin: zone_start=0x1000 migrate_pfn=0x1000 free_pfn=0x8000 zone_end=0x9000, mode=async
            node-4242    [004] ..... 1234.600000: mm_compaction_try_to_compact_pages: order=9 gfp_mask=GFP_TRANSHUGE_LIGHT priority=2
     Web Content-77      [001] ..... 1234.700000: mm_compaction_try_to_compact_pages: order=3 gfp_mask=GFP_KERNEL|__GFP_COMP priority=1
      kcompactd0-58      [000] ..... 1234.800000: mm_compaction_begin: zone_start=0x1000 migrate_pfn=0x1000 free_pfn=0x8000 zone_end=0x9000, mode=async
           <...>-9001    [002] ..... 1234.900000: mm_compaction_try_to_compact_pages: order=9 gfp_mask=GFP_TRANSHUGE_LIGHT priority=2
`;

const vmstat = (stall, fail, success) =>
	`nr_free_pages 1\ncompact_stall ${stall}\ncompact_fail ${fail}\ncompact_success ${success}\n`;

function rig({ tracingOn = '1', enables = ['0', '0'], events = EVENTS } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'compaction-trace-'));
	const t = join(root, 'sys/kernel/tracing');
	mkdirSync(t, { recursive: true });
	writeFileSync(join(t, 'tracing_on'), `${tracingOn}\n`);
	writeFileSync(join(t, 'trace'), 'stale buffer\n');
	events.forEach((e, i) => {
		mkdirSync(join(t, 'events/compaction', e), { recursive: true });
		writeFileSync(join(t, 'events/compaction', e, 'enable'), `${enables[i]}\n`);
	});
	const proc = join(root, 'proc');
	mkdirSync(join(proc, '4242'), { recursive: true });
	writeFileSync(join(proc, '4242/cgroup'), '0::/system.slice/pm2-hadoku.service/main\n');
	mkdirSync(join(proc, '9001'), { recursive: true });
	writeFileSync(join(proc, '9001/comm'), 'claude\n');
	writeFileSync(join(proc, '9001/cgroup'), '0::/user.slice/user-1000.slice/session-3.scope\n');
	mkdirSync(join(proc, '58'), { recursive: true });
	writeFileSync(join(proc, '58/cgroup'), '0::/\n');
	writeFileSync(join(proc, 'vmstat'), vmstat(100, 90, 10));

	const fx = join(root, 'fx');
	const bin = join(root, 'bin');
	mkdirSync(fx);
	mkdirSync(bin);
	writeFileSync(join(fx, 'trace'), TRACE);
	writeFileSync(join(fx, 'vmstat-after'), vmstat(130, 118, 12));
	// The stub sleep: the kernel during the window.
	writeFileSync(
		join(bin, 'sleep'),
		`#!/bin/bash
t="$COMPACTION_TRACE_FAKE_ROOT/sys/kernel/tracing"
{
	echo "tracing_on $(cat "$t/tracing_on")"
	for e in ${EVENTS.join(' ')}; do echo "$e $(cat "$t/events/compaction/$e/enable")"; done
} >"${fx}/seen"
cat "${fx}/trace" >"$t/trace"
cp "${fx}/vmstat-after" "$COMPACTION_TRACE_FAKE_ROOT/proc/vmstat"
if [ "\${STUB_MODE:-}" = term ]; then kill -TERM "$PPID"; exec ${which('sleep')} 30; fi
`
	);
	chmodSync(join(bin, 'sleep'), 0o755);
	const read = (p) => readFileSync(join(root, p), 'utf8');
	return {
		root,
		fx,
		read,
		enables: () =>
			EVENTS.map((e) => read(`sys/kernel/tracing/events/compaction/${e}/enable`).trim()),
		outFiles: () => {
			const d = join(root, 'var/log/compaction-trace');
			return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith('.tsv')) : [];
		},
		run(args = ['capture'], env = {}) {
			return spawnSync('/bin/bash', [SCRIPT, ...args], {
				encoding: 'utf8',
				timeout: 15_000,
				env: {
					PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
					COMPACTION_TRACE_FAKE_ROOT: root,
					COMPACTION_TRACE_SECONDS: '1',
					...env,
				},
			});
		},
	};
}

test('the rig runs as a non-root user, the only way the fake root is honoured', () => {
	assert.notEqual(process.getuid(), 0, 'run these tests as a non-root user');
});

test('capture: both tracepoints on during the window, back as found after, and a per-task summary', () => {
	const r = rig();
	const res = r.run();
	assert.equal(res.status, 0, res.stderr);
	assert.equal(
		readFileSync(join(r.fx, 'seen'), 'utf8'),
		'tracing_on 1\nmm_compaction_begin 1\nmm_compaction_try_to_compact_pages 1\n'
	);
	assert.deepEqual(r.enables(), ['0', '0']);
	assert.equal(r.read('sys/kernel/tracing/trace'), '', 'the buffer is cleared after');
	assert.equal(existsSync(join(r.root, 'run/compaction-trace/active')), false);
	assert.equal(existsSync(join(r.root, 'run/compaction-trace/trace.raw')), false);

	const files = r.outFiles();
	assert.equal(files.length, 1);
	const file = join(r.root, 'var/log/compaction-trace', files[0]);
	assert.equal(statSync(file).mode & 0o777, 0o644);
	assert.equal(readFileSync(file, 'utf8'), res.stdout, 'stdout is the kept file');

	const lines = res.stdout.trimEnd().split('\n');
	assert.equal(lines[0], '# compaction-trace v1: per task, compactions started in its context');
	assert.equal(lines[1], `# file ${file}`);
	assert.match(lines[2], /^# window \d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ 1s$/);
	assert.equal(lines[3], '# events begin=2 direct=4 lost=2');
	assert.equal(lines[4], '# vmstat compact_stall +30 compact_fail +28 compact_success +2');
	assert.equal(lines[5], 'direct\tbegin\torders\tpid\tcomm\tcgroup');
	// Most direct compactions first; `<...>` resolved from /proc; a task that
	// is gone says so; kcompactd starts compactions but never allocates.
	assert.deepEqual(lines.slice(6), [
		'2\t1\t9:2\t4242\tnode\t/system.slice/pm2-hadoku.service/main',
		'1\t0\t3:1\t77\tWeb Content\tgone',
		'1\t0\t9:1\t9001\tclaude\t/user.slice/user-1000.slice/session-3.scope',
		'0\t1\t-\t58\tkcompactd0\t/',
	]);
});

test('capture puts back a state it did not set: tracing off, one event already on', () => {
	const r = rig({ tracingOn: '0', enables: ['1', '0'] });
	const res = r.run();
	assert.equal(res.status, 0, res.stderr);
	assert.equal(r.read('sys/kernel/tracing/tracing_on').trim(), '0');
	assert.deepEqual(r.enables(), ['1', '0']);
});

test('TERM mid-window: the trap restores both tracepoints, kills its sleep, keeps no file', () => {
	const r = rig();
	const started = Date.now();
	const res = r.run(['capture'], { STUB_MODE: 'term' });
	// The stub's sleep is 30 s and holds stdout: returning well inside it
	// proves the trap killed it.
	assert.ok(Date.now() - started < 10_000, `took ${Date.now() - started} ms`);
	assert.equal(res.status, 143, res.stderr);
	assert.deepEqual(r.enables(), ['0', '0']);
	assert.equal(r.read('sys/kernel/tracing/tracing_on').trim(), '1');
	assert.equal(r.read('sys/kernel/tracing/trace'), '');
	assert.equal(existsSync(join(r.root, 'run/compaction-trace/active')), false);
	assert.deepEqual(r.outFiles(), []);
});

test('a SIGKILLed capture (marker left, events on) is restored by the next one before it traces', () => {
	const r = rig({ enables: ['1', '1'] });
	mkdirSync(join(r.root, 'run/compaction-trace'), { recursive: true });
	writeFileSync(
		join(r.root, 'run/compaction-trace/active'),
		'tracing_on 1\nmm_compaction_begin 0\nmm_compaction_try_to_compact_pages 0\n'
	);
	const status = r.run(['status']);
	assert.match(status.stdout, /LEFTOVER: .*active exists/);
	const res = r.run();
	assert.equal(res.status, 0, res.stderr);
	assert.match(res.stderr, /killed before its cleanup; restoring/);
	// Restored to the killed run's record (0), not to what it left (1).
	assert.deepEqual(r.enables(), ['0', '0']);
	assert.equal(existsSync(join(r.root, 'run/compaction-trace/active')), false);
});

test('rate limit: a second start inside the gap exits 75 and touches nothing', () => {
	const r = rig();
	assert.equal(r.run().status, 0);
	writeFileSync(join(r.fx, 'seen'), 'untouched');
	const res = r.run();
	assert.equal(res.status, 75);
	assert.match(
		res.stderr,
		/rate-limited: the last capture started \d+ s ago \(at most one per 3600 s\)/
	);
	assert.equal(readFileSync(join(r.fx, 'seen'), 'utf8'), 'untouched', 'no window opened');
	assert.equal(r.outFiles().length, 1);
	// The gap counts from the START, so a failed capture counts against it too.
	assert.equal(r.run(['capture'], { COMPACTION_TRACE_MIN_GAP_S: '0' }).status, 0);
});

test('one at a time: a held lock exits 75 without opening a window', async () => {
	const r = rig();
	mkdirSync(join(r.root, 'run/compaction-trace'), { recursive: true });
	const lock = join(r.root, 'run/compaction-trace/lock');
	const holder = spawn(which('flock'), [lock, which('sleep'), '20'], { stdio: 'ignore' });
	try {
		const deadline = Date.now() + 5_000;
		// Wait until the holder has the lock: flock -n fails while it does.
		while (spawnSync(which('flock'), ['-n', lock, 'true']).status === 0) {
			assert.ok(Date.now() < deadline, 'the holder never took the lock');
		}
		const res = r.run();
		assert.equal(res.status, 75);
		assert.match(res.stderr, /busy: another capture is running/);
		assert.equal(existsSync(join(r.fx, 'seen')), false);
		assert.deepEqual(r.enables(), ['0', '0']);
	} finally {
		holder.kill('SIGKILL');
	}
});

test('a kernel without the tracepoints refuses before writing anything', () => {
	const r = rig({ events: ['mm_compaction_begin'] });
	const res = r.run();
	assert.equal(res.status, 1);
	assert.match(res.stderr, /no tracepoint .*mm_compaction_try_to_compact_pages/);
	assert.equal(existsSync(join(r.root, 'run/compaction-trace/active')), false);
	assert.deepEqual(r.outFiles(), []);
});

test('capture takes no argument, and needs root without the fake root', () => {
	const r = rig();
	const extra = r.run(['capture', '--seconds=999']);
	assert.equal(extra.status, 1);
	assert.match(extra.stderr, /'capture' takes no argument/);
	const real = spawnSync('/bin/bash', [SCRIPT, 'capture'], {
		encoding: 'utf8',
		env: { PATH: '/usr/bin:/bin', COMPACTION_TRACE_SECONDS: '1' },
	});
	assert.equal(real.status, 1);
	assert.match(real.stderr, /'capture' needs root/);
});

test('the grant install writes is one fixed command line, and visudo accepts it', () => {
	const r = rig();
	const res = r.run(['sudoers-line', 'hadoku']);
	assert.equal(res.status, 0, res.stderr);
	assert.equal(
		res.stdout,
		'hadoku ALL=(root) NOPASSWD: /usr/local/sbin/compaction-trace capture\n'
	);
	const f = join(r.root, 'sudoers');
	writeFileSync(f, res.stdout);
	const v = spawnSync(which('visudo'), ['-cqf', f], { encoding: 'utf8' });
	assert.equal(v.status, 0, v.stderr || v.stdout);
	// The script's install validates with the same visudo before it installs.
	assert.match(readFileSync(SCRIPT, 'utf8'), /visudo -cqf "\$tmp" \|\| \{ rm -f "\$tmp"; die/);
});
