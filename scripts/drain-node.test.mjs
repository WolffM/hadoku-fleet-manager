/**
 * `fleet drain --kind reboot`: the reboot cycle's own drain kind.
 *
 * Runs the real script against a fixture manifest and an empty state dir.
 * Setting a drain sshes to the node afterwards to count running jobs, so `ssh`
 * is a stand-in on PATH that fails — the script's "could not reach" path, and
 * never a real claw.
 */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { tempDir, cleanupTempDirs } from './lib/test-tmpdir.mjs';
import { oursOn, rebootNotice, rebootNoticeArgs } from './lib/reboot-cycle.mjs';

afterEach(cleanupTempDirs);

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'drain-node.mjs');

function run(...args) {
	return runIn(null, ...args);
}

/** `seed`: a drain doc written before the script runs. Returns the dir for a second run. */
function runIn(seed, ...args) {
	const dir = seed?.dir ?? tempDir('drain-node-');
	const bin = join(dir, 'bin');
	if (seed?.doc) writeFileSync(join(dir, 'fleet-drain.json'), JSON.stringify(seed.doc));
	if (!seed?.dir) mkdirSync(bin);
	writeFileSync(join(bin, 'ssh'), '#!/bin/sh\nexit 255\n');
	chmodSync(join(bin, 'ssh'), 0o755);
	writeFileSync(
		join(dir, 'fleet-runner-manifest.json'),
		JSON.stringify({
			machines: {
				'claw-5': { role: 'claw', maxConcurrent: 2 },
				'claw-6': { role: 'claw', maxConcurrent: 2 },
				hokon: { role: 'backstop', maxConcurrent: 4 },
			},
		})
	);
	const r = spawnSync(process.execPath, [SCRIPT, ...args], {
		encoding: 'utf8',
		env: {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			FLEET_MANIFEST_DIR: dir,
			HADOKU_STATE_DIR: dir,
		},
	});
	const file = join(dir, 'fleet-drain.json');
	return {
		dir,
		status: r.status,
		out: r.stdout + r.stderr,
		doc: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null,
	};
}

test('a reboot drain is accepted, and recorded as kind `reboot` with its end', () => {
	const r = run('claw-6', '--kind', 'reboot', '--for', '2h', '--reason', 'automated reboot: x');
	assert.equal(r.status, 0, r.out);
	const rec = r.doc?.nodes?.['claw-6'];
	assert.equal(rec?.kind, 'reboot');
	assert.equal(rec?.reason, 'automated reboot: x');
	assert.ok(Date.parse(rec?.until) > Date.now(), `until must be in the future: ${rec?.until}`);
});

test('the backstop is drained like a claw', () => {
	const r = run('hokon', '--reason', 'bootcamp: idle measurement');
	assert.equal(r.status, 0, r.out);
	assert.equal(r.doc?.nodes?.hokon?.reason, 'bootcamp: idle measurement');
});

test('a reboot drain with no end is refused — a reboot that never returns must lapse', () => {
	const r = run('claw-6', '--kind', 'reboot', '--reason', 'automated reboot: x');
	assert.equal(r.status, 1, r.out);
	assert.match(r.out, /a reboot needs an end/);
	assert.equal(r.doc?.nodes?.['claw-6'], undefined);
});

test("the reboot cycle's notice, written by the real script, is one the cycle recognises as its own", () => {
	const r = run(...rebootNoticeArgs('claw-6', 'automated reboot: x', 15));
	assert.equal(r.status, 0, r.out);
	const notice = rebootNotice(r.doc, 'claw-6');
	assert.ok(notice, JSON.stringify(r.doc));
	assert.ok(Date.parse(notice.from) - Date.now() > 14 * 60_000, `starts ${notice.from}`);
	assert.equal(oursOn(r.doc, 'claw-6'), true);
});

// ── strict argv, run DIRECTLY (bypassing the door) — wave 5b left this open ─
//
// `drain-node.mjs` acts on real nodes and real drain state, so an unknown
// flag reaching it by some path OTHER than the door (a cron, a hand-rolled
// spawn, a future caller) must still be refused before anything runs — the
// same contract `scripts/lib/cli-help.test.mjs` already proves THROUGH the
// door. Every external tool the script could touch is a stand-in on PATH
// that fails and records the attempt, so a regression here fails LOUD rather
// than quietly ssh-ing to a stand-in that happens to look like success.

const STRICT_ARGV_STUBS = [
	'ssh',
	'scp',
	'rsync',
	'gh',
	'sudo',
	'apt',
	'apt-get',
	'systemctl',
	'npm',
	'pnpm',
	'curl',
];

