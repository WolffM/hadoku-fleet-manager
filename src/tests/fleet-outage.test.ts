/**
 * fleet-outage.ts: the pure pass judgment, the raise/recover sequence of
 * 2026-11-30, the gateway diagnosis read over real HTTP from a loopback
 * server serving the gateway's own page format, and the observer running
 * inside the real `tickFleet`.
 */
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
	__resetFleetOutageForTesting,
	diagnoseGateway,
	judgeOutagePass,
	observeFleetOutage,
	type OutageProbe,
} from '../fleet-outage.js';
import { __resetFleetLoopForTesting, tickFleet } from '../fleet-loop.js';
import { __resetSickForTesting } from '../lib/sick-node.js';
import { __resetReservationForTesting } from '../node-reservation.js';
import { setBackstopHold } from '../runners/backstop-hold.js';
import { writeDrain } from '../runners/drain.js';
import { __setHostForTesting } from '../host.js';
import { testHost } from './install-test-host.js';
import { tempDir } from './tmpdir.js';

const CLAWS = Array.from({ length: 9 }, (_, i) => `claw-fx${i + 1}`);
const GARAGE = CLAWS.slice(3); // six dark, three up: the 11-30 shape

function probeWith(dark: readonly string[], nodes = CLAWS): Map<string, OutageProbe> {
	return new Map(nodes.map((n) => [n, { reachable: !dark.includes(n) }]));
}

// ── the gateway's page format (same markup gateway-status.test.mjs pins) ────

const BRIDGE = '02:00:00:00:00:b1';
const radio = (band: string, state: string, ssid: string) =>
	`<tr><td><span class="col1">Wireless${band}:</span>&nbsp;<span class="respass">${state}</span></td>
	<td><span class="col1">SSID:</span>&nbsp;<span class="col2" style="word-break: break-all">${ssid}</span></td></tr>`;
const radiosPage = (fiveG: string) =>
	`<html><body><div>${radio('2G', 'Enabled', 'Fixture')}\n<tr>\n${radio('5G', 'Enabled', fiveG)}</div></body></html>`;
const device = (name: string, mac: string, ip: string, status: string) => `<tr><td class="table100">
<a href="/cgi-bin/alias.ha?d${mac}">
<table class="table100"><tr><td rowspan="4" class="lower table20">
<img src="/images/dev-network-wireless.png" alt="" />
</td><td class="col2 table20">
<div class="wraptext">
${name}
</div>
</td><td class="col2">
${mac}
</td></tr>
<tr><td class="col2">
Wireless
</td>
<td class="col2 wrappass">
SSID: 2.4 GHz:
</td></tr>
<tr><td class="col2">
${ip}
</td><td class="col2">DHCP
</td></tr><tr><td class="col2">LAN: Private
</td><td class="col2">Status:
${status}
</td></tr>
<tr><td colspan="3"><hr class="reshr" /></td></tr>
</table></a></td></tr>`;
const devicesPage = (bridgeStatus: string) =>
	`<html><script>var refreshlockout; function a(){ if (x < 3) {} }</script>
<table><tr><td>Connection Method:</td><td>Ethernet</td></tr><tr><td>Status:</td><td>Active</td><td>Offline</td></tr></table>
<table>${device('unknown', BRIDGE, '192.0.2.178', bridgeStatus)}\n${device('claw-fx1', '02:00:00:00:00:01', '192.0.2.10', 'Active')}</table></html>`;

const MANIFEST = {
	lan: { gateway: '192.0.2.254', bridge: { ssid: 'Fixture_5G', mac: BRIDGE, ip: '192.0.2.178' } },
	machines: { 'claw-fx1': { lan: { mac: '02:00:00:00:00:01', ip: '192.0.2.10' } } },
};

async function fakeGateway(
	pages: Record<string, string>
): Promise<{ origin: string; server: Server }> {
	const server = createServer((req, res) => {
		const body = pages[req.url ?? ''];
		if (body === undefined) {
			res.writeHead(404).end();
			return;
		}
		res.writeHead(200, { 'content-type': 'text/html' }).end(body);
	});
	await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
	const { port } = server.address() as AddressInfo;
	return { origin: `http://127.0.0.1:${port}`, server };
}

/** What fleet-outage posted (since fleet-manager#327 it posts, once per episode). */
let channel: string[] = [];
beforeEach(() => {
	channel = [];
	__setHostForTesting({
		...testHost,
		logger: { info() {}, warn() {}, error() {} },
		alerts: {
			post: async (c: string) => {
				channel.push(c);
				return { posted: true, sinkRecorded: true };
			},
			recordQuietly: () => undefined,
		},
	});
});

