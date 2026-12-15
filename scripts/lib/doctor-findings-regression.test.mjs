/**
 * The recorded fleet's thermal verdicts, pinned.
 *
 * Split out of `doctor-findings.test.mjs` (wave 5s lane B) to bring that
 * file under the 1,000-line test ceiling — a whole-block move, the fixture
 * and its test unchanged from where they lived there. The non-threshold
 * classification tests live in `doctor-findings-classification.test.mjs`;
 * the threshold mutation tests live in `doctor-findings-thresholds.test.mjs`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { doctorFindings } from './doctor-findings.mjs';
import { ADVISORY, BLOCKING } from './preflight.mjs';
import { NOW, find } from './doctor-fixtures.mjs';

/**
 * The `thermal` blocks of every recorded `$health`, verbatim out of
 * `<stateDir>/health.json` (claw-1/2/3/5/6/hokon recorded 2026-09-10, claw-4
 * 09-19, claw-8 09-21, claw-9 09-22) — the rewrite's "every other node's
 * verdict unchanged" claim, stated as a pin instead of a promise. The expected
 * map below is what the PRE-tracking rule produced on these same records; the
 * tracking rule must reproduce every one of them, with the single documented
 * exception of claw-5's status TEXT (same BLOCKING class, now saying honestly
 * that tracking cannot be judged).
 */
