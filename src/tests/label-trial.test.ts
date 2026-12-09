import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { JobRecord } from '../job-history-store.js';
import {
	TRIAL_FLOOR_SEC,
	TRIAL_RUNS,
	TRIAL_TOLERANCE,
	describeTrials,
	judgeTrials,
	trialBar,
} from '../runners/label-trial.js';
import { WINDOW_DAYS } from '../runners/speed-tier.js';

const NOW = Date.now();
const ago = (h: number) => new Date(NOW - h * 3_600_000).toISOString();

function rec(
	node: string,
	runSec: number,
	{
		name = 'update',
		repo = 'WolffM/site',
		conclusion = 'success',
		h = 1,
		probe,
	}: { name?: string; repo?: string; conclusion?: string; h?: number; probe?: string } = {}
): JobRecord {
	return {
		repo,
		runId: 1,
		jobId: 1,
		name,
		runner: `jit-${node}-x`,
		labels: ['self-hosted'],
		startedAt: ago(h),
		durationSec: runSec,
		runSec,
		conclusion,
		...(probe ? { probe } : {}),
	} as JobRecord;
}
const nodeOf = (r: JobRecord) => /^jit-([a-z0-9-]+?)-x$/.exec(r.runner)?.[1] ?? null;
const runs = (node: string, secs: number[], o: Parameters<typeof rec>[2] = {}) =>
	secs.map((s) => rec(node, s, o));
const peers = [...runs('claw-1', [100, 110, 120, 130, 140]), ...runs('claw-2', [100, 120, 140])];
const judge = (records: JobRecord[]) => judgeTrials(records, { nowMs: NOW, nodeOf });
const cell = (records: JobRecord[], node: string) => judge(records).find((c) => c.node === node);

void test('the bar is the tolerance, or the floor for a short kind', () => {
	assert.equal(trialBar(400), 400 * TRIAL_TOLERANCE);
	assert.equal(trialBar(20), 20 + TRIAL_FLOOR_SEC);
});

void test("claw-5's shape: 4x the others' pace fails on P50 and P80", () => {
	const c = cell([...peers, ...runs('claw-5', [480, 500, 520, 540, 560])], 'claw-5');
	assert.equal(c?.verdict, 'fail');
	assert.equal(c?.p50?.ok, false);
	assert.equal(c?.p80?.ok, false);
	assert.match(
		describeTrials(judge([...peers, ...runs('claw-5', [480, 500, 520, 540, 560])])),
		/^claw-5 fails 1 of 1 judged kind\(s\) \(site\/update P50 520s vs 120s\)$/
	);
});

void test('a node at the others pace passes, and so does one a minute slower on a short kind', () => {
	assert.equal(
		cell([...peers, ...runs('claw-3', [110, 120, 130, 140, 150])], 'claw-3')?.verdict,
		'pass'
	);
	const short = [
		...runs('claw-1', [10, 11, 12, 13, 14], { name: 'notify' }),
		...runs('claw-2', [10, 12], { name: 'notify' }),
		...runs('claw-5', [40, 50, 60, 65, 70], { name: 'notify' }),
	];
	assert.equal(cell(short, 'claw-5')?.verdict, 'pass');
});

void test('one slow run cannot fail a node on P80; two can', () => {
	const one = runs('claw-3', [110, 120, 130, 140, 900]);
	assert.equal(cell([...peers, ...one], 'claw-3')?.verdict, 'pass');
	const two = runs('claw-3', [110, 120, 130, 900, 900]);
	assert.equal(cell([...peers, ...two], 'claw-3')?.verdict, 'fail');
	assert.equal(cell([...peers, ...two], 'claw-3')?.p50?.ok, true);
});

void test('under TRIAL_RUNS runs a node is on trial, not judged', () => {
	const c = cell([...peers, ...runs('claw-5', Array(TRIAL_RUNS - 1).fill(900))], 'claw-5');
	assert.equal(c?.verdict, 'trial');
	assert.equal(c?.p50, undefined);
	assert.equal(
		describeTrials(judge([...peers, ...runs('claw-5', [900])])),
		'every judged claw matches the others on P50 and P80'
	);
});

void test('a kind only one other claw ran has no baseline', () => {
	const records = [
		...runs('claw-1', [100, 110, 120, 130, 140]),
		...runs('claw-5', [900, 900, 900, 900, 900]),
	];
	assert.equal(cell(records, 'claw-5'), undefined);
});

void test('failures, probes, old runs and the backstop never set or meet the pace', () => {
	const noise = [
		...runs('claw-1', [5000, 5000, 5000], { conclusion: 'failure' }),
		...runs('claw-2', [5000, 5000, 5000], { probe: 'shadow' }),
		...runs('claw-2', [5000, 5000, 5000], { h: WINDOW_DAYS * 24 + 1 }),
		...runs('hokon', [5000, 5000, 5000, 5000, 5000]),
	];
	const records = [...peers, ...noise, ...runs('claw-3', [110, 120, 130, 140, 150])];
	assert.equal(cell(records, 'claw-3')?.verdict, 'pass');
	assert.equal(cell(records, 'hokon'), undefined);
});

void test('shards of one split fold; another split is another kind', () => {
	const records = [
		...runs('claw-1', [100, 100, 100], { name: 'browser (1/2)' }),
		...runs('claw-1', [100, 100], { name: 'browser (2/2)' }),
		...runs('claw-2', [100, 100, 100], { name: 'browser (1/2)' }),
		...runs('claw-5', [900, 900, 900, 900, 900], { name: 'browser (1/2)' }),
		...runs('claw-5', [100, 100, 100, 100, 100], { name: 'browser (1/6)' }),
	];
	const mine = judge(records).filter((c) => c.node === 'claw-5');
	assert.deepEqual(
		mine.map((c) => [c.job, c.verdict]),
		[['browser /2', 'fail']]
	);
});
