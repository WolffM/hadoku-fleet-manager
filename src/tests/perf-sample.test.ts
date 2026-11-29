/**
 * The performance probe's parsers, the store, and the tick. The probe text is
 * shaped on a real Wi-Fi claw's output (addresses replaced with 192.0.2.x).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { execFileSync, spawnSync } from 'node:child_process';

import {
	ADMIN_SESSIONS_FN,
	CI_WORKERS_FN,
	parsePerfProbe,
	PERF_PROBE_SCRIPT,
	pingStats,
	pingTimesOf,
	PING_COUNT,
} from '../perf-probe.js';
import {
	appendPerfRows,
	prunePerfDir,
	readPerfRows,
	PERF_SCHEMA,
	type PerfSampleRow,
} from '../perf-sample-store.js';
import { perfSampleTick, sampleNode } from '../perf-sample.js';

const WIFI_PROBE = `iface=wlp5s0
gw=192.0.2.1
bootId=9e2575b8-7385-40a6-9ea7-9c8d4f048fed
uptime=115382.02
kind=wifi
speed=
carrier=2
rx_bytes=4874254396
tx_bytes=1403629159
rx_errors=0
tx_errors=0
rx_dropped=55584
tx_dropped=0
signalProc=-55
psi.cpu.some=9.10
psi.cpu.full=0.00
psi.io.some=2.53
psi.io.full=1.85
psi.memory.some=0.00
psi.memory.full=0.00
psi300.cpu.some=38.42
psi300.cpu.full=0.00
psi300.io.some=0.40
psi300.io.full=0.12
psi300.memory.some=0.00
psi300.memory.full=0.00
workers=3
load=4.31 2.17 1.36
cores=8
memTotalKb=12170508
memAvailKb=10385276
swapUsedKb=1816
disk=sda
diskstats=500663,16768767,2546453,2862240,120062554,26934361,4851756
rootUsed=9
tempMilli=94000
tempSensor=coretemp
gwping=3.75,6.13,1.25,3.19,
end=1
`;

void test('a whole Wi-Fi probe parses into every field, signal from /proc/net/wireless', () => {
	const r = parsePerfProbe(WIFI_PROBE);
	assert.ok(r.ok);
	const f = r.fields;
	assert.deepEqual(f.link?.wifi, { signalDbm: -55, txBitrateMbps: null });
	assert.equal(f.link?.kind, 'wifi');
	assert.equal(f.link?.speedMbps, null, 'no negotiated speed is unknown, not zero');
	assert.equal(f.link?.rxDropped, 55584);
	assert.deepEqual(f.psi, {
		cpuSome: 9.1,
		ioSome: 2.53,
		ioFull: 1.85,
		memorySome: 0,
		memoryFull: 0,
	});
	assert.deepEqual(f.psi300, {
		cpuSome: 38.42,
		ioSome: 0.4,
		ioFull: 0.12,
		memorySome: 0,
		memoryFull: 0,
	});
	assert.equal(f.workers, 3);
	assert.deepEqual(f.load, { one: 4.31, five: 2.17, fifteen: 1.36, cores: 8 });
	assert.deepEqual(f.memory, { totalMb: 11885, availableMb: 10142, swapUsedMb: 2 });
	assert.equal(f.disk?.device, 'sda');
	assert.equal(f.disk?.writeSectors, 120062554);
	assert.equal(f.disk?.ioMs, 4851756);
	assert.equal(f.disk?.rootUsedPct, 9);
	assert.equal(f.cpuTempC, 94);
	assert.equal(f.cpuTempSensor, 'coretemp');
	assert.equal(f.gateway?.target, '192.0.2.1');
	assert.equal(f.gateway?.received, 4);
	assert.equal(f.gateway?.sent, PING_COUNT);
});

void test('a probe without its end marker is unreadable, never half a row', () => {
	const r = parsePerfProbe(WIFI_PROBE.replace('end=1\n', ''));
	assert.equal(r.ok, false);
});

void test('a key the node could not read is null, not zero', () => {
	const r = parsePerfProbe('iface=\ngw=\nkind=\nload=\ndiskstats=\ntempMilli=\nend=1\n');
	assert.ok(r.ok);
	assert.equal(r.fields.link?.kind, null);
	assert.equal(r.fields.gateway, null);
	assert.equal(r.fields.load?.one, null);
	assert.equal(r.fields.disk?.reads, null);
	assert.equal(r.fields.cpuTempC, null);
	assert.equal(r.fields.workers, null, 'no pgrep is could-not-count, not zero jobs');
	assert.equal(r.fields.psi300?.cpuSome, null);
});

void test('ping stats: percentiles, jitter, and loss as sent minus received', () => {
	const s = pingStats('192.0.2.7', [3, 5, 4, 100, 4], 20);
	assert.deepEqual(s, {
		target: '192.0.2.7',
		sent: 20,
		received: 5,
		minMs: 3,
		p50Ms: 4,
		p95Ms: 100,
		maxMs: 100,
		jitterMs: 48.75,
	});
	const none = pingStats('192.0.2.7', [], 20);
	assert.equal(none.received, 0);
	assert.equal(none.p50Ms, null);
	assert.equal(none.jitterMs, null);
});

void test("ping's own output yields the reply times in order", () => {
	const out =
		'64 bytes from 192.0.2.7: icmp_seq=1 ttl=64 time=3.06 ms\n64 bytes: icmp_seq=2 time=12.4 ms\n';
	assert.deepEqual(pingTimesOf(out), [3.06, 12.4]);
});

const row = (node: string, at: string, extra: Partial<PerfSampleRow> = {}): PerfSampleRow => ({
	v: PERF_SCHEMA,
	at,
	node,
	ok: true,
	...extra,
});

void test('the store appends per UTC day, reads oldest first, filters by node and time, counts torn lines', () => {
	const dir = mkdtempSync(join(tmpdir(), 'perf-store-'));
	try {
		const now = Date.now();
		const t = (minsAgo: number) => new Date(now - minsAgo * 60_000).toISOString();
		appendPerfRows(dir, [row('claw-1', t(10)), row('claw-2', t(10))], now);
		appendPerfRows(dir, [row('claw-1', t(5))], now);
		const day = t(5).slice(0, 10);
		writeFileSync(
			join(dir, `perf-${day}.jsonl`),
			readFileSync(join(dir, `perf-${day}.jsonl`), 'utf8') + '{"torn'
		);
		const all = readPerfRows(dir);
		assert.equal(all.rows.length, 3);
		assert.equal(all.badLines, 1);
		assert.ok(Date.parse(all.rows[0].at) <= Date.parse(all.rows[2].at));
		assert.equal(readPerfRows(dir, { node: 'claw-1' }).rows.length, 2);
		assert.equal(readPerfRows(dir, { sinceMs: now - 7 * 60_000 }).rows.length, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

void test('a missing directory is no rows yet; a day file past retention is pruned', () => {
	assert.equal(readPerfRows('/nonexistent/perf').rows.length, 0);
	const dir = mkdtempSync(join(tmpdir(), 'perf-prune-'));
	try {
		mkdirSync(dir, { recursive: true });
		const old = new Date(Date.now() - 40 * 86_400_000).toISOString().slice(0, 10);
		writeFileSync(join(dir, `perf-${old}.jsonl`), '');
		assert.deepEqual(prunePerfDir(dir, Date.now()), [`perf-${old}.jsonl`]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

const lan = pingStats('192.0.2.9', [3, 4], 20);

void test('a node whose probe cannot run is ok:false with the reason, and still carries the controller ping', async () => {
	const r = await sampleNode(
		{ node: 'claw-fixture', lanIp: '192.0.2.9' },
		new Date().toISOString(),
		{
			ping: () => Promise.resolve(lan),
			probe: () =>
				Promise.resolve({ code: null, stdout: '', stderr: '', why: 'timed out after 30 s' }),
		}
	);
	assert.equal(r.ok, false);
	assert.match(r.why ?? '', /timed out/);
	assert.deepEqual(r.lan, lan);
	assert.equal(r.link, undefined, 'no fabricated fields on a failed row');
});

void test('a torn probe is ok:false naming the exit and the last stderr line', async () => {
	const r = await sampleNode({ node: 'claw-9', lanIp: null }, new Date().toISOString(), {
		probe: () =>
			Promise.resolve({ code: 255, stdout: 'iface=eth0\n', stderr: 'x\nConnection reset\n' }),
	});
	assert.equal(r.ok, false);
	assert.match(r.why ?? '', /no end marker.*exit 255: Connection reset/);
	assert.equal(r.lan, null);
});

void test('a whole probe becomes an ok row', async () => {
	const r = await sampleNode(
		{ node: 'claw-fixture', lanIp: '192.0.2.9' },
		new Date().toISOString(),
		{
			ping: () => Promise.resolve(lan),
			probe: () => Promise.resolve({ code: 0, stdout: WIFI_PROBE, stderr: '' }),
		}
	);
	assert.equal(r.ok, true);
	assert.equal(r.link?.kind, 'wifi');
	assert.deepEqual(r.lan, lan);
});

void test('the tick records every node, names the unmeasured ones, and an empty manifest is unavailable', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'perf-tick-'));
	try {
		const r = await perfSampleTick(Date.now(), {
			dir,
			nodes: [
				{ node: 'claw-1', lanIp: null },
				{ node: 'claw-2', lanIp: null },
			],
			sample: (n, at) =>
				Promise.resolve(
					n.node === 'claw-2'
						? { v: PERF_SCHEMA, at, node: n.node, ok: false, why: 'unreachable', lan: null }
						: { v: PERF_SCHEMA, at, node: n.node, ok: true, lan: null }
				),
		});
		assert.equal(r.verdict, 'ok');
		assert.equal(r.rows, 2);
		assert.deepEqual(r.unmeasured, ['claw-2']);
		assert.equal(readPerfRows(dir).rows.length, 2);
		const empty = await perfSampleTick(Date.now(), { dir, nodes: [] });
		assert.equal(empty.verdict, 'unavailable');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

void test('the probe script itself runs under bash on this machine and parses whole', () => {
	// The script is a template literal, where `${...}` is JavaScript, not shell:
	// one slipped in once and compiled into a script bash could not run.
	assert.ok(!PERF_PROBE_SCRIPT.includes('${'), 'no ${...} in the probe script');
	const out = execFileSync('bash', ['-s'], {
		input: PERF_PROBE_SCRIPT,
		encoding: 'utf8',
		timeout: 30_000,
	});
	const r = parsePerfProbe(out);
	assert.ok(r.ok, out.slice(-300));
	assert.equal(typeof r.fields.load?.cores, 'number');
	assert.equal(typeof r.fields.memory?.totalMb, 'number');
	assert.equal(
		typeof r.fields.psi300?.cpuSome,
		'number',
		'avg300 is the 4th field of /proc/pressure'
	);
	// A number where this machine allows `sudo -n`, unknown where it does not
	// (a CI runner's user): never a 0 it could not see (fleet-manager#69).
	const canSudo = spawnSync('sudo', ['-n', 'true']).status === 0;
	assert.equal(typeof r.fields.workers, canSudo ? 'number' : 'object');
	if (!canSudo) assert.equal(r.fields.workers, null);
});

/** Run `ciw` with a fake `sudo` (allowing or refusing) and a `pgrep` that sees jobs only through it. */
function ciwWith(sudo: 'works' | 'refused'): string {
	const root = mkdtempSync(join(tmpdir(), 'ciw-'));
	try {
		const bin = join(root, 'bin');
		mkdirSync(bin);
		writeFileSync(
			join(bin, 'sudo'),
			sudo === 'works'
				? '#!/bin/sh\n[ "$1" = -n ] && shift\nSUDO=1 exec "$@"\n'
				: '#!/bin/sh\nexit 1\n',
			{ mode: 0o755 }
		);
		writeFileSync(
			join(bin, 'pgrep'),
			[
				'#!/bin/sh',
				'[ -n "$SUDO" ] || exit 1',
				'echo "11 /x/bin/Runner.Worker spawnclient 101 102"',
				'echo "12 /x/bin/Runner.Worker spawnclient 103 104"',
				'echo "13 /x/bin/Runner.Worker --version"',
			].join('\n') + '\n',
			{ mode: 0o755 }
		);
		return execFileSync('bash', ['-c', `${CI_WORKERS_FN}\nprintf '%s' "$(ciw)"`], {
			env: { PATH: `${bin}:/usr/bin:/bin` },
		}).toString();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

// fleet-manager#69: claw-1/2/3 mount /proc hidepid=invisible, so the admin
// probe's own pgrep counted 0 jobs there with jobs live.
test('CI jobs are counted through sudo, and a refused sudo is unknown, never 0', () => {
	assert.equal(ciwWith('works'), '2');
	assert.equal(ciwWith('refused'), '');
	const parsed = parsePerfProbe('workers=\nend=1\n');
	assert.ok(parsed.ok);
	assert.equal(parsed.fields.workers, null);
	assert.match(PERF_PROBE_SCRIPT, /^echo "workers=\$\(ciw\)"$/m);
});

void test('the CI slice pressure is read when the node has one, and null (not zeros) when it has none', () => {
	// The figures hokon's ci.slice printed on 2026-11-21, after the incident's
	// throttling: pressure back at 0, the throttle count kept.
	const withSlice = WIFI_PROBE.replace(
		'end=1',
		'ciMem.some10=0.00\nciMem.some300=0.07\nciMem.full10=0.00\nciMem.full300=0.01\nciMem.high=7745636\nend=1'
	);
	const r = parsePerfProbe(withSlice);
	assert.ok(r.ok);
	assert.deepEqual(r.fields.ciMemory, {
		some10: 0,
		some300: 0.07,
		full300: 0.01,
		highEvents: 7745636,
	});
	const none = parsePerfProbe(WIFI_PROBE);
	assert.ok(none.ok);
	assert.equal(none.fields.ciMemory, null);
});

/**
 * Run `adm` over a fake cgroupfs: the admin slice with its manager, the
 * probe's own session scope and one other session holding this test's own
 * process (so `ps` can name it), shaped on claw-1's tree of 2026-11-29.
 */
function admWith(selfCgroup: string): string {
	const root = mkdtempSync(join(tmpdir(), 'adm-'));
	try {
		const sl = join(root, 'user.slice', 'user-1000.slice');
		const scope = (name: string, procs: string) => {
			mkdirSync(join(sl, name), { recursive: true });
			writeFileSync(join(sl, name, 'cgroup.procs'), procs);
		};
		scope('session-7.scope', '4242\n');
		scope('session-9.scope', `${process.pid}\n`);
		mkdirSync(join(sl, 'user@1000.service'), { recursive: true });
		writeFileSync(join(sl, 'cpu.stat'), 'usage_usec 39083057838\nuser_usec 1\nsystem_usec 2\n');
		writeFileSync(
			join(sl, 'io.stat'),
			'8:0 rbytes=600000000000 wbytes=30670692352 rios=1 wios=2 dbytes=0 dios=0\n259:0 rbytes=100 wbytes=0\n'
		);
		writeFileSync(
			join(sl, 'io.pressure'),
			'some avg10=70.00 avg60=69.00 avg300=68.00 total=22206789112\nfull avg10=69.00 avg60=68.00 avg300=67.00 total=21858889145\n'
		);
		writeFileSync(join(sl, 'user@1000.service', 'cpu.stat'), 'usage_usec 4204330938\n');
		writeFileSync(join(sl, 'user@1000.service', 'io.stat'), '8:0 rbytes=706314240 wbytes=0\n');
		const self = join(root, 'self-cgroup');
		writeFileSync(self, selfCgroup);
		return execFileSync('bash', ['-c', `${ADMIN_SESSIONS_FN}\nadm "$1" "$2"`, 'adm', root, self], {
			encoding: 'utf8',
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

void test("the admin sessions' counters are read from the probe's own slice, manager subtracted (fleet-manager#180)", () => {
	const out = admWith('0::/user.slice/user-1000.slice/session-7.scope\n');
	assert.match(out, /^admSess\.scopes=1$/m, "the probe's own scope is not counted");
	const r = parsePerfProbe(`${out}end=1\n`);
	assert.ok(r.ok);
	const a = r.fields.adminSessions;
	assert.ok(a);
	assert.equal(a.inSession, true);
	assert.equal(a.cpuUsec, 39083057838 - 4204330938);
	assert.equal(a.ioBytes, 600000000000 + 30670692352 + 100 - 706314240);
	assert.equal(a.ioSomeUsec, 22206789112);
	assert.equal(a.ioFullUsec, 21858889145);
	assert.equal(a.scopes, 1);
	assert.equal(typeof a.top?.comm, 'string', 'the other session holds this test, so ps names it');
	assert.equal(typeof a.top?.cpuSec, 'number');
	assert.ok(!ADMIN_SESSIONS_FN.includes('${'), 'no ${...} in the probe script');
	assert.match(PERF_PROBE_SCRIPT, /^adm \/sys\/fs\/cgroup \/proc\/self\/cgroup$/m);
});

void test('a probe outside any session scope says so, and an older probe is unknown, not zero', () => {
	assert.equal(admWith('0::/system.slice/pm2-hadoku.service\n'), 'admSess.outside=1\n');
	const outside = parsePerfProbe('admSess.outside=1\nend=1\n');
	assert.ok(outside.ok);
	assert.equal(outside.fields.adminSessions?.inSession, false);
	assert.equal(outside.fields.adminSessions?.cpuUsec, null);
	const older = parsePerfProbe(WIFI_PROBE);
	assert.ok(older.ok);
	assert.equal(older.fields.adminSessions, null);
	// A manager whose counter did not read: the sessions' figure is unknown, not over-counted.
	const torn = parsePerfProbe('admSess.cpu=900\nadmSess.mgr=1\nadmSess.scopes=0\nend=1\n');
	assert.ok(torn.ok);
	assert.equal(torn.fields.adminSessions?.cpuUsec, null);
	assert.equal(torn.fields.adminSessions?.top, null);
});