const RECORDED_THERMAL = {
	'claw-1': {
		sensor: 'hwmon.3.coretemp.Package_id_0',
		idleC: 61,
		loadC: 97,
		riseC: 36,
		loadSeconds: 60,
		loadWorkers: 8,
		idleSensors: {
			'hwmon.0.acpitz.temp1': 28,
			'hwmon.0.acpitz.temp2': 30,
			'hwmon.0.acpitz.temp3': 60,
			'hwmon.3.coretemp.Core_0': 56,
			'hwmon.3.coretemp.Core_1': 56,
			'hwmon.3.coretemp.Core_2': 54,
			'hwmon.3.coretemp.Core_3': 50,
			'hwmon.3.coretemp.Package_id_0': 61,
			'zone.0.acpitz': 28,
			'zone.1.acpitz': 30,
			'zone.2.acpitz': 60,
			'zone.3.x86_pkg_temp': 61,
		},
		loadSensors: {
			'hwmon.0.acpitz.temp1': 28,
			'hwmon.0.acpitz.temp2': 30,
			'hwmon.0.acpitz.temp3': 98,
			'hwmon.3.coretemp.Core_0': 98,
			'hwmon.3.coretemp.Core_1': 92,
			'hwmon.3.coretemp.Core_2': 88,
			'hwmon.3.coretemp.Core_3': 80,
			'hwmon.3.coretemp.Package_id_0': 97,
			'zone.0.acpitz': 28,
			'zone.1.acpitz': 30,
			'zone.2.acpitz': 98,
			'zone.3.x86_pkg_temp': 98,
		},
	},
	'claw-2': {
		sensor: 'hwmon.4.coretemp.Package_id_0',
		idleC: 37,
		loadC: 67,
		riseC: 30,
		loadSeconds: 60,
		loadWorkers: 8,
		idleSensors: {
			'hwmon.1.nvme.Composite': 36,
			'hwmon.1.nvme.Sensor_1': 39,
			'hwmon.2.pch_skylake.temp1': 32,
			'hwmon.4.coretemp.Core_0': 37,
			'hwmon.4.coretemp.Core_1': 36,
			'hwmon.4.coretemp.Core_2': 36,
			'hwmon.4.coretemp.Core_3': 37,
			'hwmon.4.coretemp.Package_id_0': 37,
			'zone.0.pch_skylake': 33,
			'zone.1.GEN1': 35,
			'zone.3.GEN2': 35,
			'zone.4.GEN5': 35,
			'zone.5.GEN7': 33,
			'zone.6.B0D4': 37,
			'zone.7.x86_pkg_temp': 37,
		},
		loadSensors: {
			'hwmon.1.nvme.Composite': 41,
			'hwmon.1.nvme.Sensor_1': 41,
			'hwmon.2.pch_skylake.temp1': 49,
			'hwmon.4.coretemp.Core_0': 67,
			'hwmon.4.coretemp.Core_1': 65,
			'hwmon.4.coretemp.Core_2': 67,
			'hwmon.4.coretemp.Core_3': 65,
			'hwmon.4.coretemp.Package_id_0': 67,
			'zone.0.pch_skylake': 49,
			'zone.1.GEN1': 37,
			'zone.3.GEN2': 41,
			'zone.4.GEN5': 42,
			'zone.5.GEN7': 36,
			'zone.6.B0D4': 68,
			'zone.7.x86_pkg_temp': 68,
		},
	},
	'claw-3': {
		sensor: 'hwmon.6.coretemp.Package_id_0',
		idleC: 45,
		loadC: 95,
		riseC: 50,
		loadSeconds: 60,
		loadWorkers: 4,
		idleSensors: {
			'hwmon.1.acpitz.temp1': 40,
			'hwmon.1.acpitz.temp2': 0,
			'hwmon.1.acpitz.temp3': 33,
			'hwmon.1.acpitz.temp4': 37,
			'hwmon.1.acpitz.temp5': 35,
			'hwmon.1.acpitz.temp6': 30,
			'hwmon.1.acpitz.temp7': 33,
			'hwmon.4.nvme.Composite': 38,
			'hwmon.4.nvme.Sensor_1': 38,
			'hwmon.5.pch_skylake.temp1': 38,
			'hwmon.6.coretemp.Core_0': 45,
			'hwmon.6.coretemp.Core_1': 46,
			'hwmon.6.coretemp.Package_id_0': 45,
			'zone.0.acpitz': 40,
			'zone.1.acpitz': 0,
			'zone.2.acpitz': 33,
			'zone.3.acpitz': 37,
			'zone.4.acpitz': 35,
			'zone.5.acpitz': 30,
			'zone.6.acpitz': 33,
			'zone.7.pch_skylake': 38,
			'zone.8.x86_pkg_temp': 44,
		},
		loadSensors: {
			'hwmon.1.acpitz.temp1': 95,
			'hwmon.1.acpitz.temp3': 34,
			'hwmon.1.acpitz.temp4': 43,
			'hwmon.1.acpitz.temp5': 35,
			'hwmon.1.acpitz.temp6': 30,
			'hwmon.1.acpitz.temp7': 33,
			'hwmon.4.nvme.Composite': 40,
			'hwmon.4.nvme.Sensor_1': 40,
			'hwmon.5.pch_skylake.temp1': 60,
			'hwmon.6.coretemp.Core_0': 95,
			'hwmon.6.coretemp.Core_1': 94,
			'hwmon.6.coretemp.Package_id_0': 95,
			'zone.0.acpitz': 95,
			'zone.2.acpitz': 34,
			'zone.3.acpitz': 43,
			'zone.4.acpitz': 35,
			'zone.5.acpitz': 30,
			'zone.6.acpitz': 33,
			'zone.7.pch_skylake': 60,
			'zone.8.x86_pkg_temp': 95,
		},
	},
	'claw-4': {
		sensor: 'hwmon.3.coretemp.Package_id_0',
		idleC: 33,
		loadC: 73,
		riseC: 40,
		loadSeconds: 60,
		loadWorkers: 8,
		idleSensors: {
			'hwmon.0.acpitz.temp1': 28,
			'hwmon.0.acpitz.temp2': 30,
			'hwmon.1.pch_skylake.temp1': 46,
			'hwmon.2.dell_smm.CPU': 32,
			'hwmon.3.coretemp.Core_0': 29,
			'hwmon.3.coretemp.Core_1': 29,
			'hwmon.3.coretemp.Core_2': 28,
			'hwmon.3.coretemp.Core_3': 29,
			'hwmon.3.coretemp.Package_id_0': 33,
			'hwmon.4.nouveau.temp1': 44,
			'zone.0.acpitz': 28,
			'zone.1.acpitz': 30,
			'zone.2.pch_skylake': 46,
			'zone.3.x86_pkg_temp': 33,
		},
		loadSensors: {
			'hwmon.0.acpitz.temp1': 28,
			'hwmon.0.acpitz.temp2': 30,
			'hwmon.1.pch_skylake.temp1': 46,
			'hwmon.2.dell_smm.CPU': 73,
			'hwmon.3.coretemp.Core_0': 73,
			'hwmon.3.coretemp.Core_1': 73,
			'hwmon.3.coretemp.Core_2': 70,
			'hwmon.3.coretemp.Core_3': 71,
			'hwmon.3.coretemp.Package_id_0': 73,
			'hwmon.4.nouveau.temp1': 45,
			'zone.0.acpitz': 28,
			'zone.1.acpitz': 30,
			'zone.2.pch_skylake': 46,
			'zone.3.x86_pkg_temp': 73,
		},
	},
	'claw-5': {
		sensor: 'hwmon.1.k10temp.temp1',
		idleC: 19,
		loadC: 24,
		riseC: 5,
		loadSeconds: 60,
		loadWorkers: 8,
		idleSensors: { 'hwmon.1.k10temp.temp1': 19, 'hwmon.2.nouveau.temp1': 39 },
		loadSensors: { 'hwmon.1.k10temp.temp1': 24, 'hwmon.2.nouveau.temp1': 39 },
	},
	'claw-6': {
		sensor: 'hwmon.2.coretemp.Package_id_0',
		idleC: 32,
		loadC: 60,
		riseC: 28,
		loadSeconds: 60,
		loadWorkers: 4,
		idleSensors: {
			'hwmon.0.acpitz.temp1': 28,
			'hwmon.0.acpitz.temp2': 30,
			'hwmon.2.coretemp.Core_0': 30,
			'hwmon.2.coretemp.Core_1': 30,
			'hwmon.2.coretemp.Core_2': 28,
			'hwmon.2.coretemp.Core_3': 29,
			'hwmon.2.coretemp.Package_id_0': 32,
			'zone.0.acpitz': 28,
			'zone.1.acpitz': 30,
			'zone.2.x86_pkg_temp': 32,
		},
		loadSensors: {
			'hwmon.0.acpitz.temp1': 28,
			'hwmon.0.acpitz.temp2': 30,
			'hwmon.2.coretemp.Core_0': 60,
			'hwmon.2.coretemp.Core_1': 61,
			'hwmon.2.coretemp.Core_2': 55,
			'hwmon.2.coretemp.Core_3': 59,
			'hwmon.2.coretemp.Package_id_0': 60,
			'zone.0.acpitz': 28,
			'zone.1.acpitz': 30,
			'zone.2.x86_pkg_temp': 60,
		},
	},
	'claw-8': {
		sensor: 'hwmon.3.coretemp.Package_id_0',
		idleC: 32,
		loadC: 68,
		riseC: 36,
		loadSeconds: 60,
		loadWorkers: 8,
		idleSensors: {
			'hwmon.0.nvme.Composite': 35,
			'hwmon.0.nvme.Sensor_1': 35,
			'hwmon.0.nvme.Sensor_2': 43,
			'hwmon.1.nct6791.AUXTIN0': 23,
			'hwmon.1.nct6791.AUXTIN1': 103,
			'hwmon.1.nct6791.AUXTIN2': 27,
			'hwmon.1.nct6791.AUXTIN3': 23,
			'hwmon.1.nct6791.CPUTIN': 30,
			'hwmon.1.nct6791.PCH_CHIP_CPU_MAX_TEMP': 0,
			'hwmon.1.nct6791.PCH_CHIP_TEMP': 0,
			'hwmon.1.nct6791.PCH_CPU_TEMP': 0,
			'hwmon.1.nct6791.PCH_DIM0_TEMP': 0,
			'hwmon.1.nct6791.PCH_MCH_TEMP': 0,
			'hwmon.1.nct6791.PECI_Agent_0': 32,
			'hwmon.1.nct6791.SYSTIN': 30,
			'hwmon.2.pch_cannonlake.temp1': 44,
			'hwmon.3.coretemp.Core_0': 31,
			'hwmon.3.coretemp.Core_1': 30,
			'hwmon.3.coretemp.Core_2': 30,
			'hwmon.3.coretemp.Core_3': 32,
			'hwmon.3.coretemp.Core_4': 31,
			'hwmon.3.coretemp.Core_5': 32,
			'hwmon.3.coretemp.Core_6': 31,
			'hwmon.3.coretemp.Core_7': 30,
			'hwmon.3.coretemp.Package_id_0': 32,
			'hwmon.4.iwlwifi_1.temp1': 42,
			'zone.0.pch_cannonlake': 44,
			'zone.1.iwlwifi_1': 42,
			'zone.2.x86_pkg_temp': 40,
		},
		loadSensors: {
			'hwmon.0.nvme.Composite': 35,
			'hwmon.0.nvme.Sensor_1': 35,
			'hwmon.0.nvme.Sensor_2': 43,
			'hwmon.1.nct6791.AUXTIN0': 23,
			'hwmon.1.nct6791.AUXTIN1': 103,
			'hwmon.1.nct6791.AUXTIN2': 27,
			'hwmon.1.nct6791.AUXTIN3': 23,
			'hwmon.1.nct6791.CPUTIN': 38,
			'hwmon.1.nct6791.PECI_Agent_0': 68,
			'hwmon.1.nct6791.SYSTIN': 30,
			'hwmon.2.pch_cannonlake.temp1': 45,
			'hwmon.3.coretemp.Core_0': 66,
			'hwmon.3.coretemp.Core_1': 63,
			'hwmon.3.coretemp.Core_2': 68,
			'hwmon.3.coretemp.Core_3': 67,
			'hwmon.3.coretemp.Core_4': 68,
			'hwmon.3.coretemp.Core_5': 67,
			'hwmon.3.coretemp.Core_6': 65,
			'hwmon.3.coretemp.Core_7': 63,
			'hwmon.3.coretemp.Package_id_0': 68,
			'hwmon.4.iwlwifi_1.temp1': 42,
			'zone.0.pch_cannonlake': 45,
			'zone.1.iwlwifi_1': 42,
			'zone.2.x86_pkg_temp': 68,
		},
	},
	'claw-9': {
		sensor: 'hwmon.1.coretemp.Package_id_0',
		idleC: 40,
		loadC: 48,
		riseC: 8,
		loadSeconds: 60,
		loadWorkers: 12,
		idleSensors: {
			'hwmon.1.coretemp.Core_0': 34,
			'hwmon.1.coretemp.Core_1': 33,
			'hwmon.1.coretemp.Core_2': 34,
			'hwmon.1.coretemp.Core_3': 31,
			'hwmon.1.coretemp.Core_4': 34,
			'hwmon.1.coretemp.Core_5': 36,
			'hwmon.1.coretemp.Package_id_0': 40,
			'zone.0.x86_pkg_temp': 40,
		},
		loadSensors: {
			'hwmon.1.coretemp.Core_0': 45,
			'hwmon.1.coretemp.Core_1': 42,
			'hwmon.1.coretemp.Core_2': 47,
			'hwmon.1.coretemp.Core_3': 40,
			'hwmon.1.coretemp.Core_4': 47,
			'hwmon.1.coretemp.Core_5': 47,
			'hwmon.1.coretemp.Package_id_0': 48,
			'zone.0.x86_pkg_temp': 48,
		},
	},
	hokon: {
		sensor: 'hwmon.5.k10temp.Tccd1',
		idleC: 88,
		loadC: 99,
		riseC: 11,
		loadSeconds: 60,
		loadWorkers: 12,
		idleSensors: {
			'hwmon.0.nvme.Composite': 44,
			'hwmon.0.nvme.Sensor_1': 49,
			'hwmon.0.nvme.Sensor_2': 44,
			'hwmon.1.nvme.Composite': 46,
			'hwmon.2.nvme.Composite': 48,
			'hwmon.3.nvme.Composite': 52,
			'hwmon.3.nvme.Sensor_1': 56,
			'hwmon.3.nvme.Sensor_2': 52,
			'hwmon.4.amdgpu.edge': 45,
			'hwmon.5.k10temp.Tccd1': 88,
			'hwmon.5.k10temp.Tctl': 87,
			'hwmon.6.spd5118.temp1': 38,
			'hwmon.7.spd5118.temp1': 38,
			'hwmon.8.mt7921_phy0.temp1': 38,
		},
		loadSensors: {
			'hwmon.0.nvme.Composite': 44,
			'hwmon.0.nvme.Sensor_1': 50,
			'hwmon.0.nvme.Sensor_2': 44,
			'hwmon.1.nvme.Composite': 46,
			'hwmon.2.nvme.Composite': 48,
			'hwmon.3.nvme.Composite': 52,
			'hwmon.3.nvme.Sensor_1': 58,
			'hwmon.3.nvme.Sensor_2': 52,
			'hwmon.4.amdgpu.edge': 46,
			'hwmon.5.k10temp.Tccd1': 99,
			'hwmon.5.k10temp.Tctl': 97,
			'hwmon.6.spd5118.temp1': 38,
			'hwmon.7.spd5118.temp1': 38,
			'hwmon.8.mt7921_phy0.temp1': 40,
		},
	},
};

