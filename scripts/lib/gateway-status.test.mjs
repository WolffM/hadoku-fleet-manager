/**
 * gateway-status: the two status pages the gateway serves without a login,
 * parsed and judged. The fixtures copy the live firmware's markup (wirestat.ha
 * and devices.ha on 9.5.0h2d94, read 2026-11-30) with every address, MAC and
 * name replaced by a documentation placeholder.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	gatewayConfig,
	judgeGateway,
	judgeNodeAddresses,
	parseDevices,
	parseRadios,
} from './gateway-status.mjs';

const radio = (
	band,
	state,
	ssid
) => `<tr><td><span class="col1">Wireless${band}:</span>&nbsp;<span class="respass">${state}</span></td>
         <td><span class="col1">SSID:</span>&nbsp;<span class="col2" style="word-break: break-all">${ssid}</span></td>
         <td><span class="col1">Encryption:</span>&nbsp;<span class="col2">WPA2         </span></td>
		</tr>`;
const radios = (a, b) =>
	`<html><body><div>${radio('2G', ...a)}\n<tr>\n${radio('5G', ...b)}</div></body></html>`;

const device = (name, mac, ip, status) => `<tr><td class="table100">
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
// The page opens with a legend that also reads "Status:", then a script block.
const devices = (
	...rows
) => `<html><script>var refreshlockout; function a(){ if (x < 3) {} }</script>
<table><tr><td>Connection Method:</td><td>Ethernet</td></tr><tr><td>Status:</td><td>Active</td><td>Offline</td></tr></table>
<table>${rows.join('\n')}</table></html>`;

const BRIDGE = '02:00:00:00:00:b1';
const CFG = {
	gateway: '192.0.2.254',
	bridge: { ssid: 'Fixture_5G', mac: BRIDGE, ip: '192.0.2.178', band: null },
	nodes: { 'claw-fixture': { mac: '02:00:00:00:00:01', ip: '192.0.2.10' } },
};
const OK_RADIOS = radios(['Enabled', 'Fixture'], ['Enabled', 'Fixture_5G']);
const OK_DEVICES = devices(
	device('claw-fixture', '02:00:00:00:00:01', '192.0.2.10', 'Active'),
	device('unknown', BRIDGE, '192.0.2.178', 'Active'),
	device('phone', '02:00:00:00:00:02', '192.0.2.11', 'Offline')
);

void test('parseRadios: both bands, their state and their names', () => {
	assert.deepEqual(parseRadios(OK_RADIOS), [
		{ band: '2G', enabled: true, ssid: 'Fixture' },
		{ band: '5G', enabled: true, ssid: 'Fixture_5G' },
	]);
});

void test('parseDevices: every entry, past the legend and the script', () => {
	assert.deepEqual(parseDevices(OK_DEVICES), [
		{ name: 'claw-fixture', mac: '02:00:00:00:00:01', ip: '192.0.2.10', status: 'Active' },
		{ name: 'unknown', mac: BRIDGE, ip: '192.0.2.178', status: 'Active' },
		{ name: 'phone', mac: '02:00:00:00:00:02', ip: '192.0.2.11', status: 'Offline' },
	]);
});

// The Wireless Controller ON, as the gateway serves it (2026-12-21, values moved to fixtures).
const MESH_RADIOS = `<table>
<tr><td><span class="col1">Wireless2G:</span>&nbsp;<span class="respass">Enabled</span></td>
         <td><span class="col1">SSID:</span>&nbsp;<span class="col2" style="word-break: break-all">Fixture</span></td>
         <td><span class="col1">Encryption:</span>&nbsp;<span id="enc11" class="col2">
WPA2
             </span></td>
		</tr>
      <tr>
         <td><span class="col1">Wireless5G:</span>&nbsp;<span class="respass">Enabled</span></td>
             <td><span class="col1">Wifi EasyMesh&trade;: </span><span class="respass">Enabled
                  </span></td>
	  </tr>
         </table>
<table><tr><td><span class="col1">Radio</span></td></tr>
<tr><td><span class="col1">Network Name (SSID):</span>&nbsp;<span class="col2">Fixture</span></td></tr></table>`;

void test('parseRadios: Wireless Controller ON — the 5 GHz row has no SSID, only EasyMesh, and broadcasts the 2G name', () => {
	assert.deepEqual(parseRadios(MESH_RADIOS), [
		{ band: '2G', enabled: true, ssid: 'Fixture' },
		{ band: '5G', enabled: true, ssid: 'Fixture', mesh: true },
	]);
	const cfg = { ...CFG, bridge: { ...CFG.bridge, ssid: 'Fixture', band: '5G' } };
	assert.deepEqual(judgeGateway({ radios: MESH_RADIOS, devices: OK_DEVICES }, cfg), []);
	// A row with neither an SSID nor EasyMesh is not a broadcast, and its row ends at its own </tr>.
	const bare = MESH_RADIOS.replace('Wifi EasyMesh&trade;', 'Something Else');
	assert.deepEqual(
		parseRadios(bare).map((r) => r.band),
		['2G']
	);
});

void test('judgeGateway: the bridge SSID broadcast and the bridge active on its address is clean', () => {
	assert.deepEqual(judgeGateway({ radios: OK_RADIOS, devices: OK_DEVICES }, CFG), []);
});

void test('judgeGateway: the 11-30 shape, both bands merged under one name, names the Wireless Controller', () => {
	const merged = radios(['Enabled', 'Fixture'], ['Enabled', 'Fixture']);
	const [p, ...rest] = judgeGateway({ radios: merged, devices: OK_DEVICES }, CFG);
	assert.equal(rest.length, 0);
	assert.equal(p.status, 'drift');
	assert.match(p.why, /no enabled radio broadcasts the bridge's SSID "Fixture_5G"/);
	assert.match(p.why, /both bands share one name, so the Wireless Controller is on/);
});

void test('judgeGateway: a bridge pinned to the merged name on 5G (12-21) — merged is clean, split strands it on 2G', () => {
	const cfg = { ...CFG, bridge: { ...CFG.bridge, ssid: 'Fixture', band: '5G' } };
	const merged = radios(['Enabled', 'Fixture'], ['Enabled', 'Fixture']);
	assert.deepEqual(judgeGateway({ radios: merged, devices: OK_DEVICES }, cfg), []);
	// Split: the name survives on 2.4 GHz only. A band-blind check passed this while the bridge sat dark.
	const [p, ...rest] = judgeGateway({ radios: OK_RADIOS, devices: OK_DEVICES }, cfg);
	assert.equal(rest.length, 0);
	assert.match(p.why, /SSID "Fixture" on 5G \(2G on "Fixture", 5G on "Fixture_5G"\)/);
	assert.match(p.why, /separate names, so the Wireless Controller is off/);
	assert.match(
		gatewayConfig({
			lan: { gateway: '192.0.2.254', bridge: { ssid: 'x', mac: BRIDGE, band: '6G' } },
		}).error,
		/lan\.bridge\.band/
	);
});

void test('judgeGateway: the right name on a disabled radio is not a broadcast', () => {
	const off = radios(['Enabled', 'Fixture'], ['Disabled', 'Fixture_5G']);
	const [p] = judgeGateway({ radios: off, devices: OK_DEVICES }, CFG);
	assert.match(p.why, /5G off "Fixture_5G"/);
	assert.match(p.why, /separate names, so the Wireless Controller is off/);
});

void test('judgeGateway: the bridge offline, missing, or off its reserved address', () => {
	const at = (status, ip = '192.0.2.178') =>
		judgeGateway(
			{ radios: OK_RADIOS, devices: devices(device('unknown', BRIDGE, ip, status)) },
			CFG
		);
	assert.match(at('Offline')[0].why, /does not see the bridge .* as active \(status Offline\)/);
	const gone = judgeGateway(
		{
			radios: OK_RADIOS,
			devices: devices(device('x', '02:00:00:00:00:01', '192.0.2.10', 'Active')),
		},
		CFG
	);
	assert.match(gone[0].why, /not listed/);
	assert.match(
		at('Active', '192.0.2.68')[0].why,
		/holds 192\.0\.2\.68, not its reserved 192\.0\.2\.178: the gateway's reservation table was reset/
	);
	// No reserved address declared: any address is fine.
	assert.deepEqual(
		judgeGateway(
			{ radios: OK_RADIOS, devices: devices(device('unknown', BRIDGE, '192.0.2.68', 'Active')) },
			{ ...CFG, bridge: { ...CFG.bridge, ip: null } }
		),
		[]
	);
});

void test('judgeGateway: I COULD NOT LOOK is unreachable, and a page that parses to nothing is drift', () => {
	const unread = judgeGateway(
		{ radios: { error: 'timeout' }, devices: { error: 'ECONNREFUSED' } },
		CFG
	);
	assert.deepEqual(
		unread.map((p) => p.status),
		['unreachable', 'unreachable']
	);
	const empty = judgeGateway({ radios: '<html>login</html>', devices: '<html>login</html>' }, CFG);
	assert.equal(empty.length, 2);
	for (const p of empty) {
		assert.equal(p.status, 'drift');
		assert.match(p.why, /parsed to no (radios|devices) — a firmware change moved its layout/);
	}
});

void test('gatewayConfig: the manifest names every value, or it is an error naming what is missing', () => {
	const lan = { gateway: '192.0.2.254', bridge: { ssid: 'Fixture_5G', mac: '02:00:00:00:00:B1' } };
	const machines = {
		'claw-fixture': { lan: { mac: '02:00:00:00:00:0A', ip: '192.0.2.10', iface: 'eth0' } },
		'claw-norecord': {},
		'claw-badrecord': { lan: { mac: 'garage', ip: '192.0.2.11' } },
	};
	assert.deepEqual(gatewayConfig({ lan, machines }), {
		gateway: '192.0.2.254',
		bridge: { ssid: 'Fixture_5G', mac: BRIDGE, ip: null, band: null },
		nodes: { 'claw-fixture': { mac: '02:00:00:00:00:0a', ip: '192.0.2.10' } },
	});
	assert.match(
		gatewayConfig({}).error,
		/lan\.gateway \(an IPv4\), lan\.bridge\.ssid, lan\.bridge\.mac/
	);
	assert.match(
		gatewayConfig({ lan: { ...lan, bridge: { ...lan.bridge, ip: 'garage' } } }).error,
		/lan\.bridge\.ip/
	);
});

const NODE = { 'claw-fixture': { mac: '02:00:00:00:00:01', ip: '192.0.2.10' } };

void test('judgeNodeAddresses: the 11-30 shape, a node active at another address, names where it went', () => {
	const moved = parseDevices(
		devices(
			device('claw-fixture', '02:00:00:00:00:01', '192.0.2.10', 'Offline'),
			device('claw-fixture', '02:00:00:00:00:01', '192.0.2.67', 'Active')
		)
	);
	const [p, ...rest] = judgeNodeAddresses(moved, NODE);
	assert.equal(rest.length, 0);
	assert.equal(p.node, 'claw-fixture');
	assert.equal(p.status, 'drift');
	assert.match(
		p.why,
		/the gateway sees claw-fixture \(02:00:00:00:00:01\) at 192\.0\.2\.67, not its recorded 192\.0\.2\.10/
	);
	assert.match(p.why, /Restore the reservations/);
});

void test("judgeNodeAddresses: another device active at a node's address is a collision", () => {
	const taken = parseDevices(
		devices(
			device('claw-fixture', '02:00:00:00:00:01', '192.0.2.10', 'Offline'),
			device('phone', '02:00:00:00:00:02', '192.0.2.10', 'Active')
		)
	);
	const [p] = judgeNodeAddresses(taken, NODE);
	assert.equal(p.node, 'claw-fixture');
	assert.match(
		p.why,
		/phone \(02:00:00:00:00:02\) is active at claw-fixture's recorded 192\.0\.2\.10/
	);
});

void test('judgeNodeAddresses: offline or unlisted is not judged — off and moved look alike there', () => {
	const off = parseDevices(
		devices(device('claw-fixture', '02:00:00:00:00:01', '192.0.2.10', 'Offline'))
	);
	assert.deepEqual(judgeNodeAddresses(off, NODE), []);
	assert.deepEqual(judgeNodeAddresses(parseDevices(OK_DEVICES), {}), []);
	// An Offline stranger on the address is stale, not a collision.
	const stale = parseDevices(
		devices(
			device('claw-fixture', '02:00:00:00:00:01', '192.0.2.10', 'Active'),
			device('phone', '02:00:00:00:00:02', '192.0.2.10', 'Offline')
		)
	);
	assert.deepEqual(judgeNodeAddresses(stale, NODE), []);
});

void test('judgeGateway: carries node findings beside the bridge ones, and none from an unparsed page', () => {
	const moved = devices(
		device('claw-fixture', '02:00:00:00:00:01', '192.0.2.67', 'Active'),
		device('unknown', BRIDGE, '192.0.2.178', 'Active')
	);
	const out = judgeGateway({ radios: OK_RADIOS, devices: moved }, CFG);
	assert.deepEqual(
		out.map((p) => p.node),
		['claw-fixture']
	);
	const empty = judgeGateway({ radios: OK_RADIOS, devices: '<html>login</html>' }, CFG);
	assert.equal(empty.length, 1);
	assert.equal(empty[0].node, undefined);
});
