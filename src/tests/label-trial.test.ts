import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { JobRecord } from '../job-history-store.js';
import {
	TRIAL_FLOOR_SEC,
	TRIAL_RUNS,
	TRIAL_TOLERANCE,
	describeTrials,
	isProofRun,
	judgeProofTrial,
	judgeTrials,
	labelCounts,
	trialBar,
	trialCanariesNeeded,
	type TrialRecord,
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
		labels = ['self-hosted'],
		proof = false,
	}: {
		name?: string;
		repo?: string;
		conclusion?: string;
		h?: number;
		probe?: string;
		labels?: string[];
		proof?: boolean;
	} = {}
): JobRecord {
	return {
		repo,
		runId: 1,
		jobId: 1,
		name,
		// A canary's runner is `jit-<node>-proof-<repo>-...` (`fleet prove-job`).
		runner: proof ? `jit-${node}-proof-cardtable-j0-r0-1` : `jit-${node}-x`,
		labels: proof ? [...labels, 'proof-mx7l2mbf'] : labels,
		startedAt: ago(h),
		durationSec: runSec,
		runSec,
		conclusion,
		...(probe ? { probe } : {}),
	} as JobRecord;
}
const nodeOf = (r: JobRecord) => /^jit-([a-z0-9-]+?)-(?:x|proof-.*)$/.exec(r.runner)?.[1] ?? null;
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

// --- the active trial: bootcamp's canary (lib/bootcamp-trial.mjs) ---------

const CANARY = { capability: 'jdk21', repo: 'WolffM/hadoku-cardtable', job: 'forge-e2e' };
const canaryRuns = (node: string, secs: number[], o: Parameters<typeof rec>[2] = {}) =>
	runs(node, secs, { repo: CANARY.repo, name: 'forge-e2e (1)', proof: true, ...o });
const proofTrial = (records: JobRecord[], node: string) =>
	judgeProofTrial(records, { nowMs: NOW, nodeOf }, CANARY, node);
const canaryPeers = [...canaryRuns('claw-4', [380, 390, 400]), ...canaryRuns('claw-8', [370, 380])];

void test('a canary run is its own kind: two forge specs are not the CI forge-e2e', () => {
	assert.equal(isProofRun(rec('claw-4', 1, { proof: true })), true);
	assert.equal(
		isProofRun({ runner: 'jit-claw-4-x', labels: ['self-hosted', 'proof-claw5-by-hand'] }),
		true
	);
	assert.equal(isProofRun(rec('claw-4', 1)), false);
	const ci = runs('claw-9', [1300, 1350, 1400, 1450, 1500], {
		repo: CANARY.repo,
		name: 'forge-e2e',
	});
	const records = [...canaryPeers, ...ci, ...canaryRuns('claw-9', [380, 390, 400, 410, 420])];
	assert.equal(
		proofTrial(records, 'claw-9').verdict,
		'pass',
		'the CI runs never enter the canary kind'
	);
	assert.deepEqual(
		judge(records)
			.filter((c) => c.node === 'claw-9')
			.map((c) => c.job),
		['forge-e2e [proof]']
	);
});

void test("a claw's canary trial: runs under five, no baseline, then pass or fail", () => {
	assert.deepEqual(proofTrial(canaryPeers, 'claw-10'), {
		node: 'claw-10',
		capability: 'jdk21',
		verdict: 'trial',
		runs: 0,
	});
	assert.equal(
		proofTrial([...canaryPeers, ...canaryRuns('claw-10', [400, 400])], 'claw-10').runs,
		2
	);
	const alone = canaryRuns('claw-10', [400, 400, 400, 400, 400]);
	assert.equal(
		proofTrial([...canaryRuns('claw-4', [380]), ...alone], 'claw-10').verdict,
		'no-baseline'
	);
	const slow = proofTrial(
		[...canaryPeers, ...canaryRuns('claw-5', [1500, 1500, 1500, 1500, 1500])],
		'claw-5'
	);
	assert.equal(slow.verdict, 'fail');
	assert.equal(slow.p50?.ok, false);
	const failed = canaryRuns('claw-10', [400, 400, 400, 400, 400], { conclusion: 'failure' });
	assert.equal(
		proofTrial([...canaryPeers, ...failed], 'claw-10').runs,
		0,
		'a failed canary is no run'
	);
});

void test('canaries owed: what the trial lacks, none while a recorded verdict is fresh', () => {
	const t = proofTrial([...canaryPeers, ...canaryRuns('claw-10', [400, 400])], 'claw-10');
	const recorded = (days: number): TrialRecord => ({
		node: 'claw-10',
		capability: 'jdk21',
		verdict: 'pass',
		runs: 5,
		at: new Date(NOW - days * 86_400_000).toISOString(),
	});
	assert.equal(trialCanariesNeeded(t, null, NOW, 25), TRIAL_RUNS - 2);
	assert.equal(trialCanariesNeeded(t, recorded(3), NOW, 25), 0);
	assert.equal(trialCanariesNeeded(t, recorded(26), NOW, 25), TRIAL_RUNS - 2);
	assert.equal(trialCanariesNeeded(t, { ...recorded(3), at: 'not a date' }, NOW, 25), 3);
	const judged = proofTrial(
		[...canaryPeers, ...canaryRuns('claw-10', [400, 400, 400, 400, 400])],
		'claw-10'
	);
	assert.equal(
		trialCanariesNeeded(judged, null, NOW, 25),
		0,
		'judged: bootcamp records it, no canary'
	);
});

void test("a label's CI kinds, counted per node; one-run names are not labels", () => {
	const jdk = ['self-hosted', 'hadoku-builder', 'jdk21'];
	const records = [
		...runs('claw-1', [100, 110, 120, 130, 140], { labels: jdk, name: 'forge-jvm' }),
		...runs('claw-2', [100, 120, 140], { labels: jdk, name: 'forge-jvm' }),
		...runs('claw-9', [900, 900, 900, 900, 900], { labels: jdk, name: 'forge-jvm' }),
		...peers,
		...runs('claw-9', [110, 120, 130, 140, 150]),
		...runs('claw-9', [100], { labels: ['self-hosted', 'hadoku-builder'], name: 'lint' }),
	];
	const cells = judge(records);
	assert.deepEqual(cells.find((c) => c.node === 'claw-9' && c.job === 'forge-jvm')?.labels, [
		'hadoku-builder',
		'jdk21',
	]);
	assert.deepEqual(Object.fromEntries(labelCounts(cells, 'claw-9')), {
		'hadoku-builder': { pass: 0, fail: 1, trial: 0 },
		jdk21: { pass: 0, fail: 1, trial: 0 },
	});
});
