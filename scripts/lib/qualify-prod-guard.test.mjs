/**
 * qualify-prod-guard: a node carrying prod work is never qualified (2026-11-29,
 * claw-9 and cardtable's tournament). The probe's shell half is EXECUTED
 * against a fixture cgroup tree; the probe outputs below are claw-9's and
 * claw-1's, captured live that morning.
 */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
	HOSTING_PROBE_SCRIPT,
	judgeHostingProbe,
	parseHostingProbe,
	prodHoldOf,
	prodWorkReason,
} from './qualify-prod-guard.mjs';
import { tempDir, cleanupTempDirs } from './test-tmpdir.mjs';

afterEach(cleanupTempDirs);

const CLAW9_0829Z = [
	'HOSTING-SLICE present',
	'UNREADABLE-DIRS 2',
	'LIVE hosting-archivebot.slice/pm2-archivebot-svc.service/cgroup.procs 3',
	'LIVE hosting-cardtable.slice/cardtable-agent.service/agent/cgroup.procs 1',
	'HOSTING-END',
].join('\n');

test('claw-9 as it was on 2026-11-29: prod, naming both tenants', () => {
	const j = judgeHostingProbe('claw-9', { ok: true, stdout: CLAW9_0829Z });
	assert.equal(j.prod, true);
	assert.match(j.why, /4 live process\(es\)/);
	assert.match(j.why, /hosting-archivebot\.slice, hosting-cardtable\.slice/);
});

test('a node with no hosting.slice (claw-1) is clear', () => {
	const j = judgeHostingProbe('claw-1', {
		ok: true,
		stdout: 'HOSTING-SLICE absent\nHOSTING-END\n',
	});
	assert.equal(j.prod, false);
});

test('an empty hosting.slice is clear; unreadable with nothing live is could-not-look', () => {
	assert.equal(
		judgeHostingProbe('n', {
			ok: true,
			stdout: 'HOSTING-SLICE present\nUNREADABLE-DIRS 0\nHOSTING-END\n',
		}).prod,
		false
	);
	assert.equal(
		judgeHostingProbe('n', {
			ok: true,
			stdout: 'HOSTING-SLICE present\nUNREADABLE-DIRS 2\nHOSTING-END\n',
		}).prod,
		null
	);
	assert.equal(
		judgeHostingProbe('n', {
			ok: true,
			stdout: 'HOSTING-SLICE present\nUNREADABLE-FILE x/cgroup.procs\nHOSTING-END\n',
		}).prod,
		null
	);
});

test('could not look is null, never clear: ssh failed, cut off, or no slice line', () => {
	assert.equal(judgeHostingProbe('n', { ok: false, stdout: '', stderr: 'timed out' }).prod, null);
	assert.match(judgeHostingProbe('n', { ok: false, stderr: 'timed out' }).why, /timed out/);
	assert.equal(judgeHostingProbe('n', { ok: true, stdout: 'HOSTING-SLICE present\n' }).prod, null);
	assert.equal(judgeHostingProbe('n', { ok: true, stdout: 'HOSTING-END\n' }).prod, null);
	assert.equal(judgeHostingProbe('n', undefined).prod, null);
	assert.equal(parseHostingProbe('').ok, false);
});

test('the probe script, executed against a fixture tree, finds a process in a nested cgroup', () => {
	const root = tempDir('qualify-prod-guard-');
	const slice = join(root, 'hosting.slice');
	mkdirSync(join(slice, 'hosting-t.slice', 't.service', 'agent'), { recursive: true });
	writeFileSync(join(slice, 'cgroup.procs'), '');
	writeFileSync(join(slice, 'hosting-t.slice', 't.service', 'cgroup.procs'), '');
	writeFileSync(join(slice, 'hosting-t.slice', 't.service', 'agent', 'cgroup.procs'), '42\n43\n');
	const script = HOSTING_PROBE_SCRIPT.replace(
		'd=/sys/fs/cgroup/hosting.slice',
		`d=${JSON.stringify(slice)}`
	);
	const out = execFileSync('bash', ['-c', script], { encoding: 'utf8' });
	const p = parseHostingProbe(out);
	assert.equal(p.ok, true, out);
	assert.deepEqual(p.live, [{ cgroup: 'hosting-t.slice/t.service/agent', procs: 2 }]);
	assert.equal(p.unreadable, 0);
	assert.equal(judgeHostingProbe('n', { ok: true, stdout: out }).prod, true);

	const none = execFileSync(
		'bash',
		[
			'-c',
			HOSTING_PROBE_SCRIPT.replace('d=/sys/fs/cgroup/hosting.slice', `d=${join(root, 'nope')}`),
		],
		{ encoding: 'utf8' }
	);
	assert.equal(judgeHostingProbe('n', { ok: true, stdout: none }).prod, false);
});

