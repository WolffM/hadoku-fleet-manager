/**
 * src/compaction-trace.ts — the host-pressure warning's own compaction trace
 * (hadoku_site#704/#807). The runner is injected, so no test reaches sudo; the
 * helper itself is executed against a fake tracefs in
 * scripts/compaction-trace.test.mjs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	__resetCompactionTraceForTesting,
	isNoGrant,
	parseTraceSummary,
	traceCompaction,
	traceLedgerLine,
	wantsCompactionTrace,
	COMPACTION_TRACE_GAP_MS,
	COMPACTION_TRACE_LEDGER_SOURCE,
	type TraceRun,
	type TraceRunner,
} from '../compaction-trace.js';
import { __setHostForTesting } from '../host.js';
import { testHost } from './install-test-host.js';

// The helper's stdout, as scripts/compaction-trace.test.mjs pins it.
const OUT = `# compaction-trace v1: per task, compactions started in its context
# file /var/log/compaction-trace/20261209T020000Z.tsv
# window 2026-12-09T01:58:30Z 90s
# events begin=2 direct=4 lost=2
# vmstat compact_stall +30 compact_fail +28 compact_success +2
direct\tbegin\torders\tpid\tcomm\tcgroup
2\t1\t9:2\t4242\tnode\t/system.slice/pm2-hadoku.service/main
1\t0\t3:1\t77\tWeb Content\tgone
1\t0\t9:1\t9001\tclaude\t/user.slice/user-1000.slice/session-3.scope
0\t1\t-\t58\tkcompactd0\t/
`;

function harness() {
	const logs: string[] = [];
	const quiet: { content: string; source: string }[] = [];
	__setHostForTesting({
		...testHost,
		logger: {
			info: (m: string) => logs.push(`info ${m}`),
			warn: (m: string) => logs.push(`warn ${m}`),
			error: (m: string) => logs.push(`error ${m}`),
		},
		alerts: {
			...testHost.alerts,
			recordQuietly: (content, source) => quiet.push({ content, source }),
		},
	});
	__resetCompactionTraceForTesting();
	return { logs, quiet };
}

function runner(result: TraceRun | (() => Promise<TraceRun>), installed = true) {
	const calls = { installed: 0, run: 0 };
	const r: TraceRunner = {
		installed: async () => {
			calls.installed += 1;
			return installed;
		},
		run: async () => {
			calls.run += 1;
			return typeof result === 'function' ? result() : result;
		},
	};
	return { r, calls };
}

const memEnter = { event: 'enter' as const, findings: [{ line: 'hostMemSome' as const, pct: 27 }] };

test('only an enter with a memory line starts a capture', () => {
	assert.equal(wantsCompactionTrace(memEnter), true);
	assert.equal(
		wantsCompactionTrace({ event: 'enter', findings: [{ line: 'prodMemSome', pct: 12 }] }),
		true
	);
	assert.equal(
		wantsCompactionTrace({ event: 'enter', findings: [{ line: 'hostIoFull', pct: 55 }] }),
		false
	);
	assert.equal(
		wantsCompactionTrace({
			event: 'enter',
			findings: [{ line: 'throttle', cgroup: '/system.slice', high: 'max', rise: 3 }],
		}),
		false
	);
	assert.equal(wantsCompactionTrace({ ...memEnter, event: null }), false, 'mid-episode: no');
	assert.equal(wantsCompactionTrace({ ...memEnter, event: 'clear' }), false);
});

test('parseTraceSummary reads the file, the counts and the tasks in order', () => {
	const s = parseTraceSummary(OUT);
	assert.equal(s.file, '/var/log/compaction-trace/20261209T020000Z.tsv');
	assert.equal(s.events, 'begin=2 direct=4 lost=2');
	assert.equal(s.vmstat, 'compact_stall +30 compact_fail +28 compact_success +2');
	assert.deepEqual(
		s.tasks.map((t) => [t.comm, t.pid, t.direct, t.orders, t.cgroup]),
		[
			['node', 4242, 2, '9:2', '/system.slice/pm2-hadoku.service/main'],
			['Web Content', 77, 1, '3:1', 'gone'],
			['claude', 9001, 1, '9:1', '/user.slice/user-1000.slice/session-3.scope'],
			['kcompactd0', 58, 0, '-', '/'],
		]
	);
	// The ledger keeps a row's first 200 characters: the file and top tasks fit.
	const line = traceLedgerLine(s);
	assert.ok(line.length <= 200, `${line.length}: ${line}`);
	assert.equal(
		line,
		'compaction trace /var/log/compaction-trace/20261209T020000Z.tsv begin=2 direct=4 lost=2 | node-4242 d2 o9:2, Web Content-77 d1 o3:1, claude-9001 d1 o9:1'
	);
});

test('a capture lands in the log and as a quiet ledger row under its own source', async () => {
	const h = harness();
	try {
		const { r, calls } = runner({ code: 0, stdout: OUT, stderr: '' });
		assert.equal(await traceCompaction(1_000_000, r), 'captured');
		assert.equal(calls.run, 1);
		assert.equal(h.quiet.length, 1);
		assert.equal(h.quiet[0].source, COMPACTION_TRACE_LEDGER_SOURCE);
		assert.notEqual(
			COMPACTION_TRACE_LEDGER_SOURCE,
			'host-pressure',
			'the warning keeps its own count'
		);
		assert.match(
			h.quiet[0].content,
			/^compaction trace \/var\/log\/compaction-trace\/20261209T020000Z\.tsv /
		);
		assert.match(
			h.logs.join('\n'),
			/node-4242 \(\/system\.slice\/pm2-hadoku\.service\/main\) direct 2 orders 9:2/
		);
	} finally {
		__setHostForTesting(testHost);
	}
});

test('bounded: one in flight, then at most one start per gap', async () => {
	const h = harness();
	try {
		let release: (v: TraceRun) => void = () => undefined;
		const done: TraceRun = { code: 0, stdout: OUT, stderr: '' };
		// The first run is held open until released; later ones finish at once.
		let held = false;
		const { r, calls } = runner(() => {
			if (held) return Promise.resolve(done);
			held = true;
			return new Promise<TraceRun>((res) => (release = res));
		});
		const first = traceCompaction(0, r);
		assert.equal(await traceCompaction(1, r), 'busy');
		// Let the first reach run() before releasing it.
		await new Promise((res) => setImmediate(res));
		release(done);
		assert.equal(await first, 'captured');
		assert.equal(await traceCompaction(COMPACTION_TRACE_GAP_MS - 1, r), 'rate-limited');
		assert.equal(calls.run, 1);
		assert.equal(await traceCompaction(COMPACTION_TRACE_GAP_MS, r), 'captured');
		assert.equal(calls.run, 2);
		assert.equal(h.quiet.length, 2);
	} finally {
		__setHostForTesting(testHost);
	}
});

test('not installed: says so once, never calls sudo, and picks up an install later', async () => {
	const h = harness();
	try {
		const absent = runner({ code: 0, stdout: OUT, stderr: '' }, false);
		for (let i = 0; i < 3; i++) assert.equal(await traceCompaction(i, absent.r), 'not-installed');
		assert.equal(absent.calls.run, 0);
		const said = h.logs.filter((l) => l.includes('not installed'));
		assert.equal(said.length, 1);
		assert.match(said[0], /sudo bash scripts\/compaction-trace\.sh install/);
		// The not-installed path does not use up the gap.
		const present = runner({ code: 0, stdout: OUT, stderr: '' });
		assert.equal(await traceCompaction(3, present.r), 'captured');
	} finally {
		__setHostForTesting(testHost);
	}
});

test('installed without a grant: says so once and stops calling sudo', async () => {
	const h = harness();
	try {
		const refused: TraceRun = { code: 1, stdout: '', stderr: 'sudo: a password is required\n' };
		assert.equal(isNoGrant(refused), true);
		const { r, calls } = runner(refused);
		assert.equal(await traceCompaction(0, r), 'no-grant');
		assert.equal(await traceCompaction(10 * COMPACTION_TRACE_GAP_MS, r), 'no-grant');
		assert.equal(calls.run, 1);
		assert.equal(h.logs.filter((l) => l.includes('sudo -n refuses')).length, 1);
		assert.equal(h.quiet.length, 0);
	} finally {
		__setHostForTesting(testHost);
	}
});

test('the helper declining (busy or rate-limited, exit 75) and a failure are logged, never recorded', async () => {
	const h = harness();
	try {
		const declined = runner({
			code: 75,
			stdout: '',
			stderr:
				'compaction-trace: rate-limited: the last capture started 12 s ago (at most one per 3600 s)\n',
		});
		assert.equal(await traceCompaction(0, declined.r), 'declined');
		assert.match(
			h.logs.at(-1) ?? '',
			/^info \[compaction-trace\] helper declined: compaction-trace: rate-limited/
		);
		const failed = runner({ code: 1, stdout: '', stderr: 'compaction-trace: no tracepoint x\n' });
		assert.equal(
			isNoGrant({ code: 1, stdout: '', stderr: 'compaction-trace: no tracepoint x\n' }),
			false
		);
		assert.equal(await traceCompaction(COMPACTION_TRACE_GAP_MS, failed.r), 'failed');
		assert.match(
			h.logs.at(-1) ?? '',
			/^warn \[compaction-trace\] capture failed \(exit 1\): compaction-trace: no tracepoint x/
		);
		const killed = runner({ code: null, stdout: '', stderr: 'Command failed: sudo (timed out)\n' });
		assert.equal(await traceCompaction(2 * COMPACTION_TRACE_GAP_MS, killed.r), 'failed');
		assert.match(h.logs.at(-1) ?? '', /\(exit killed\)/);
		const threw = runner(() => Promise.reject(new Error('spawn sudo ENOENT')));
		assert.equal(await traceCompaction(3 * COMPACTION_TRACE_GAP_MS, threw.r), 'failed');
		assert.equal(h.quiet.length, 0);
	} finally {
		__setHostForTesting(testHost);
	}
});
