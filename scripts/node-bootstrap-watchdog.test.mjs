/**
 * node-bootstrap.sh's watchdog drop-in, EXECUTED against a fake sysfs: the
 * daemon is pointed at the CPU package sensor by type at every start, whatever
 * index that zone has this boot (claw-8 watched its Wi-Fi chip until
 * 2026-12-29 because the index was saved once, at set-up).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'node-bootstrap.sh');

/** The drop-in as systemd would run it: its one command, `$$` and `%%` unescaped. */
function startCommand() {
	const r = spawnSync('bash', ['-c', '. "$0"; watchdog_sensor_dropin', SCRIPT], {
		encoding: 'utf8',
		env: { ...process.env, NODE_BOOTSTRAP_SOURCE_ONLY: '1' },
	});
	assert.equal(r.status, 0, r.stderr);
	const m = /^\[Service\]\nExecStartPre=-\/bin\/sh -c '([^'\n]*)'\n$/.exec(r.stdout);
	assert.ok(m, r.stdout);
	return m[1].replaceAll('$$', '$').replaceAll('%%', '%');
}

/** watchdog.conf after one start on a node whose zones have these types, in index order. */
function confAfterStart(zones, conf) {
	const root = mkdtempSync(join(tmpdir(), 'wd-sensor-'));
	try {
		const sys = join(root, 'thermal');
		zones.forEach((type, i) => {
			mkdirSync(join(sys, `thermal_zone${i}`), { recursive: true });
			writeFileSync(join(sys, `thermal_zone${i}`, 'type'), `${type}\n`);
		});
		const file = join(root, 'watchdog.conf');
		writeFileSync(file, conf);
		const cmd = startCommand()
			.replaceAll('/sys/class/thermal', sys)
			.replaceAll('/etc/watchdog.conf', file);
		const r = spawnSync('sh', ['-c', cmd], { encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
		return readFileSync(file, 'utf8').replaceAll(sys, '/sys/class/thermal');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test('a start replaces a stale zone index with the CPU package zone of this boot', () => {
	const stale = 'interval = 5\ntemperature-sensor = /sys/class/thermal/thermal_zone2/temp\n';
	const fixed = 'interval = 5\ntemperature-sensor = /sys/class/thermal/thermal_zone1/temp\n';
	const zones = ['pch_cannonlake', 'x86_pkg_temp', 'iwlwifi_1'];
	assert.equal(confAfterStart(zones, stale), fixed);
	assert.equal(confAfterStart(zones, fixed), fixed, 'a second start changes nothing');
});

test('a node with no CPU package zone gets no sensor line, never another zone', () => {
	const stale = 'interval = 5\ntemperature-sensor = /sys/class/thermal/thermal_zone0/temp\n';
	assert.equal(confAfterStart(['acpitz'], stale), 'interval = 5\n');
	assert.equal(confAfterStart([], stale), 'interval = 5\n');
});