function strictArgvSandbox() {
	const dir = tempDir('drain-node-strict-argv-');
	const bin = join(dir, 'bin');
	mkdirSync(bin);
	mkdirSync(join(dir, 'home'));
	mkdirSync(join(dir, 'state'));
	const log = join(dir, 'touched.log');
	for (const s of STRICT_ARGV_STUBS) {
		writeFileSync(join(bin, s), `#!/bin/sh\necho "${s} $*" >> "${log}"\nexit 97\n`);
		chmodSync(join(bin, s), 0o755);
	}
	return { dir, bin, log };
}

test('fleet-manager#F8: drain-node.mjs run DIRECTLY with an unknown flag exits 2 and touches nothing', () => {
	const sb = strictArgvSandbox();
	const r = spawnSync(process.execPath, [SCRIPT, 'claw-6', '--not-a-real-flag'], {
		encoding: 'utf8',
		timeout: 15_000,
		env: {
			PATH: `${sb.bin}:${process.env.PATH}`,
			HOME: join(sb.dir, 'home'),
			HADOKU_STATE_DIR: join(sb.dir, 'state'),
			FLEET_MANIFEST_DIR: join(sb.dir, 'no-manifests'),
			HADOKU_SITE_ROOT: join(sb.dir, 'no-site'),
			REPOS_DIR: join(sb.dir, 'no-repos'),
			MGMT_API_URL: 'http://127.0.0.1:9',
			FLEET_NO_BANNER: '1',
		},
	});
	const touched = existsSync(sb.log) ? readFileSync(sb.log, 'utf8').trim() : '';
	assert.equal(r.status, 2, r.stdout + r.stderr);
	assert.match(r.stdout + r.stderr, /unknown flag\(s\) --not-a-real-flag/);
	assert.equal(touched, '', `drain-node.mjs called external tools:\n${touched}`);
});

test('on a whole-box host the notice goes over the hosting record, and --undo cancels only the notice', () => {
	const hosting = {
		kind: 'hosting',
		reason: 'cardtable forge',
		since: new Date().toISOString(),
		hosting: { tenant: 'cardtable', memoryMb: 4096, cores: 2, port: 25565 },
	};
	const first = runIn(
		{ doc: { nodes: { 'claw-6': hosting }, planned: [] } },
		...rebootNoticeArgs('claw-6', 'automated reboot: x', 15)
	);
	assert.equal(first.status, 0, first.out);
	assert.ok(rebootNotice(first.doc, 'claw-6'), JSON.stringify(first.doc));
	assert.equal(first.doc.nodes['claw-6'].kind, 'hosting');
	const undo = runIn({ dir: first.dir }, 'claw-6', '--undo');
	assert.equal(undo.status, 0, undo.out);
	assert.equal(rebootNotice(undo.doc, 'claw-6'), undefined);
	assert.equal(undo.doc.nodes['claw-6'].kind, 'hosting', "the tenant's record survives");
});

// 2026-11-29: a qualify window on claw-9 lifted its hold with a bare --undo,
// which also cancels the node's PLANNED drains; the tournament lease planned
// inside that window would have gone with it. An automated hold lifts with
// --keep-planned (drain-wait.mjs `undrain`).
const LEASE = {
	node: 'claw-6',
	from: new Date(Date.now() + 3 * 3600_000).toISOString(),
	until: new Date(Date.now() + 24 * 3600_000).toISOString(),
	since: new Date().toISOString(),
	kind: 'lease',
	reason: 'tournament hold',
	by: 'fixture',
};
const TRAINING = {
	since: new Date().toISOString(),
	kind: 'training',
	reason: 'fleet qualify: busy-counters (returns when the window ends)',
	by: 'fixture',
};

test('--undo --keep-planned lifts the drain in force and keeps every planned drain', () => {
	const r = runIn(
		{ doc: { nodes: { 'claw-6': TRAINING }, planned: [LEASE] } },
		'claw-6',
		'--undo',
		'--keep-planned'
	);
	assert.equal(r.status, 0, r.out);
	assert.equal(r.doc.nodes['claw-6'], undefined, 'the training hold is lifted');
	assert.deepEqual(r.doc.planned, [LEASE], 'the planned lease is untouched');
	assert.match(r.out, /1 planned drain\(s\) kept/);
});

test('a bare --undo still cancels the planned drains (the human form is unchanged)', () => {
	const r = runIn({ doc: { nodes: { 'claw-6': TRAINING }, planned: [LEASE] } }, 'claw-6', '--undo');
	assert.equal(r.status, 0, r.out);
	assert.equal(r.doc.nodes['claw-6'], undefined);
	assert.deepEqual(r.doc.planned, []);
});

test('--undo --keep-planned on a node with only a planned drain changes nothing', () => {
	const r = runIn({ doc: { nodes: {}, planned: [LEASE] } }, 'claw-6', '--undo', '--keep-planned');
	assert.equal(r.status, 0, r.out);
	assert.deepEqual(r.doc.planned, [LEASE]);
	assert.match(r.out, /no drain in force; its planned drains stay/);
});