void test('the recorded fleet: every node’s thermal verdict is unchanged by the tracking rewrite', () => {
	// status → class, per node, as the PRE-tracking rule read these exact
	// records (verified 2026-09-22 by replaying both rules over health.json).
	// null = no cpu-thermal finding at all. claw-5's entry is the one honest
	// difference: same BLOCKING class, status now says what is actually known.
	// claw-9 here is its 09-22 record (rise +8, above the trigger); the +7
	// shape that the old rule blocked is the claw-9 fixture above.
	const expected = {
		'claw-1': ['hot', ADVISORY],
		'claw-2': null,
		'claw-3': ['hot', ADVISORY],
		'claw-4': null,
		'claw-5': ['tracking-unjudgeable', BLOCKING],
		'claw-6': null,
		'claw-8': null,
		'claw-9': null,
		hokon: ['hot', ADVISORY],
	};
	for (const [node, thermal] of Object.entries(RECORDED_THERMAL)) {
		const fs = find(
			doctorFindings({ node, reachable: true, thermal }, { nowMs: NOW }),
			'cpu-thermal'
		);
		const got = fs.length ? [fs[0].status, fs[0].class] : null;
		assert.deepEqual(
			got,
			expected[node],
			`${node}: the tracking rule changed a verdict that was not claw-9's`
		);
	}
	assert.equal(Object.keys(expected).length, 9, 'every recorded node is pinned');
});

