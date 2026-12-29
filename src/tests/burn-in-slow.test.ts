/**
 * Burn-in on the slow tier (fleet-manager#205, `burn-in-slow.ts`): a job not
 * run on a slow node in the last day goes to one, ahead of every ranking term
 * and past the slow-tier and per-kind holds, but never past capacity, labels,
 * an exclusion or its own time limit.
 */
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { choosePlacement } from '../runners/placement.js';
import { planTick } from '../runners/dispatcher.js';
import {
	BURN_IN_SLOW_EVERY_HOURS,
	BURN_IN_SLOW_RETRY_HOURS,
	__resetBurnInSlowForTesting,
	burnInSlowNodeFor,
	noteBurnInSlowSent,
	slowRunsIn,
	withBurnInSlow,
} from '../runners/burn-in-slow.js';
import type { SpeedModel, SpeedTier } from '../runners/speed-tier.js';
import type { JobRecord } from '../job-history-store.js';
import type { JobTimeLimits } from '../job-time-limits.js';
import { m } from './helpers/placement-rig.js';

const REPO = 'WolffM/hadoku_site';
const NOW = Date.parse('2026-12-29T12:00:00Z');

function model(runSec: Record<string, number | null> = {}): SpeedModel {
	const tier = (n: string): SpeedTier => (n === 'claw-5' ? 'slow' : 'normal');
	return {
		tierOf: tier,
		expectedExtraSec: (n) => (n === 'claw-5' ? 400 : 0),
		expectedRunSec: (n) => runSec[n] ?? null,
		factorOf: (n) => (n === 'claw-5' ? 3.4 : 1),
		kindSlowness: (n, repo, job) =>
			n === 'claw-5' ? { repo, job, ratio: 3.4, extraSec: 400, samples: 5, lowerBounds: 0 } : null,
		describe: (n) => ({ tier: tier(n), p25: n === 'claw-5' ? 3.4 : 1, p50: 1, kinds: 5 }),
	};
}

const fleet = (speedModel = model({ 'claw-5': 600 })) => [
	m('claw-1', { speedModel }),
	m('claw-5', { speedModel }),
];
const limits: JobTimeLimits = {
	repos: {
		[REPO]: [
			{ name: 'site-tests', minutes: 30, reportsTests: true },
			{ name: 'deploy', minutes: 30 },
		],
	},
} as unknown as JobTimeLimits;

beforeEach(() => __resetBurnInSlowForTesting());

test('a job due its slow run is named the slow node; one that ran there today is not', () => {
	const job = { repo: REPO, jobName: 'site-tests', labels: [] };
	assert.equal(burnInSlowNodeFor(job, fleet(), new Set(), limits, NOW), 'claw-5');
	const records = [
		{ repo: REPO, name: 'site-tests', runner: 'claw-5', startedAt: '2026-12-29T02:00:00Z' },
	] as unknown as JobRecord[];
	const recent = slowRunsIn(records, model(), ['claw-1', 'claw-5'], NOW);
	assert.equal(burnInSlowNodeFor(job, fleet(), recent, limits, NOW), undefined);
	const old = slowRunsIn(
		[{ ...records[0], startedAt: '2026-12-28T11:00:00Z' }] as unknown as JobRecord[],
		model(),
		['claw-1', 'claw-5'],
		NOW
	);
	assert.equal(burnInSlowNodeFor(job, fleet(), old, limits, NOW), 'claw-5');
});

test('a mint holds the job back for the retry window only: a mint is not a run', () => {
	const job = { repo: REPO, jobName: 'site-tests' };
	noteBurnInSlowSent(REPO, 'site-tests', NOW);
	const hour = 3_600_000;
	assert.equal(burnInSlowNodeFor(job, fleet(), new Set(), limits, NOW + hour), undefined);
	const retry = NOW + BURN_IN_SLOW_RETRY_HOURS * hour;
	assert.ok(BURN_IN_SLOW_RETRY_HOURS < BURN_IN_SLOW_EVERY_HOURS);
	assert.equal(burnInSlowNodeFor(job, fleet(), new Set(), limits, retry), 'claw-5');
});

