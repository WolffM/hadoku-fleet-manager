/**
 * The strict label floor's SHADOW through runner-health's real `tick()`, and
 * the runner listing's failure reason. The 2026-11-30 state is replayed with
 * hokon's real standing labels (it carries jdk21; `hokonLabels()` predates
 * that) and cardtable's real Forge job shape.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { tick } from '../runner-health.js';
import { getRunnerHealthSnapshot } from '../runner-health-snapshot.js';
import { __setFloorDemandForTesting } from '../runner-health-label-floor.js';
import { observedDemandShapes } from '../label-floor-strict.js';
import { __setFleetProbeForTesting } from '../fleet-probe-store.js';
import { writeDrain } from '../runners/drain.js';
import { __setWorkloadGateContextForTesting } from '../workload-gate-store.js';
import { workloadGateContext } from '../lib/workload-gate.js';
import {
	installRunnerHealthRig,
	installFetch,
	discordPosts,
	quietRecords,
} from './helpers/runner-health-rig.js';

installRunnerHealthRig();

const FIXTURE_NODES = [
	'claw-1',
	'claw-2',
	'claw-3',
	'claw-4',
	'claw-5',
	'claw-6',
	'claw-8',
	'claw-9',
];

/** runner-health-snapshot.json, 2026-12-01: hokon's standing registration on hadoku_site. */
const HOKON_REAL = [
	'self-hosted',
	'X64',
	'Linux',
	'pm2-host',
	'taskauto',
	'av1-nvenc',
	'cargo-bevy',
	'jdk21',
	'nvenc-h264',
	'docker',
	'watchparty-media',
	'data-peer',
	'service-host',
	'clamav',
	'ml-cpu',
].map((name) => ({ name }));

const CARDTABLE_SHAPES = observedDemandShapes(
	[
		{
			repo: 'WolffM/hadoku-cardtable',
			runner: 'jit-claw-10-hadoku-cardtab-j1-r1-1',
			labels: ['self-hosted', 'hadoku-builder', 'jdk21', 'lane-forge'],
			startedAt: new Date().toISOString(),
		},
	],
	{ sinceIso: '1970-01-01T00:00:00Z', isProof: () => false }
);

/** The garage dark, the laptops up: what the fast loop published at 00:05Z. */
function outageProbe(): void {
	const up = ['claw-1', 'claw-2'];
	__setFleetProbeForTesting({
		at: new Date().toISOString(),
		nodes: Object.fromEntries(
			FIXTURE_NODES.map((n) => [
				n,
				{ reachable: up.includes(n), free: up.includes(n) ? 2 : 0, sick: false },
			])
		),
	} as never);
}

const shadowLines = () => quietRecords.filter((m) => m.includes('SHADOW strict floor: jdk21'));

void test('2026-11-30 through tick(): the floor says jdk21 is standing, the shadow records why it was not, and nothing pages', async () => {
	__setFloorDemandForTesting(['jdk21'], CARDTABLE_SHAPES);
	__setWorkloadGateContextForTesting(workloadGateContext(FIXTURE_NODES, {}));
	outageProbe();
	await writeDrain({ hokon: { since: 's', reason: 'operator', by: 'hadoku' } });
	installFetch({
		runners: { runners: [{ name: 'hokon', status: 'online', busy: false, labels: HOKON_REAL }] },
	});

	await tick('tok');
	await tick('tok');

	const snap = getRunnerHealthSnapshot();
	assert.equal(snap?.labelFloor?.['jdk21'], 'standing', 'the live floor, unchanged: hokon counted');
	assert.equal(snap?.labelFloorStrict?.['jdk21'], 'unserved');
	const lines = shadowLines();
	assert.equal(lines.length, 1, `recorded once, not every tick: ${lines.join('\n')}`);
	assert.match(lines[0], /the floor says standing, strict says unserved/);
	assert.match(lines[0], /WolffM\/hadoku-cardtable has no standing runner that can take its jobs/);
	assert.match(lines[0], /hokon — drained/);
	assert.ok(
		!discordPosts.some((p) => /jdk21/.test(p)),
		`the shadow never pages: ${discordPosts.join('\n')}`
	);

	// hokon's registration goes offline: the live floor now agrees it is unserved.
	installFetch({
		runners: { runners: [{ name: 'hokon', status: 'offline', busy: false, labels: HOKON_REAL }] },
	});
	await tick('tok');
	assert.equal(getRunnerHealthSnapshot()?.labelFloor?.['jdk21'], 'unserved');
	assert.equal(shadowLines().length, 2);
	assert.match(shadowLines()[1], /the two floors agree again \(unserved\)/);
});

void test('a normal day: a reachable jdk21 claw mints, the floors agree, the shadow says nothing', async () => {
	__setFloorDemandForTesting(['jdk21'], CARDTABLE_SHAPES);
	__setWorkloadGateContextForTesting(workloadGateContext(FIXTURE_NODES, {}));
	__setFleetProbeForTesting({
		at: new Date().toISOString(),
		nodes: Object.fromEntries(
			FIXTURE_NODES.map((n) => [n, { reachable: true, free: 2, sick: false }])
		),
	} as never);
	installFetch({
		runners: { runners: [{ name: 'hokon', status: 'online', busy: false, labels: HOKON_REAL }] },
	});
	await tick('tok');
	await tick('tok');
	assert.equal(getRunnerHealthSnapshot()?.labelFloorStrict?.['jdk21'], 'minting');
	assert.deepEqual(shadowLines(), []);
});

void test('the runner listing unreachable: the skip carries the real reason, not a guess about the token', async () => {
	installFetch({
		runnersGate: async () => {
			throw new TypeError('fetch failed');
		},
	});
	await tick('tok');
	const why = getRunnerHealthSnapshot()?.runnerListingError ?? '';
	assert.match(why, /GitHub could not be reached: .*fetch failed/);
	assert.doesNotMatch(why, /privilege/);

	installFetch({ runnersStatus: 403 });
	await tick('tok');
	assert.match(getRunnerHealthSnapshot()?.runnerListingError ?? '', /403/);
});
