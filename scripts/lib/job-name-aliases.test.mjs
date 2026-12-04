/**
 * fleet-manager#190: a display name resolves to the `GITHUB_JOB` it ran as.
 *
 * Placement is asked about GitHub's display name; the per-job floors are keyed
 * on `GITHUB_JOB`. The pairs are observed (job history's display name joined
 * to a job-metrics row on the runner that ran the job), so these tests hold
 * the join and the derivation, and `src/tests/placement-safety.test.ts` holds
 * the lookup.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { deriveJobReserves, jobNameAliases } from './demand-derive.mjs';
import { jobsByRunner } from './reconcile-job-reserves.mjs';

const MiB = 1048576;
const NOW = Date.now();
const at = (daysAgo) => new Date(NOW - daysAgo * 86_400_000).toISOString();
/** One per-job row: `job` is GITHUB_JOB, `name` the display name joined to it. */
const row = (job, name, peakMb, capped = false) => ({
	repo: 'WolffM/c',
	ts: at(1),
	job,
	name,
	peakBytes: peakMb * MiB,
	limitBytes: (capped ? peakMb : peakMb * 4) * MiB,
});

test('#190: the split carries which job id each display name ran as', () => {
	// cardtable, 2026-12-02: forge-e2e capped; the matrix, judge and redeploy jobs never.
	const rows = [
		row('forge-e2e', 'forge-e2e (1)', 8192, true),
		row('publish', 'publish (game-ui, NPMJS_GAME_UI)', 900),
		row('publish', 'publish (ui-shell, NPMJS_UI_SHELL)', 950),
		row('forge-jvm-judge', 'judge forge-jvm', 1200),
		row('dispatch-redeploy', 'dispatch redeploy', 300),
		row('check', 'check', 2000),
		row('unit', null, 2500),
	];
	const e = deriveJobReserves(rows, { repos: ['WolffM/c'], nowMs: NOW, windowDays: 14 }).byRepo[
		'WolffM/c'
	];
	assert.equal(e.lowerBound, true);
	assert.deepEqual(e.jobFloorsMb, { 'forge-e2e': 8192 });
	assert.deepEqual(e.jobNames, {
		'dispatch redeploy': 'dispatch-redeploy',
		'forge-e2e (1)': 'forge-e2e',
		'judge forge-jvm': 'forge-jvm-judge',
		'publish (game-ui, NPMJS_GAME_UI)': 'publish',
		'publish (ui-shell, NPMJS_UI_SHELL)': 'publish',
	});
	assert.ok(!('check' in e.jobNames), 'a display name that is its own id needs no pair');
});

test('#190: a display name seen as two job ids resolves to the higher floor', () => {
	const floors = new Map([['build', 7000]]);
	const own = [
		{ job: 'frontend-build', name: 'build' },
		{ job: 'build', name: 'build' },
	];
	assert.deepEqual(jobNameAliases(own, undefined, floors), { build: 'build' });
	assert.deepEqual(jobNameAliases(own, undefined, new Map([['frontend-build', 7000]])), {
		build: 'frontend-build',
	});
});

test('#190: a kept floor carries its pairs forward, merged with this window', () => {
	const out = jobNameAliases(
		[{ job: 'publish', name: 'publish (x)' }],
		{ 'judge forge-jvm': 'forge-jvm-judge' },
		new Map()
	);
	assert.deepEqual(out, { 'judge forge-jvm': 'forge-jvm-judge', 'publish (x)': 'publish' });
});

test('#190: the join is on the runner, and a runner that served two jobs joins nothing', () => {
	const history = [
		{ repo: 'WolffM/c', runner: 'jit-claw-6-hadoku-cardtabl-j1-r1-1', name: 'unit (1/2)' },
		{ repo: 'WolffM/c', runner: 'jit-claw-6-hadoku-cardtabl-j2-r1-2', name: 'judge forge-jvm' },
		{ repo: 'WolffM/c', runner: 'hokon-standing', name: 'check' },
		{ repo: 'WolffM/c', runner: 'hokon-standing', name: 'deploy' },
		{ repo: 'WolffM/a', runner: 'two-repos', name: 'check' },
		{ repo: 'WolffM/b', runner: 'two-repos', name: 'check' },
		{ runner: 'no-name' },
	]
		.map((r) => JSON.stringify(r))
		.join('\n');
	const byRunner = jobsByRunner(history + '\n{"partial');
	assert.deepEqual(Object.fromEntries(byRunner), {
		'jit-claw-6-hadoku-cardtabl-j1-r1-1': { repo: 'WolffM/c', name: 'unit (1/2)' },
		'jit-claw-6-hadoku-cardtabl-j2-r1-2': { repo: 'WolffM/c', name: 'judge forge-jvm' },
	});
});
