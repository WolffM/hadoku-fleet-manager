/**
 * lan-pin: the deny list, the managed block, the probe parse and the judgement.
 *
 * Probe fixtures are the 2026-11-30 shapes captured from claw-6 (dhcpcd) and
 * claw-8 (NetworkManager) with addresses moved to RFC 5737 ranges: the gateway
 * is 192.0.2.254, the bridge's factory subnet 198.51.100.0/24.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
	BLOCK_BEGIN,
	denyList,
	inCidr,
	judgeProbe,
	lanTarget,
	locateBlock,
	parseProbe,
	probeScript,
	renderDhcpcdBlock,
} from './lan-pin-judge.mjs';
import { repairScript } from './lan-pin.mjs';
import { watchdogHash } from './tailscale-watchdog.mjs';
import { tempDir } from './test-tmpdir.mjs';

const DENY = ['198.51.100.0/24'];
const CLEAN = { drift: [], findings: [], repair: { dhcp: false, watchdog: false } };
const WD_OK = [`TSWD ${watchdogHash()}`, 'TSWD-TIMER active'];
const TARGET = { iface: 'enp3s0', ip: '192.0.2.151' };
const STOCK_CONF = [
	'hostname',
	'duid',
	'persistent',
	'option domain_name_servers, domain_name, domain_search',
	'require dhcp_server_identifier',
	'slaac private',
	'',
].join('\n');

const dhcpcdProbe = ({
	client = 'dhcpcd',
	server = '192.0.2.254',
	conf = STOCK_CONF,
	addr = '192.0.2.151/24',
	wd = WD_OK,
} = {}) =>
	[
		'BEGIN lan-pin',
		`ADDR ${addr}`,
		`CLIENT ${client}`,
		client === 'none' ? 'CLIENT-WHY dhcpcd is not running' : `SERVER ${server}`,
		`CONF-B64 ${Buffer.from(conf).toString('base64')}`,
		...wd,
		'END lan-pin',
	].join('\n');

const nmProbe = (reject = '', wd = WD_OK) =>
	[
		'BEGIN lan-pin',
		'ADDR 192.0.2.93/24',
		'CLIENT nm',
		'NM-CONNECTION fleet-wired',
		`NM-REJECT ${reject}`,
		'SERVER 192.0.2.254',
		...wd,
		'END lan-pin',
	].join('\n');

test('inCidr: inside, outside, a bare host, and garbage', () => {
	assert.equal(inCidr('198.51.100.1', '198.51.100.0/24'), true);
	assert.equal(inCidr('192.0.2.254', '198.51.100.0/24'), false);
	assert.equal(inCidr('198.51.100.7', '198.51.100.7'), true);
	assert.equal(inCidr('not-an-ip', '198.51.100.0/24'), false);
	assert.equal(inCidr('198.51.100.1', '198.51.100.0/33'), false);
});

test('denyList refuses a manifest with nothing to deny, and a malformed entry', () => {
	assert.throws(() => denyList({}), /declares no lan\.denyDhcpServers/);
	assert.throws(() => denyList({ lan: { denyDhcpServers: [] } }), /declares no/);
	assert.throws(() => denyList({ lan: { denyDhcpServers: ['198.51.100.0/40'] } }), /not an IPv4/);
	assert.deepEqual(denyList({ lan: { denyDhcpServers: DENY } }), DENY);
});

test('lanTarget: a node with no lan record, a bad ip, a hostile iface', () => {
	assert.match(lanTarget('claw-x', {}).error, /no machines\[\]\.lan/);
	assert.match(lanTarget('claw-x', { lan: { ip: 'x', iface: 'eth0' } }).error, /not an IPv4/);
	assert.match(
		lanTarget('claw-x', { lan: { ip: '192.0.2.1', iface: 'eth0;reboot' } }).error,
		/not an interface/
	);
	assert.deepEqual(lanTarget('claw-x', { lan: { ip: '192.0.2.1', iface: 'eth0', mac: 'x' } }), {
		ip: '192.0.2.1',
		iface: 'eth0',
	});
	assert.throws(() => probeScript('eth0;reboot'), /refusing/);
});

test('the managed block: global blacklist BEFORE the interface line, request inside it', () => {
	const b = renderDhcpcdBlock(TARGET, DENY).split('\n');
	assert.ok(b[0].startsWith(BLOCK_BEGIN));
	const bl = b.indexOf('blacklist 198.51.100.0/24');
	const ifc = b.indexOf('interface enp3s0');
	assert.ok(bl > 0 && ifc > bl, 'blacklist must be global, ahead of the interface scope');
	const ll = b.indexOf('noipv4ll');
	assert.ok(
		ll > 0 && ll < ifc,
		'noipv4ll must be global too (12-21: link-local hangs a tailscale login)'
	);
	assert.equal(b[ifc + 1], 'request 192.0.2.151');
	assert.equal(b.at(-1), '', 'newline-terminated');
});

test('the 11-30 shape: stock conf, live dhcpcd, lease from the gateway — drift, no finding', () => {
	const p = parseProbe(dhcpcdProbe());
	assert.equal(p.ok, true);
	assert.equal(p.client, 'dhcpcd');
	assert.equal(p.addr, '192.0.2.151');
	const j = judgeProbe(p, TARGET, DENY);
	assert.deepEqual(j.findings, []);
	assert.equal(j.drift.length, 1);
	assert.match(j.drift[0], /no managed block/);
});

test('converged: the rendered block last in the conf judges clean', () => {
	const conf = STOCK_CONF + renderDhcpcdBlock(TARGET, DENY);
	assert.deepEqual(judgeProbe(parseProbe(dhcpcdProbe({ conf })), TARGET, DENY), CLEAN);
});

test('settings after the block are drift (they fall into its interface scope); comments are not', () => {
	const block = renderDhcpcdBlock(TARGET, DENY);
	assert.deepEqual(locateBlock(STOCK_CONF + block + '# a note\n').trailing, false);
	const j = judgeProbe(
		parseProbe(dhcpcdProbe({ conf: STOCK_CONF + block + 'nohook resolv.conf\n' })),
		TARGET,
		DENY
	);
	assert.match(j.drift[0], /after the managed block/);
});

test('an interface stanza before the block cannot be repaired by appending — a hand finding', () => {
	const conf = STOCK_CONF + 'interface wlan0\nssid home\n';
	const j = judgeProbe(parseProbe(dhcpcdProbe({ conf })), TARGET, DENY);
	assert.deepEqual(j.drift, []);
	assert.match(j.findings[0], /stanza\(s\) before the managed block/);
});

test('OBSERVED: no client running is a finding even with a perfect conf (the 11-30 hand-recovery hole)', () => {
	const conf = STOCK_CONF + renderDhcpcdBlock(TARGET, DENY);
	const j = judgeProbe(parseProbe(dhcpcdProbe({ client: 'none', conf })), TARGET, DENY);
	assert.deepEqual(j.drift, []);
	assert.match(j.findings[0], /no DHCP client is running on enp3s0 \(dhcpcd is not running\)/);
});

test('OBSERVED: a lease from a denied server is a finding even with a perfect conf', () => {
	const conf = STOCK_CONF + renderDhcpcdBlock(TARGET, DENY);
	const j = judgeProbe(parseProbe(dhcpcdProbe({ conf, server: '198.51.100.1' })), TARGET, DENY);
	assert.match(j.findings[0], /lease from 198\.51\.100\.1, inside denied 198\.51\.100\.0\/24/);
});

test('NetworkManager: drift until the connection rejects every denied range', () => {
	const t = { iface: 'eno2', ip: '192.0.2.93' };
	const p = parseProbe(nmProbe());
	assert.equal(p.client, 'nm');
	assert.deepEqual(p.reject, []);
	assert.match(
		judgeProbe(p, t, DENY).drift[0],
		/"fleet-wired" does not reject DHCP from 198\.51\.100\.0\/24/
	);
	assert.deepEqual(judgeProbe(parseProbe(nmProbe('198.51.100.0/24')), t, DENY), CLEAN);
	assert.match(
		repairScript(p, t, DENY),
		/nmcli con modify 'fleet-wired' ipv4\.dhcp-reject-servers '198\.51\.100\.0\/24'/
	);
});

test('could not look: a cut-off probe, an unreadable conf, no client line', () => {
	assert.match(parseProbe('BEGIN lan-pin\nADDR x').error, /before its end marker/);
	assert.match(
		parseProbe(dhcpcdProbe().replace(/CONF-B64 .*/, 'CONF-B64 UNREADABLE')).error,
		/could not be read/
	);
	assert.match(parseProbe('BEGIN lan-pin\nEND lan-pin').error, /named no DHCP client/);
});

