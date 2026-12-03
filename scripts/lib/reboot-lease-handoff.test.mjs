import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	fencedServices,
	handOffLeases,
	leaseRoleOf,
	leaseRoleScript,
	liveSwitchover,
	parseLeaseRoles,
} from './reboot-lease-handoff.mjs';

// The three fenced services as hadoku_site's deploy-config.json declares them (12-03).
const CONFIG = {
	services: [
		{
			name: 'archive-bot',
			pm2Service: 'archive-bot',
			fence: 'data-lease',
			standby: { host: 'claw-9' },
			health: { url: 'http://127.0.0.1:3004/health' },
		},
		{
			name: 'watchparty',
			pm2Service: 'watchparty',
			fence: 'data-lease',
			standby: { host: 'claw-8' },
			health: { url: 'http://127.0.0.1:8079/health' },
		},
		{
			name: 'pygmalion',
			pm2Service: 'pygmalion',
			fence: 'data-lease',
			standby: { host: 'claw-6' },
			health: { url: 'http://127.0.0.1:9002/health' },
		},
		{ name: 'rally-api', pm2Service: 'rally-api', health: { url: 'http://127.0.0.1:3001/health' } },
	],
};
const SERVICES = fencedServices(CONFIG);
const ACTIVE = JSON.stringify({ status: 'ok', central: { state: 'active' } });
const WAITING = JSON.stringify({ detail: { central: { state: 'standby' } } });

test('fencedServices: only data-lease services with a standby', () => {
	assert.deepEqual(
		SERVICES.map((s) => [s.name, s.healthUrl]),
		[
			['archive-bot', 'http://127.0.0.1:3004/health'],
			['watchparty', 'http://127.0.0.1:8079/health'],
			['pygmalion', 'http://127.0.0.1:9002/health'],
		]
	);
});

test("leaseRoleOf reads the follower's answers; refused is absent, anything else is a fault", () => {
	assert.deepEqual(leaseRoleOf(0, 200, ACTIVE), { role: 'active', state: 'active' });
	assert.deepEqual(leaseRoleOf(0, 503, WAITING), { role: 'waiting', state: 'standby' });
	assert.deepEqual(leaseRoleOf(7, 0, ''), { role: 'absent' });
	assert.ok('fault' in leaseRoleOf(28, 0, ''), 'a timeout is could-not-look');
	assert.ok('fault' in leaseRoleOf(0, 200, '{"status":"ok"}'), 'a 200 with no lease is not active');
	assert.ok('fault' in leaseRoleOf(0, 404, 'nope'));
});

test('the probe script runs under sh and its output parses back, service by service', async () => {
	const { execFileSync } = await import('node:child_process');
	// Every URL refused: nothing listens on these ports on a test box's port 9.
	const svcs = SERVICES.map((s) => ({ ...s, healthUrl: 'http://127.0.0.1:9/health' }));
	const out = execFileSync('sh', ['-c', leaseRoleScript(svcs)], { encoding: 'utf8' });
	assert.deepEqual(
		parseLeaseRoles(out, svcs).map((r) => r.role),
		[{ role: 'absent' }, { role: 'absent' }, { role: 'absent' }]
	);
	const canned = `ROLE 0 0 200\n${ACTIVE}\nEND 0\nROLE 1 0 503\n${WAITING}\nEND 1\nROLE 2 7 000\n\nEND 2\n`;
	assert.deepEqual(
		parseLeaseRoles(canned, SERVICES).map((r) => r.role.role),
		['active', 'waiting', 'absent']
	);
	assert.ok(
		'fault' in parseLeaseRoles('ROLE 0 0 200\n', SERVICES)[0].role,
		'a cut answer is a fault'
	);
});

