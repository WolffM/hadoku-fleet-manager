/**
 * label-floor-strict.ts, pure. The fixtures are real: hokon's standing labels
 * as runner-health's snapshot recorded them on 2026-12-01, and the job shapes
 * job history held for the 14 days to then (counts in the module header).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { judgeLabelFloor, type MintView, type MintingNode } from '../label-floor.js';
import {
	judgeLabelFloorStrict,
	observedDemandShapes,
	type DemandShapes,
	type StandingRunner,
} from '../label-floor-strict.js';

const SITE = 'WolffM/hadoku_site';
const CARDTABLE = 'WolffM/hadoku-cardtable';

/** runner-health-snapshot.json runner_state, 2026-12-01. */
const HOKON: StandingRunner = {
	name: 'hokon',
	node: 'hokon',
	labels: [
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
	],
};
const WARM_CLAW_8: StandingRunner = {
	name: 'warm-claw-8-hadoku_site',
	node: 'claw-8',
	labels: [
		'self-hosted',
		'X64',
		'Linux',
		'taskauto',
		'cargo-bevy',
		'jdk21',
		'nvenc-h264',
		'docker',
		'data-peer',
		'service-host',
		'clamav',
		'ml-cpu',
		'hadoku-builder',
	],
};

/** job-history.jsonl, the 14 days to 2026-12-01: who asks for jdk21 and how. */
const RECORDS = [
	{
		repo: CARDTABLE,
		runner: 'jit-claw-10-hadoku-cardtab-j1-r1-1',
		labels: ['self-hosted', 'hadoku-builder', 'jdk21', 'lane-forge'],
		startedAt: '2026-11-30T23:30:00Z',
	},
	{
		repo: 'WolffM/tsunami-surfer',
		runner: 'jit-claw-9-tsunami-surfer-j2-r2-1',
		labels: ['self-hosted', 'hadoku-builder', 'cargo-bevy'],
		startedAt: '2026-11-30T23:31:00Z',
	},
];

const offerer = (name: string, offers: string[], probe: MintingNode['probe']): MintingNode => ({
	name,
	offers,
	drained: false,
	sick: false,
	excluded: false,
	probe,
});

function shapesOf(): DemandShapes {
	return observedDemandShapes(RECORDS, { sinceIso: '2026-11-17T00:00:00Z', isProof: () => false });
}

void test('observedDemandShapes: per label, per repo, the whole label set, implicit labels dropped', () => {
	const s = shapesOf();
	assert.deepEqual(s.get('jdk21')?.get(CARDTABLE), [['hadoku-builder', 'jdk21', 'lane-forge']]);
	assert.deepEqual(s.get('cargo-bevy')?.get('WolffM/tsunami-surfer'), [
		['cargo-bevy', 'hadoku-builder'],
	]);
	assert.equal(s.has('lane-forge'), false, 'a lane label is never floor demand');
	const more = observedDemandShapes(
		[
			...RECORDS,
			RECORDS[0], // the same shape again: kept once
			{
				repo: CARDTABLE,
				runner: 'x',
				labels: ['self-hosted', 'jdk21', 'proof-mv1'],
				startedAt: '2026-11-30T23:32:00Z',
			},
			{ runner: 'y', labels: ['self-hosted', 'jdk21'], startedAt: '2026-11-30T23:33:00Z' }, // no repo
			{ repo: CARDTABLE, runner: 'z', labels: ['jdk21'], startedAt: '2026-11-01T00:00:00Z' }, // too old
		],
		{ sinceIso: '2026-11-17T00:00:00Z', isProof: () => false }
	);
	assert.deepEqual(more.get('jdk21'), s.get('jdk21'));
});