// ── a DECLARED missing die temperature (claw-5, 2026-11-02) ─────────────────
//
// claw-5's k10temp is a relative value and its Super I/O cannot be bound, so
// the manifest declares `thermal.noDieTemperature`. The declaration relaxes
// exactly one verdict and nothing worse.

const DECLARED = { thermal: { noDieTemperature: true } };
const thermalOf = (node, thermal, machine) =>
	find(doctorFindings({ node, reachable: true, thermal }, { nowMs: NOW, machine }), 'cpu-thermal');

test('claw-5 declared: one sensor and no witness is ADVISORY, still printed with its numbers', () => {
	const fs = thermalOf('claw-5', RECORDED_THERMAL['claw-5'], DECLARED);
	assert.equal(fs.length, 1);
	assert.equal(fs[0].status, 'declared-no-die-temperature');
	assert.equal(fs[0].class, ADVISORY);
	assert.match(fs[0].why, /rose 5 °C \(19 → 24 °C\)/);
	assert.match(fs[0].why, /UNKNOWN, by declaration/);
});

test('claw-5 undeclared: the same record still BLOCKS', () => {
	for (const machine of [
		undefined,
		{},
		{ thermal: {} },
		{ thermal: { noDieTemperature: 'yes' } },
	]) {
		const fs = thermalOf('claw-5', RECORDED_THERMAL['claw-5'], machine);
		assert.deepEqual([fs[0].status, fs[0].class], ['tracking-unjudgeable', BLOCKING]);
	}
});