test('not sent: excluded repo, missing label, drained, no room in its limit, no tests posted', () => {
	const job = { repo: REPO, jobName: 'site-tests' };
	const sm = model({ 'claw-5': 600 });
	const excluded = [m('claw-5', { speedModel: sm, excludedRepos: new Map([[REPO, 'slow']]) })];
	assert.equal(burnInSlowNodeFor(job, excluded, new Set(), limits, NOW), undefined);
	const labelled = { ...job, labels: ['taskauto'] };
	assert.equal(burnInSlowNodeFor(labelled, fleet(), new Set(), limits, NOW), undefined);
	const drained = [m('claw-5', { speedModel: sm, drained: true })];
	assert.equal(burnInSlowNodeFor(job, drained, new Set(), limits, NOW), undefined);
	// 30-minute limit: 900 s is half of it, 901 s is past it, no estimate is no fit.
	assert.equal(
		burnInSlowNodeFor(job, fleet(model({ 'claw-5': 900 })), new Set(), limits, NOW),
		'claw-5'
	);
	assert.equal(
		burnInSlowNodeFor(job, fleet(model({ 'claw-5': 901 })), new Set(), limits, NOW),
		undefined
	);
	assert.equal(burnInSlowNodeFor(job, fleet(model()), new Set(), limits, NOW), undefined);
	// A job that posts no tests to the store earns nothing there, and no limits record is no answer.
	const deploy = { repo: REPO, jobName: 'deploy' };
	assert.equal(burnInSlowNodeFor(deploy, fleet(), new Set(), limits, NOW), undefined);
	assert.equal(burnInSlowNodeFor(job, fleet(), new Set(), null, NOW), undefined);
});

test('placement: the burn-in node ranks first and skips the slow-tier and per-kind holds', () => {
	const nodes = fleet();
	const plain = choosePlacement(['claw-1', 'claw-5'], nodes, [], REPO, {
		queuedSec: 5,
		jobName: 'site-tests',
	});
	assert.equal(plain.node, 'claw-1');
	const burnIn = choosePlacement(['claw-1', 'claw-5'], nodes, [], REPO, {
		queuedSec: 5,
		jobName: 'site-tests',
		burnInSlow: 'claw-5',
	});
	assert.equal(burnIn.node, 'claw-5');
	assert.equal(burnIn.rankedOver?.key, 'burn-in');
});

test('placement: a full burn-in node passes the job on without a wait', () => {
	const speedModel = model({ 'claw-5': 600 });
	const nodes = [m('claw-1', { speedModel }), m('claw-5', { speedModel, liveUnits: 3 })];
	const p = choosePlacement(['claw-1', 'claw-5'], nodes, [], REPO, {
		queuedSec: 5,
		jobName: 'site-tests',
		burnInSlow: 'claw-5',
	});
	assert.equal(p.node, 'claw-1');
});

test('planTick marks the mint that is the burn-in run, and only that one', () => {
	const run = (jobId: number, burnInSlow?: string) => ({
		id: jobId,
		jobId,
		repo: REPO,
		repository: { full_name: REPO },
		event: 'push',
		jobName: 'site-tests',
		labels: [],
		queuedSinceMs: NOW - 5_000,
		...(burnInSlow ? { burnInSlow } : {}),
	});
	const plan = planTick(
		[run(1, 'claw-5'), run(2)],
		fleet(),
		['claw-1', 'claw-5'],
		{ jobIds: new Set(), runIds: new Set() },
		NOW
	);
	assert.deepEqual(
		plan.mint.map((a) => [a.jobId, a.node, a.burnInSlow ?? false]),
		[
			[1, 'claw-5', true],
			[2, 'claw-1', false],
		]
	);
});

test('withBurnInSlow carries the node on a due job, and nothing when no node is slow', () => {
	const job = {
		id: 1,
		jobId: 1,
		repo: REPO,
		repository: { full_name: REPO },
		jobName: 'site-tests',
	};
	assert.equal(withBurnInSlow([job], fleet(), limits, NOW)[0].burnInSlow, 'claw-5');
	const normal: SpeedModel = { ...model(), tierOf: () => 'normal' };
	assert.equal(withBurnInSlow([job], fleet(normal), limits, NOW)[0].burnInSlow, undefined);
});