void test('2026-11-30 00:05Z replayed: the live floor said jdk21 was served; strict says it was not, and why', () => {
	// The garage claws were dark; claw-1/2/3 (laptops) were up and offer no jdk21.
	const mint: MintView = {
		measured: true,
		nodes: [
			offerer('claw-1', ['hadoku-builder'], { reachable: true }),
			offerer('claw-4', ['hadoku-builder', 'jdk21'], { reachable: false }),
			offerer('claw-9', ['hadoku-builder', 'jdk21', 'cargo-bevy'], { reachable: false }),
			{ ...offerer('hokon', ['jdk21', 'cargo-bevy'], { reachable: true }), drained: true },
		],
	};
	const live = judgeLabelFloor('jdk21', 1, mint); // runner-health logged jdk21=1
	assert.equal(live.state, 'standing');

	const strict = judgeLabelFloorStrict({
		label: 'jdk21',
		listingRepo: SITE,
		online: [HOKON],
		outOfService: (n) => (n === 'hokon' ? 'drained' : null),
		shapes: shapesOf(),
		mint,
	});
	assert.equal(strict.state, 'unserved');
	assert.ok(strict.state === 'unserved');
	assert.match(
		strict.why,
		/WolffM\/hadoku-cardtable has no standing runner that can take its jobs/
	);
	assert.match(strict.why, /hokon — drained/);
	assert.match(strict.why, /the listing is WolffM\/hadoku_site's/);
	assert.match(
		strict.why,
		/every minting node that offers it is out of service: hokon \(drained\)|unreachable or sick/
	);
});

void test('hokon in service changes nothing for cardtable: registered to hadoku_site, and no hadoku-builder', () => {
	const mint: MintView = {
		measured: true,
		nodes: [offerer('claw-4', ['jdk21'], { reachable: false })],
	};
	const strict = judgeLabelFloorStrict({
		label: 'jdk21',
		listingRepo: SITE,
		online: [HOKON],
		outOfService: () => null,
		shapes: shapesOf(),
		mint,
	});
	assert.equal(strict.state, 'unserved');
});

void test("a site runner carrying every label of cardtable's shape still cannot take cardtable's job", () => {
	// The repo rule alone: warm-claw-8 is in service and carries hadoku-builder,
	// jdk21 AND a lane-forge label here, but it is registered to hadoku_site.
	const fullShape: StandingRunner = {
		...WARM_CLAW_8,
		labels: [...WARM_CLAW_8.labels, 'lane-forge'],
	};
	const strict = judgeLabelFloorStrict({
		label: 'jdk21',
		listingRepo: SITE,
		online: [fullShape],
		outOfService: () => null,
		shapes: shapesOf(),
		mint: { measured: true, nodes: [] },
	});
	assert.equal(strict.state, 'unserved');
});

void test('a normal day: a reachable claw mints jdk21, and the two floors agree', () => {
	const mint: MintView = {
		measured: true,
		nodes: [offerer('claw-4', ['hadoku-builder', 'jdk21'], { reachable: true })],
	};
	const input = {
		label: 'jdk21',
		listingRepo: SITE,
		online: [HOKON],
		outOfService: () => null,
		shapes: shapesOf(),
		mint,
	};
	assert.deepEqual(judgeLabelFloorStrict(input), { state: 'minting', nodes: ['claw-4'] });
});

void test("the listing repo's own job shape IS served by an in-service standing runner carrying all of it", () => {
	const shapes = observedDemandShapes(
		[
			{
				repo: SITE,
				runner: 'warm-claw-8-hadoku_site',
				labels: ['self-hosted', 'hadoku-builder', 'jdk21'],
				startedAt: '2026-11-30T23:00:00Z',
			},
		],
		{ sinceIso: '2026-11-17T00:00:00Z', isProof: () => false }
	);
	const mint: MintView = { measured: true, nodes: [] };
	const base = { label: 'jdk21', listingRepo: SITE, shapes, mint };
	assert.deepEqual(
		judgeLabelFloorStrict({ ...base, online: [WARM_CLAW_8, HOKON], outOfService: () => null }),
		{ state: 'standing', count: 1 },
		'the warm runner carries hadoku-builder too; hokon does not'
	);
	assert.equal(
		judgeLabelFloorStrict({ ...base, online: [WARM_CLAW_8], outOfService: () => 'sick' }).state,
		'unserved'
	);
});

void test('a label only the static scan names keeps the label-only count, in-service nodes only', () => {
	const mint: MintView = { measured: true, nodes: [] };
	const base = { label: 'docker', listingRepo: SITE, shapes: new Map(), mint };
	assert.deepEqual(judgeLabelFloorStrict({ ...base, online: [HOKON], outOfService: () => null }), {
		state: 'standing',
		count: 1,
	});
	assert.equal(
		judgeLabelFloorStrict({ ...base, online: [HOKON], outOfService: () => 'drained' }).state,
		'unserved'
	);
});

void test('no mint view (manifest unreadable): strict holds rather than calling it unserved', () => {
	const strict = judgeLabelFloorStrict({
		label: 'jdk21',
		listingRepo: SITE,
		online: [HOKON],
		outOfService: () => null,
		shapes: shapesOf(),
		mint: null,
	});
	assert.equal(strict.state, 'unmeasured');
});
