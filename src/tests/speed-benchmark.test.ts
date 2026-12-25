/**
 * A claw whose job history is too thin is rated by its CPU benchmark
 * (`runners/speed-benchmark.ts`), and history still wins wherever it exists.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { benchmarkRatings, MIN_RATED_PEERS } from '../runners/speed-benchmark.js';
import { buildSpeedModel, MIN_KINDS, MIN_SAMPLES, SLOW_P25 } from '../runners/speed-tier.js';
import type { JobRecord } from '../job-history-store.js';

/** The live fleet on 2026-12-25: each claw's factor and its single-core score. */
const FACTORS: Record<string, number> = {
	'claw-1': 1.17,
	'claw-2': 1.05,
	'claw-4': 0.85,
	'claw-6': 0.97,
	'claw-8': 0.73,
	'claw-9': 1.17,
	'claw-10': 1.05,
};
const SCORES: Record<string, number> = {
	'claw-1': 626,
	'claw-2': 656,
	'claw-4': 706,
	'claw-5': 183,
	'claw-6': 664,
	'claw-8': 837,
	'claw-9': 540,
	'claw-10': 470,
};
const NOW = Date.parse('2026-12-25T12:00:00Z');
const NODES = [...Object.keys(SCORES), 'hokon'];

let id = 1;
function runs(node: string, kind: number, runSec: number, n = MIN_SAMPLES): JobRecord[] {
	return Array.from({ length: n }, () => {
		const jobId = id++;
		return {
			repo: 'WolffM/fixture',
			runId: jobId,
			jobId,
			name: `kind-${String.fromCharCode(97 + kind)}`,
			runner: node,
			labels: ['self-hosted'],
			startedAt: new Date(NOW - 86_400_000).toISOString(),
			durationSec: runSec,
			runSec,
			conclusion: 'success',
		};
	});
}

/** Every rated claw runs `kinds` kinds at 100 s x its factor. */
const fleetHistory = (kinds = MIN_KINDS): JobRecord[] =>
	Object.entries(FACTORS).flatMap(([node, f]) =>
		Array.from({ length: kinds }, (_, k) => runs(node, k, 100 * f)).flat()
	);

void test('claw-5 reads slow from its benchmark, and no normal claw would', () => {
	const five = benchmarkRatings(SCORES, new Map(Object.entries(FACTORS))).get('claw-5');
	assert.ok(five);
	assert.ok(five.factor > 2.7 && five.factor < 3.6, `claw-5 estimated ${five.factor}`);
	for (const node of Object.keys(FACTORS)) {
		const others = new Map(Object.entries(FACTORS).filter(([n]) => n !== node));
		const est = benchmarkRatings(SCORES, others).get(node);
		assert.ok(est && est.factor < SLOW_P25, `${node} estimated ${est?.factor}`);
	}
});

void test('too few rated claws, or no usable score, rates nobody', () => {
	const few = new Map(Object.entries(FACTORS).slice(0, MIN_RATED_PEERS - 1));
	assert.equal(benchmarkRatings(SCORES, few).size, 0);
	const all = new Map(Object.entries(FACTORS));
	for (const bad of [null, 0, Number.NaN])
		assert.equal(benchmarkRatings({ ...SCORES, 'claw-5': bad }, all).has('claw-5'), false);
});

void test('the model: thin history is rated by benchmark, and the estimate scales a job', () => {
	const records = [...fleetHistory(), ...runs('claw-5', 0, 300, 1)];
	const opts = { nowMs: NOW, nodes: NODES };
	assert.equal(buildSpeedModel(records, opts).tierOf('claw-5'), 'unknown');

	const model = buildSpeedModel(records, { ...opts, cpuScores: SCORES });
	assert.equal(model.tierOf('claw-5'), 'slow');
	assert.equal(model.describe('claw-5').basis, 'benchmark');
	const factor = model.factorOf?.('claw-5') ?? 0;
	// A kind claw-5 never ran: the others' ~100 s, scaled by the estimate.
	const extra = model.expectedExtraSec('claw-5', 'WolffM/fixture', 'kind-b') ?? 0;
	assert.ok(Math.abs(extra - (factor - 1) * 105) < 25, `extra ${extra} at ${factor}x`);
	assert.equal(model.tierOf('hokon'), 'unknown', 'the backstop is never rated');
});

void test('history wins: a claw with enough of it ignores its benchmark', () => {
	const slowScores = { ...SCORES, 'claw-8': 50 };
	const model = buildSpeedModel(fleetHistory(), {
		nowMs: NOW,
		nodes: NODES,
		cpuScores: slowScores,
	});
	assert.equal(model.tierOf('claw-8'), 'normal');
	assert.equal(model.describe('claw-8').basis, undefined);
});
