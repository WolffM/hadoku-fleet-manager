/**
 * preflight's nightly lan-pin and gateway findings (2026-11-30): the judgement
 * is `lan-pin-judge.mjs`'s and `gateway-status.mjs`'s, tested beside them;
 * this pins what preflight turns it into. Every finding is BLOCKING inside an
 * ADVISORY job, so it is a morning line: read, never a page.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { BLOCKING } from './preflight.mjs';
import { gatewayFindings, lanPinFinding } from './preflight-lan.mjs';
import { parseProbe, renderDhcpcdBlock } from './lan-pin-judge.mjs';
import { watchdogHash } from './tailscale-watchdog.mjs';

const DENY = ['198.51.100.0/24'];
const TARGET = { iface: 'enp3s0', ip: '192.0.2.151' };
const WD_OK = [`TSWD ${watchdogHash()}`, 'TSWD-TIMER active'];
const probe = ({
	client = 'dhcpcd',
	server = '192.0.2.254',
	conf = 'persistent\n',
	wd = WD_OK,
} = {}) =>
	parseProbe(
		[
			'BEGIN lan-pin',
			'ADDR 192.0.2.151/24',
			`CLIENT ${client}`,
			client === 'none' ? 'CLIENT-WHY dhcpcd is not running' : `SERVER ${server}`,
			`CONF-B64 ${Buffer.from(conf).toString('base64')}`,
			...wd,
			'END lan-pin',
		].join('\n')
	);
const PINNED = `persistent\n\n${renderDhcpcdBlock(TARGET, DENY)}`;
const read = (opts) => ({ ok: true, target: TARGET, probe: probe(opts) });

void test('lanPinFinding: a pinned node with a live client is clean; an unrecorded one is left to lan-reservation', () => {
	assert.equal(lanPinFinding('claw-fixture', read({ conf: PINNED }), DENY), null);
	assert.equal(lanPinFinding('claw-fixture', { skip: true }, DENY), null);
});

void test('lanPinFinding: drift names the converger, a hand finding names the hand step', () => {
	const drift = lanPinFinding('claw-fixture', read(), DENY);
	assert.equal(drift.category, 'lan-pin');
	assert.equal(drift.class, BLOCKING);
	assert.equal(drift.status, 'drift');
	assert.match(
		drift.why,
		/would not keep 192\.0\.2\.151 .*`fleet lan-pin --machine claw-fixture --confirm`/
	);

	const rogue = lanPinFinding('claw-fixture', read({ conf: PINNED, server: '198.51.100.1' }), DENY);
	assert.equal(rogue.status, 'needs-hand');
	assert.match(rogue.why, /lease from 198\.51\.100\.1, inside denied 198\.51\.100\.0\/24/);

	const dead = lanPinFinding('claw-fixture', read({ conf: PINNED, client: 'none' }), DENY);
	assert.equal(dead.status, 'needs-hand');
	assert.match(dead.why, /no DHCP client is running/);
});

void test('lanPinFinding: I COULD NOT LOOK is a finding with the reason', () => {
	const f = lanPinFinding('claw-fixture', { ok: false, error: 'ssh: connect timed out' }, DENY);
	assert.equal(f.status, 'unreachable');
	assert.equal(f.class, BLOCKING);
	assert.match(f.why, /ssh: connect timed out/);
});

void test('gatewayFindings: no node (never deferred by a drain), and an undeclared gateway is a finding', () => {
	const [u] = gatewayFindings({ error: 'the manifest does not declare lan.gateway' }, null);
	assert.deepEqual(
		{ category: u.category, class: u.class, status: u.status, node: u.node },
		{ category: 'lan-gateway', class: BLOCKING, status: 'unconfigured', node: undefined }
	);
	const cfg = {
		gateway: '192.0.2.254',
		bridge: { ssid: 'Fixture_5G', mac: '02:00:00:00:00:b1', ip: null },
	};
	const unread = gatewayFindings(
		{ radios: { error: 'timeout' }, devices: { error: 'timeout' } },
		cfg
	);
	assert.deepEqual(
		unread.map((f) => [f.category, f.status]),
		[
			['lan-gateway', 'unreachable'],
			['lan-gateway', 'unreachable'],
		]
	);
});

void test('lanPinFinding: a node missing only the watchdog would not REJOIN the tailnet — it keeps its address', () => {
	const f = lanPinFinding(
		'claw-fixture',
		read({ conf: PINNED, wd: ['TSWD MISSING', 'TSWD-TIMER inactive'] }),
		DENY
	);
	assert.equal(f.status, 'drift');
	assert.match(
		f.why,
		/would not rejoin the tailnet on its own after one: the fleet-tailscale-watchdog is not installed/
	);
	assert.doesNotMatch(f.why, /would not keep/);
});
