/**
 * drain-wait's active-work count: CI jobs plus live sessions (operator,
 * 2026-11-19), with a session's hold capped at 24 h (operator, 2026-11-21).
 * Nothing here reaches a node: the readers are injected.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
	SESSION_CAP_SEC,
	SESSION_SCRIPT,
	busyCount,
	parseSessions,
	sessionCount,
	undrain,
} from './drain-wait.mjs';
import { tempDir, cleanupTempDirs } from './test-tmpdir.mjs';

test('the cap is 24 h', () => {
	assert.equal(SESSION_CAP_SEC, 86_400);
});

test('SESSION_SCRIPT counts claude processes under the cap as live and older ones as past it', () => {
	// The awk half, EXECUTED against a ps listing: comm, then elapsed seconds.
	const awk = SESSION_SCRIPT.slice(SESSION_SCRIPT.indexOf('| ') + 2).trim();
	const ps = [
		'systemd 9000',
		'claude 120',
		'claude 86399',
		'claude 86400',
		'claude-helper 10',
		'bash 50',
		'',
	].join('\n');
	const out = execFileSync('sh', ['-c', awk], { input: ps, encoding: 'utf8' });
	assert.deepEqual(parseSessions(out), { live: 2, pastCap: 1 });
	const none = execFileSync('sh', ['-c', awk], { input: 'bash 5\n', encoding: 'utf8' });
	assert.deepEqual(parseSessions(none), { live: 0, pastCap: 0 });
});

test('parseSessions: a missing line is could-not-look', () => {
	assert.equal(parseSessions(''), null);
	assert.equal(parseSessions('ps: not found\n'), null);
});

test('sessionCount: no users.dev reads nothing; a failed or cut-off read is null; it reads AS DEV', () => {
	let asked = 0;
	const run = () => {
		asked++;
		return { ok: true, out: 'SESSIONS 1 0\n' };
	};
	assert.deepEqual(sessionCount('claw-x', { hosts: () => false, run }), { live: 0, pastCap: 0 });
	assert.equal(asked, 0, 'read a node that hosts no sessions');

	let role;
	const seen = sessionCount('claw-x', {
		hosts: () => true,
		run: (_n, _s, o) => {
			role = o.as;
			return { ok: true, out: 'SESSIONS 1 0\n' };
		},
	});
	assert.deepEqual(seen, { live: 1, pastCap: 0 });
	assert.equal(role, 'dev');
	assert.equal(
		sessionCount('claw-x', { hosts: () => true, run: () => ({ ok: false, out: '' }) }),
		null
	);
	assert.equal(
		sessionCount('claw-x', { hosts: () => true, run: () => ({ ok: true, out: '' }) }),
		null
	);
});

test('busyCount is jobs plus live sessions; either unreadable is busy (null); past-cap is not counted', () => {
	const jobs = (n) => () => n;
	const sessions = (s) => () => s;
	assert.equal(busyCount('n', { jobs: jobs(3), sessions: sessions({ live: 1, pastCap: 0 }) }), 4);
	assert.equal(busyCount('n', { jobs: jobs(0), sessions: sessions({ live: 0, pastCap: 5 }) }), 0);
	assert.equal(
		busyCount('n', { jobs: jobs(null), sessions: sessions({ live: 0, pastCap: 0 }) }),
		null
	);
	assert.equal(busyCount('n', { jobs: jobs(0), sessions: sessions(null) }), null);
});

test('undrain lifts the hold it set and keeps the planned drains (claw-9, 2026-11-29)', (t) => {
	t.after(cleanupTempDirs);
	const dir = tempDir('drain-wait-undrain-');
	writeFileSync(
		join(dir, 'fleet-runner-manifest.json'),
		JSON.stringify({ machines: { 'claw-fixture': { role: 'claw', maxConcurrent: 2 } } })
	);
	const lease = {
		node: 'claw-fixture',
		from: new Date(Date.now() + 3_600_000).toISOString(),
		until: new Date(Date.now() + 86_400_000).toISOString(),
		since: new Date().toISOString(),
		kind: 'lease',
		reason: 'tournament hold',
		by: 'fixture',
	};
	const training = {
		since: new Date().toISOString(),
		kind: 'training',
		reason: 'fleet qualify: x',
		by: 'fixture',
	};
	writeFileSync(
		join(dir, 'fleet-drain.json'),
		JSON.stringify({ nodes: { 'claw-fixture': training }, planned: [lease] })
	);
	const saved = { state: process.env.HADOKU_STATE_DIR, manifests: process.env.FLEET_MANIFEST_DIR };
	process.env.HADOKU_STATE_DIR = dir;
	process.env.FLEET_MANIFEST_DIR = dir;
	try {
		const r = undrain('claw-fixture');
		assert.equal(r.ok, true, r.reason);
	} finally {
		for (const [k, v] of [
			['HADOKU_STATE_DIR', saved.state],
			['FLEET_MANIFEST_DIR', saved.manifests],
		])
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
	}
	const doc = JSON.parse(readFileSync(join(dir, 'fleet-drain.json'), 'utf8'));
	assert.equal(doc.nodes['claw-fixture'], undefined, 'the hold is lifted');
	assert.deepEqual(doc.planned, [lease], 'the planned lease survives');
});