test('the dhcpcd repair, run for real against a scratch conf: idempotent, block last, original kept', () => {
	const dir = tempDir('lan-pin-');
	const conf = join(dir, 'dhcpcd.conf');
	const bin = join(dir, 'bin');
	execFileSync('mkdir', ['-p', bin]);
	// `sudo -n X` runs X; the dhcpcd stub answers -U as a live daemon and records -n.
	writeFileSync(join(bin, 'sudo'), '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n', {
		mode: 0o755,
	});
	writeFileSync(
		join(bin, 'install'),
		`#!/bin/sh\nfor a; do last=$a; done\nsrc=$(eval echo \\$$(($#-1)))\ncp "$src" "$last"\n`,
		{ mode: 0o755 }
	);
	writeFileSync(
		join(dir, 'dhcpcd'),
		`#!/bin/sh\ncase "$1" in -U) echo ip_address=192.0.2.151;; -n) echo "$2" >> ${dir}/reloaded;; esac\n`,
		{ mode: 0o755 }
	);
	writeFileSync(conf, STOCK_CONF + 'nohook resolv.conf\n');
	const p = parseProbe(dhcpcdProbe());
	const script = repairScript(p, TARGET, DENY)
		.replaceAll('/etc/dhcpcd.conf', conf)
		.replaceAll('/usr/sbin/dhcpcd', join(dir, 'dhcpcd'));
	const run = () =>
		execFileSync('bash', ['-c', script], {
			env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
		}).toString();
	assert.match(run(), /RELOADED[\s\S]*REPAIRED/);
	const once = readFileSync(conf, 'utf8');
	assert.match(
		once,
		/nohook resolv\.conf\n# BEGIN fleet lan-pin/,
		'existing settings stay ahead of the block'
	);
	assert.ok(once.endsWith(renderDhcpcdBlock(TARGET, DENY)));
	run();
	assert.equal(readFileSync(conf, 'utf8'), once, 'a second run changes nothing');
	assert.equal(readFileSync(`${conf}.pre-lan-pin`, 'utf8'), STOCK_CONF + 'nohook resolv.conf\n');
	assert.equal(readFileSync(join(dir, 'reloaded'), 'utf8'), 'enp3s0\nenp3s0\n');
	assert.deepEqual(judgeProbe(parseProbe(dhcpcdProbe({ conf: once })), TARGET, DENY), CLEAN);
});