test('--undo --keep-planned refuses to lift a whole-box hosting record', () => {
	const hosting = {
		kind: 'hosting',
		reason: 'cardtable forge',
		since: new Date().toISOString(),
		hosting: { tenant: 'cardtable', memoryMb: 4096, cores: 2, port: 25565 },
	};
	const r = runIn(
		{ doc: { nodes: { 'claw-6': hosting }, planned: [] } },
		'claw-6',
		'--undo',
		'--keep-planned'
	);
	assert.equal(r.status, 1, r.out);
	assert.equal(r.doc.nodes['claw-6'].kind, 'hosting');
});

/** cardtable's primaries on claw-5 and claw-6, as `fleet hosting --shared` writes them. */
function seedHosting(dir) {
	const slice = {
		tenant: 'cardtable',
		memoryMb: 8192,
		cores: 4,
		port: 7621,
		since: new Date(Date.now() - 30 * 86_400_000).toISOString(),
		by: 'hadoku',
		reason: 'declared',
	};
	writeFileSync(
		join(dir, 'fleet-hosting.json'),
		JSON.stringify({ nodes: { 'claw-5': [slice], 'claw-6': [slice] } })
	);
}

test('fleet-manager#265: a second of one tenant’s nodes is refused while the first is leased; --force overrides', () => {
	const dir = tempDir('drain-node-');
	mkdirSync(join(dir, 'bin'));
	seedHosting(dir);
	const now = Date.now();
	const doc = {
		nodes: {
			'claw-5': {
				since: new Date(now).toISOString(),
				kind: 'lease',
				until: new Date(now + 20 * 60_000).toISOString(),
				reason: 'cardtable agent install',
				by: 'hadoku',
			},
		},
		planned: [],
	};
	const r = runIn({ dir, doc }, 'claw-6', '--kind', 'lease', '--for', '20m', '--reason', 'install');
	assert.equal(r.status, 1, r.out);
	assert.match(r.out, /drain: tenant-capacity: claw-6 serves cardtable, and claw-5 \(lease until/);
	assert.match(r.out, /fleet drain <node> <node>/);
	assert.deepEqual(Object.keys(r.doc.nodes), ['claw-5'], 'nothing was written');
	const forced = runIn(
		{ dir },
		'claw-6',
		'--kind',
		'lease',
		'--for',
		'20m',
		'--reason',
		'x',
		'--force'
	);
	assert.equal(forced.status, 0, forced.out);
	assert.deepEqual(Object.keys(forced.doc.nodes).sort(), ['claw-5', 'claw-6']);
});

test('a roll refuses a shared window, and touches nothing', () => {
	const r = run(
		'claw-5',
		'claw-6',
		'--reason',
		'x',
		'--until',
		new Date(Date.now() + 3_600_000).toISOString()
	);
	assert.equal(r.status, 1, r.out);
	assert.match(r.out, /cannot roll claw-5, claw-6: --until gives every node the same window/);
	assert.equal(r.doc, null);
	const open = run('claw-5', 'claw-6', '--reason', 'x');
	assert.equal(open.status, 1, open.out);
	assert.match(open.out, /each step must end on its own/);
});

test('a roll with --each drains each node, runs the command on it, lifts it, then the next', () => {
	const dir = tempDir('drain-node-');
	mkdirSync(join(dir, 'bin'));
	const log = join(dir, 'each.log');
	// Each step sees only its own node held: the command records what the drain file says.
	const cmd = `printf '%s:%s\\n' "$FLEET_NODE" "$(node -e 'const d=require(process.argv[1]);console.log(Object.keys(d.nodes).join(","))' ${join(dir, 'fleet-drain.json')})" >> ${log}`;
	const r = runIn({ dir }, 'claw-5', 'claw-6', '--reason', 'agent install', '--each', cmd);
	assert.equal(r.status, 0, r.out);
	assert.equal(readFileSync(log, 'utf8'), 'claw-5:claw-5\nclaw-6:claw-6\n');
	assert.deepEqual(r.doc.nodes, {}, 'both lifted');
	assert.match(r.out, /rolled claw-5, claw-6, one at a time/);
});

test('a roll stops at the node whose --each fails, leaves it drained, and never drains the rest', () => {
	const r = run(
		'claw-5',
		'claw-6',
		'--reason',
		'agent install',
		'--each',
		'test "$FLEET_NODE" != claw-5'
	);
	assert.equal(r.status, 1, r.out);
	assert.match(r.out, /the roll stopped at claw-5: --each failed on it, so it stays drained/);
	assert.match(r.out, /not drained: claw-6/);
	assert.deepEqual(Object.keys(r.doc.nodes), ['claw-5']);
});