/** A node whose roles change when a switchover is called, as the live one does. */
function node(roles, { switchoverFails = false, sticks = false } = {}) {
	const calls = [];
	const current = { ...roles };
	return {
		calls,
		deps: {
			services: SERVICES,
			readRoles: (_n, svcs) =>
				svcs.map((s) => ({ service: s, role: current[s.name] ?? { role: 'absent' } })),
			switchover: async (pm2) => {
				calls.push(pm2);
				if (switchoverFails)
					return { ok: false, reason: 'HTTP 409: refusing: needs one active host and one waiting' };
				if (!sticks) current[pm2] = { role: 'waiting', state: 'standby' };
				return {
					ok: true,
					body: { from: 'claw-9', to: 'claw-4', mode: 'stop', stoppedToDnsMs: 1800 },
				};
			},
			log: () => {},
		},
	};
}

test('11-24 13:32Z: claw-9 held archive-bot. The cycle now moves it, and only it', async () => {
	const n = node({
		'archive-bot': { role: 'active', state: 'active' },
		watchparty: { role: 'absent' },
	});
	const r = await handOffLeases('claw-9', n.deps);
	assert.equal(r.ok, true);
	assert.deepEqual(n.calls, ['archive-bot']);
	assert.deepEqual(r.moved, [
		{ service: 'archive-bot', from: 'claw-9', to: 'claw-4', mode: 'stop', ms: 1800 },
	]);
});

test('a standby, or a claw running none of them, moves nothing', async () => {
	const n = node({ pygmalion: { role: 'waiting', state: 'standby' } });
	assert.deepEqual(await handOffLeases('claw-6', n.deps), { ok: true, moved: [] });
	assert.deepEqual(n.calls, []);
});

test('could not look, a refused switchover, or a lease that stays: the reboot waits', async () => {
	const blind = node({ watchparty: { fault: 'curl exited 28' } });
	const a = await handOffLeases('claw-8', blind.deps);
	assert.equal(a.ok, false);
	assert.match(a.reason, /could not tell.*watchparty: curl exited 28/);
	assert.deepEqual(blind.calls, [], 'nothing is moved on a guess');

	const refused = node(
		{ watchparty: { role: 'active', state: 'active' } },
		{ switchoverFails: true }
	);
	assert.match(
		(await handOffLeases('claw-8', refused.deps)).reason,
		/watchparty's switchover failed: HTTP 409/
	);

	const stuck = node({ watchparty: { role: 'active', state: 'active' } }, { sticks: true });
	assert.match(
		(await handOffLeases('claw-8', stuck.deps)).reason,
		/still holds watchparty's lease/
	);

	const ssh = node({});
	ssh.deps.readRoles = () => ({ error: 'ssh: connect timed out' });
	assert.match((await handOffLeases('claw-8', ssh.deps)).reason, /ssh: connect timed out/);
});

test('a fenced service with no health URL is refused, not skipped', async () => {
	const n = node({});
	n.deps.services = [{ name: 'x', pm2Service: 'x', healthUrl: null }];
	assert.match((await handOffLeases('claw-4', n.deps)).reason, /no health.url for x/);
});

test('liveSwitchover posts to loopback and reads the answer', async () => {
	const seen = [];
	const ok = liveSwitchover({
		base: 'http://127.0.0.1:4000',
		fetchImpl: async (url, init) => {
			seen.push([url, init.method]);
			return {
				ok: true,
				status: 200,
				json: async () => ({ success: true, from: 'claw-4', to: 'claw-6' }),
			};
		},
	});
	assert.deepEqual(await ok('pygmalion'), {
		ok: true,
		body: { success: true, from: 'claw-4', to: 'claw-6' },
	});
	assert.deepEqual(seen, [['http://127.0.0.1:4000/api/placement/pygmalion/switchover', 'POST']]);
	const refused = liveSwitchover({
		fetchImpl: async () => ({
			ok: false,
			status: 409,
			json: async () => ({ success: false, error: 'refusing' }),
		}),
	});
	assert.deepEqual(await refused('pygmalion'), { ok: false, reason: 'HTTP 409: refusing' });
	const down = liveSwitchover({
		fetchImpl: async () => {
			throw new Error('ECONNREFUSED');
		},
	});
	assert.match((await down('pygmalion')).reason, /unreachable \(ECONNREFUSED\)/);
});