test('a declared node at the blocking line still blocks: the declaration never loosens a worse reading', () => {
	const pinned = { ...RECORDED_THERMAL['claw-5'], loadC: 100, riseC: 81 };
	const fs = thermalOf('claw-5', pinned, DECLARED);
	assert.deepEqual([fs[0].status, fs[0].class], ['pinned', BLOCKING]);
});

test('a declared node that grows a witness sensor is told to drop the declaration', () => {
	const t = RECORDED_THERMAL['claw-5'];
	const witnessed = {
		...t,
		riseC: 30,
		loadC: 49,
		idleSensors: { ...t.idleSensors, 'hwmon.1.k10temp.Tccd1': 20 },
		loadSensors: { ...t.loadSensors, 'hwmon.1.k10temp.Tccd1': 52 },
	};
	const fs = thermalOf('claw-5', witnessed, DECLARED);
	assert.deepEqual(
		fs.map((x) => [x.status, x.class]),
		[['declaration-outgrown', ADVISORY]]
	);
	assert.match(fs[0].why, /hwmon\.1\.k10temp\.Tccd1/);
});

void test('a STORED record judged with its manifest entry re-derives the bootcamp pointer (node-status, 2026-12-14)', async () => {
	// node-status judged the stored record (which never carries the pointer)
	// and reported "no $capabilities record" on all eight claws, each of which
	// had one. Given `machine`, the pointer now comes from its $capabilities.
	const { CLAW1, facetOf } = await import('./doctor-fixtures.mjs');
	const { healthRecord } = await import('./doctor-facet.mjs');
	const stored = healthRecord(facetOf(CLAW1));
	assert.equal(stored.bootcamp, undefined, 'the stored record carries no pointer');
	const bootcamp = (machine) =>
		find(doctorFindings(stored, { nowMs: NOW, machine }), 'bootcamp-record').map((f) => f.status);
	const daysBefore = (d) => new Date(NOW - d * 86_400_000).toISOString();
	const fresh = { $capabilities: { at: daysBefore(1), earned: ['node'], unearned: [] } };
	const stale = { $capabilities: { at: daysBefore(400), earned: [] } };
	assert.deepEqual(bootcamp(fresh), []);
	// What must still fire: a node with no record, and one whose record is stale.
	assert.deepEqual(bootcamp({}), ['missing']);
	assert.equal(bootcamp(stale).length, 1);
	assert.notDeepEqual(bootcamp(stale), ['missing']);
	// No manifest entry at all (provision-plan's case) is judged as before: missing.
	assert.deepEqual(bootcamp(undefined), ['missing']);
	// A pointer the caller attached wins over the manifest.
	const attached = {
		...stored,
		bootcamp: { from: '$capabilities', at: null, why: 'caller said so' },
	};
	assert.match(
		find(doctorFindings(attached, { nowMs: NOW, machine: fresh }), 'bootcamp-record')[0].why,
		/caller said so/
	);
});
