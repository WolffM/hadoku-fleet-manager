import { test } from 'node:test';
import assert from 'node:assert/strict';

import { snapshotKey, watchdogFindings } from './doctor-findings-watchdog.mjs';

// claw-4's `$health` record of 2026-12-14 12:00Z, the facets this check reads,
// as recorded (fleet-manager#297). The node was running CI when doctor read
// the watched zone (69 °C); the thermal probe's snapshot holds every sensor at
// idle and under load.
const IDLE = {
	'zone.0.acpitz': 28,
	'zone.1.acpitz': 30,
	'zone.2.pch_skylake': 42,
	'zone.3.x86_pkg_temp': 28,
	'hwmon.3.coretemp.Package_id_0': 29,
};
const LOAD = {
	'zone.0.acpitz': 28,
	'zone.1.acpitz': 30,
	'zone.2.pch_skylake': 43,
	'zone.3.x86_pkg_temp': 68,
	'hwmon.3.coretemp.Package_id_0': 68,
};
const claw4 = (watchdog = {}, thermal = {}) => ({
	node: 'claw-4',
	thermal: {
		sensor: 'hwmon.3.coretemp.Package_id_0',
		idleC: 29,
		loadC: 68,
		idleSensors: IDLE,
		loadSensors: LOAD,
		...thermal,
	},
	watchdog: {
		active: 'active',
		enabled: 'enabled',
		keepalive: 'inactive',
		loadTrigger: 'none',
		sensorPath: '/sys/class/thermal/thermal_zone3/temp',
		sensorC: 69,
		...watchdog,
	},
});

test('claw-4 12-14: the package zone read hot at a busy moment is not a wrong sensor', () => {
	assert.deepEqual(watchdogFindings(claw4()), []);
});

test('a zone that agrees at idle but not under load is the wrong sensor, BLOCKING', () => {
	const [fd, ...rest] = watchdogFindings(
		claw4({ sensorPath: '/sys/class/thermal/thermal_zone1/temp', sensorC: 30 })
	);
	assert.equal(rest.length, 0);
	assert.equal(fd.class, 'blocking');
	assert.equal(fd.status, 'wrong-sensor');
	assert.match(fd.why, /zone\.1\.acpitz/);
	assert.match(fd.why, /30 °C load while the die read 68 °C/);
	assert.doesNotMatch(fd.why, /idle/, 'idle agreed (30 vs 29) and is not named as a disagreement');
	assert.deepEqual(fd.readings, {
		idle: { sensorC: 30, dieC: 29 },
		load: { sensorC: 30, dieC: 68 },
	});
});

test('with no load reading, an idle disagreement alone still blocks', () => {
	const [fd] = watchdogFindings(
		claw4(
			{ sensorPath: '/sys/class/thermal/thermal_zone2/temp' },
			{ idleC: 20, loadC: null, loadSensors: null }
		)
	);
	assert.equal(fd.status, 'wrong-sensor');
	assert.match(fd.why, /42 °C idle while the die read 20 °C/);
});

test('a watched path the snapshot does not hold is unjudged, ADVISORY, never a silent pass', () => {
	for (const sensorPath of [
		'/sys/class/hwmon/hwmon3/temp1_input',
		'/sys/class/thermal/thermal_zone9/temp',
	]) {
		const [fd, ...rest] = watchdogFindings(claw4({ sensorPath }));
		assert.equal(rest.length, 0, sensorPath);
		assert.equal(fd.class, 'advisory', sensorPath);
		assert.equal(fd.status, 'sensor-unjudged', sensorPath);
		assert.match(fd.why, /could not be judged/);
	}
});

test('a zone in the snapshot with no die reading beside it is unjudged too', () => {
	const [fd] = watchdogFindings(claw4({}, { idleC: null, loadC: null }));
	assert.equal(fd.status, 'sensor-unjudged');
	assert.match(fd.why, /zone\.3\.x86_pkg_temp/);
});

test('snapshotKey: thermal_zone1 is zone.1.*, never zone.10.*', () => {
	const sensors = { 'zone.10.x86_pkg_temp': 50, 'zone.1.acpitz': 30 };
	assert.equal(snapshotKey('/sys/class/thermal/thermal_zone1/temp', sensors), 'zone.1.acpitz');
	assert.equal(
		snapshotKey('/sys/class/thermal/thermal_zone10/temp', sensors),
		'zone.10.x86_pkg_temp'
	);
	assert.equal(snapshotKey('/sys/class/hwmon/hwmon1/temp1_input', sensors), null);
	assert.equal(snapshotKey('/sys/class/thermal/thermal_zone1/temp', null), null);
});

test('a max-temperature in millidegrees is a limit no CPU reaches, ADVISORY; whole degrees are no finding', () => {
	const [fd, ...rest] = watchdogFindings(claw4({ maxTemp: 95000 }));
	assert.equal(rest.length, 0);
	assert.equal(fd.class, 'advisory');
	assert.equal(fd.status, 'limit-unreachable');
	assert.match(fd.why, /95000/);
	assert.deepEqual(watchdogFindings(claw4({ maxTemp: 95 })), []);
	assert.deepEqual(
		watchdogFindings(claw4({ maxTemp: null })),
		[],
		'unset is the daemon default, 90'
	);
	assert.deepEqual(
		watchdogFindings(claw4({ maxTemp: 95000, sensorPath: null })),
		[],
		'no sensor line: no temperature check to judge'
	);
});