// ── the pure pass ────────────────────────────────────────────────────────────

void test('judgeOutagePass: at least three, and at least half, of the in-service claws', () => {
	assert.equal(judgeOutagePass(CLAWS, probeWith(GARAGE)).outage, true, '6 of 9');
	assert.equal(judgeOutagePass(CLAWS, probeWith(CLAWS.slice(0, 5))).outage, true, '5 of 9');
	assert.equal(
		judgeOutagePass(CLAWS, probeWith(CLAWS.slice(0, 4))).outage,
		false,
		'4 of 9 is under half'
	);
	const three = CLAWS.slice(0, 4);
	assert.equal(
		judgeOutagePass(three, probeWith(three.slice(0, 2), three)).outage,
		false,
		'2 is under the minimum'
	);
	assert.equal(judgeOutagePass(three, probeWith(three.slice(0, 3), three)).outage, true, '3 of 4');
	// A claw the probe has no row for was not looked at, which is not dark.
	assert.deepEqual(judgeOutagePass(CLAWS, new Map()).dark, []);
});

// ── the sequence ─────────────────────────────────────────────────────────────

void test('2026-11-30 replayed: raised once on the second dark pass, with reasons and the gateway; recovery says how long', async () => {
	__resetFleetOutageForTesting();
	const diagnosed: unknown[] = [];
	const diagnose = async (m: unknown) => {
		diagnosed.push(m);
		return "could not read the gateway's radio status (192.0.2.254): fetch failed (EHOSTUNREACH)";
	};
	const probe = probeWith(GARAGE);
	probe.set('claw-fx4', {
		reachable: false,
		unreachableWhy: 'answers ssh but cannot resolve github',
	});
	const t0 = Date.parse('2026-11-30T23:48:00Z');
	const pass = (ms: number, p = probe) =>
		observeFleetOutage({
			manifest: MANIFEST,
			inService: CLAWS,
			probe: p,
			nowMs: t0 + ms,
			diagnose,
		});

	assert.equal(await pass(0), null, 'one dark pass is a blip, not an outage');
	const raised = await pass(60_000);
	assert.ok(raised);
	assert.match(
		raised,
		/^🌑 FLEET OUTAGE: 6 of 9 in-service claws unreachable for 2 passes in a row/
	);
	assert.match(raised, /claw-fx5, claw-fx6, claw-fx7, claw-fx8, claw-fx9: no ssh answer/);
	assert.match(raised, /claw-fx4: answers ssh but cannot resolve github/);
	assert.match(raised, /Gateway: could not read the gateway's radio status .*EHOSTUNREACH/);
	assert.equal(diagnosed.length, 1);
	assert.equal(diagnosed[0], MANIFEST);

	for (let i = 2; i < 45; i++)
		assert.equal(await pass(i * 60_000), null, 'raised once, not every pass');
	assert.equal(diagnosed.length, 1, 'the gateway is read once per outage');

	const over = await pass(45 * 60_000, probeWith(['claw-fx9']));
	assert.ok(over);
	assert.match(
		over,
		/^✅ FLEET OUTAGE over: 8 of 9 claws reachable again after ~44 min; still dark: claw-fx9/
	);
	assert.match(over, /dark at the start: claw-fx4, claw-fx5/);
	assert.equal(await pass(46 * 60_000, probeWith([])), null, 'recovery is said once');
	assert.deepEqual(channel, [raised, over], 'posted: the raise and the recovery, nothing else');
});

void test('dark, light, dark never raises: the streak resets', async () => {
	__resetFleetOutageForTesting();
	const diagnose = async () => 'unused';
	const at = (dark: string[]) =>
		observeFleetOutage({ manifest: MANIFEST, inService: CLAWS, probe: probeWith(dark), diagnose });
	for (let i = 0; i < 5; i++) {
		assert.equal(await at(GARAGE), null);
		assert.equal(await at([]), null);
	}
});

// ── the gateway diagnosis, over real HTTP ────────────────────────────────────

void test('diagnoseGateway: a healthy gateway, a dropped bridge, and a dead gateway, each read over HTTP', async () => {
	const healthy = await fakeGateway({
		'/cgi-bin/wirestat.ha': radiosPage('Fixture_5G'),
		'/cgi-bin/devices.ha': devicesPage('Active'),
	});
	try {
		assert.match(
			await diagnoseGateway(MANIFEST, healthy.origin),
			/^it answers, the bridge is joined/
		);
	} finally {
		healthy.server.close();
	}

	// After a reset: the 5 GHz name is gone and the bridge is not joined.
	const reset = await fakeGateway({
		'/cgi-bin/wirestat.ha': radiosPage('Fixture'),
		'/cgi-bin/devices.ha': devicesPage('Offline'),
	});
	try {
		const why = await diagnoseGateway(MANIFEST, reset.origin);
		assert.match(why, /no enabled radio broadcasts the bridge's SSID "Fixture_5G"/);
		assert.match(why, /both bands share one name, so the Wireless Controller is on/);
	} finally {
		reset.server.close();
	}

	// Nothing listening: the read fails, and the failure is the diagnosis.
	const gone = await fakeGateway({});
	const origin = gone.origin;
	await new Promise((r) => gone.server.close(r));
	const dead = await diagnoseGateway(MANIFEST, origin);
	assert.match(dead, /could not read the gateway's radio status \(192\.0\.2\.254\).*ECONNREFUSED/);
	assert.match(dead, /could not read the gateway's device list/);

	assert.match(
		await diagnoseGateway({ machines: {} }),
		/^not checked: the manifest does not declare lan\.gateway/
	);
});

// ── inside the real fast-loop tick ───────────────────────────────────────────

void test('tickFleet: six garage claws dark for two passes posts once, recovery once; hokon and a drained claw do not count', async () => {
	const root = tempDir('fleet-outage-');
	mkdirSync(root, { recursive: true });
	const machines: Record<string, Record<string, unknown>> = Object.fromEntries(
		CLAWS.map((n) => [n, { role: 'claw' }])
	);
	machines['hokon-fx'] = { labels: ['pm2-host'] };
	machines['claw-fx10'] = { role: 'claw' }; // drained below
	machines['claw-fx11'] = { role: 'claw', placement: 'excluded' };
	writeFileSync(join(root, 'fleet-runner-manifest.json'), JSON.stringify({ machines }));
	const quiet: string[] = [];
	const posted: string[] = [];
	__setHostForTesting({
		...testHost,
		logger: { info() {}, warn() {}, error() {} },
		manifestDir: root,
		stateDir: root,
		alerts: {
			post: async (c: string) => {
				posted.push(c);
				return { ok: true };
			},
			recordQuietly: (c: string) => quiet.push(c),
		},
	} as never);
	__resetFleetLoopForTesting();
	__resetSickForTesting();
	__resetReservationForTesting();
	setBackstopHold([]);
	try {
		await writeDrain({ 'claw-fx10': { since: 's', reason: 'operator', by: 'hadoku' } });
		const offline = new Set([...GARAGE, 'hokon-fx', 'claw-fx10', 'claw-fx11']);
		let lit = false;
		const probe = async (node: string) =>
			lit || !offline.has(node) ? { workers: 0, cores: 8, sick: false } : null;
		const gh = { get: async () => null, write: async () => ({ ok: true, status: 200 }) };
		const tick = () =>
			tickFleet(
				'tok',
				gh as never,
				probe,
				false,
				() => ({ reserved: false, reason: null, detail: null }),
				async () => false,
				async () => ({ minted: 0, failed: 0, skipped: 0, inFlight: 0, reaped: 0 }),
				new Set(),
				new Set()
			);

		await tick();
		assert.deepEqual(
			posted.filter((q) => q.includes('FLEET OUTAGE')),
			[]
		);
		await tick();
		const raised = posted.filter((q) => q.includes('FLEET OUTAGE'));
		assert.equal(raised.length, 1, posted.join('\n'));
		assert.match(
			raised[0],
			/6 of 9 in-service claws unreachable/,
			'hokon, drained and excluded claws are not in the count'
		);
		assert.match(raised[0], /Gateway: not checked: the manifest does not declare lan\.gateway/);
		await tick();
		assert.equal(posted.filter((q) => q.includes('FLEET OUTAGE')).length, 1);

		lit = true;
		await tick();
		const all = posted.filter((q) => q.includes('FLEET OUTAGE'));
		assert.equal(all.length, 2);
		assert.match(all[1], /^✅ FLEET OUTAGE over: 9 of 9 claws reachable again/);
		assert.deepEqual(
			quiet.filter((p) => p.includes('OUTAGE')),
			[],
			'the post is the ledger row; nothing is recorded twice'
		);
	} finally {
		__setHostForTesting(testHost);
		__resetFleetLoopForTesting();
		rmSync(root, { recursive: true, force: true });
	}
});