test('the watchdog facet: missing, stale, timer down, never probed — each is drift that names only the watchdog half', () => {
	const conf = STOCK_CONF + renderDhcpcdBlock(TARGET, DENY);
	const missing = judgeProbe(
		parseProbe(dhcpcdProbe({ conf, wd: ['TSWD MISSING', 'TSWD-TIMER inactive'] })),
		TARGET,
		DENY
	);
	assert.deepEqual(missing.findings, []);
	assert.match(missing.drift[0], /fleet-tailscale-watchdog is not installed/);
	assert.deepEqual(missing.repair, { dhcp: false, watchdog: true });
	const stale = judgeProbe(
		parseProbe(dhcpcdProbe({ conf, wd: ['TSWD 00ff', 'TSWD-TIMER failed'] })),
		TARGET,
		DENY
	);
	assert.equal(stale.drift.length, 2);
	assert.match(stale.drift[0], /differs from this release's/);
	assert.match(stale.drift[1], /timer is failed/);
	const old = judgeProbe(parseProbe(dhcpcdProbe({ conf, wd: [] })), TARGET, DENY);
	assert.match(old.drift[0], /was not probed/, 'a probe that never asked is drift, not a pass');
	const both = judgeProbe(
		parseProbe(dhcpcdProbe({ wd: ['TSWD MISSING', 'TSWD-TIMER inactive'] })),
		TARGET,
		DENY
	);
	assert.deepEqual(both.repair, { dhcp: true, watchdog: true });
});

test('a watchdog-only repair installs the watchdog and leaves the DHCP client alone', () => {
	const p = parseProbe(dhcpcdProbe());
	const only = repairScript(p, TARGET, DENY, { dhcp: false, watchdog: true });
	assert.match(only, /WATCHDOG-INSTALLED[\s\S]*REPAIRED/);
	assert.doesNotMatch(only, /dhcpcd/);
	assert.doesNotMatch(
		repairScript(p, TARGET, DENY),
		/WATCHDOG-INSTALLED/,
		'the default is the DHCP half alone'
	);
	const nm = repairScript(parseProbe(nmProbe()), { iface: 'eno2', ip: '192.0.2.93' }, DENY, {
		dhcp: true,
		watchdog: true,
	});
	assert.match(nm, /nmcli con modify[\s\S]*WATCHDOG-INSTALLED[\s\S]*REPAIRED/);
});

test('the probe asks for the watchdog on every client path', () => {
	const script = probeScript('enp3s0');
	assert.match(script, /TSWD/);
	assert.ok(script.indexOf('TSWD') < script.indexOf('echo "END lan-pin"'));
});