// The claw-9 shape, anchored to now: the window opens at NOW, the lease was
// planned 3.5 h later (08:00Z → 11:30Z) and runs a day.
const NOW = Date.now();
const HOLD = 225 * 60_000; // 45-min quiet wait + 180-min window
const at = (min) => new Date(NOW + min * 60_000).toISOString();
const lease = (from, until = at(24 * 60)) => ({
	node: 'claw-9',
	from,
	until,
	kind: 'lease',
	reason: 'cardtable tournament hold',
});

test('prodHoldOf: a declared tenant is prod work, shared or whole', () => {
	const r = prodHoldOf({
		node: 'claw-9',
		hostings: [
			{ tenant: 'cardtable', mode: 'shared' },
			{ tenant: 'archivebot', mode: 'shared' },
		],
		planned: [],
		nowMs: NOW,
		windowMs: HOLD,
	});
	assert.match(r, /claw-9 hosts prod work \(cardtable, archivebot; shared\)/);
	assert.match(
		prodHoldOf({
			node: 'claw-9',
			hostings: [{ tenant: 'cardtable', mode: 'whole' }],
			planned: [],
			nowMs: NOW,
			windowMs: HOLD,
		}),
		/whole/
	);
});

test("prodHoldOf: claw-9's lease, planned 3.5 h into the window, refuses it", () => {
	const from = at(210);
	const r = prodHoldOf({
		node: 'claw-9',
		hostings: [],
		planned: [lease(from)],
		nowMs: NOW,
		windowMs: HOLD,
	});
	assert.ok(r.includes(`planned lease drain from ${from}, inside this window`), r);
});

test('prodHoldOf: a drain planned after the window, lapsed, or for another node does not', () => {
	const after = new Date(NOW + HOLD).toISOString();
	for (const planned of [
		[lease(after)],
		[lease(at(-32 * 60), at(-60))],
		[{ ...lease(at(60)), node: 'claw-8' }],
		[],
	])
		assert.equal(
			prodHoldOf({ node: 'claw-9', hostings: [], planned, nowMs: NOW, windowMs: HOLD }),
			null,
			JSON.stringify(planned)
		);
});

test('prodHoldOf: an unparseable `from` counts as inside the window (fail safe)', () => {
	assert.ok(
		prodHoldOf({
			node: 'claw-9',
			hostings: [],
			planned: [lease('not a date')],
			nowMs: NOW,
			windowMs: HOLD,
		})
	);
});

test('prodWorkReason: a lease in force, then the data, then the node; only a clear read is null', async () => {
	const base = {
		node: 'claw-9',
		drains: {},
		hostings: [],
		planned: [],
		nowMs: NOW,
		windowMs: HOLD,
	};
	const clear = async () => ({ prod: false, why: 'no hosting.slice' });
	assert.match(
		await prodWorkReason({
			...base,
			drains: { 'claw-9': { kind: 'lease', reason: 'tournament' } },
			observe: clear,
		}),
		/leased \(tournament\)/
	);
	assert.match(
		await prodWorkReason({
			...base,
			hostings: [{ tenant: 'cardtable', mode: 'shared' }],
			observe: clear,
		}),
		/hosts prod work \(cardtable/
	);
	assert.match(
		await prodWorkReason({ ...base, planned: [lease(at(30))], observe: clear }),
		/planned lease drain/
	);
	assert.match(
		await prodWorkReason({ ...base, observe: async () => ({ prod: true, why: 'live tenant' }) }),
		/live tenant/
	);
	assert.match(
		await prodWorkReason({ ...base, observe: async () => ({ prod: null, why: 'ssh timed out' }) }),
		/ssh timed out/
	);
	assert.match(
		await prodWorkReason({
			...base,
			observe: async () => {
				throw new Error('boom');
			},
		}),
		/threw: boom/
	);
	assert.equal(await prodWorkReason({ ...base, observe: clear }), null);
	// A maintenance drain is not a lease: the node itself still decides.
	assert.equal(
		await prodWorkReason({
			...base,
			drains: { 'claw-9': { kind: 'maintenance' } },
			observe: clear,
		}),
		null
	);
});
