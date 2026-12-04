import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { runDispatchTick } from '../runners/dispatch-tick.js';
import { RECOVERY_INTERVAL_MS, MAX_RECOVERY_PROBES } from '../runners/dispatch-tick-config.js';
import { __restartPollCacheForTesting } from '../runners/dispatch-tick-reset.js';
import { recordWorkflowJobHint, __resetHintsForTesting } from '../runners/dispatch-hint.js';
import { flushWrites } from '../lib/atomic-json.js';
import { fakeGh, fakeShell } from './helpers/fleet-fakes.js';
import {
	base,
	harness,
	NOW,
	queued,
	recordingHost,
	installDispatchTickRig,
} from './helpers/dispatch-tick-rig.js';

installDispatchTickRig();
beforeEach(() => __resetHintsForTesting());

// ---------------------------------------------------------------------------
// fleet-manager#208: past the hour is not stuck
// ---------------------------------------------------------------------------
//
// A 10-shard forge-e2e matrix waits for six jdk21 slots and each shard takes
// about 40 minutes, so the run crosses the hour with shards simply in line.
// Run 47277091821 crossed at 06:53Z on 2026-12-04 with four waiting, and from
// then on got one placement attempt per 10 minutes. The jobs probe decides
// now: a job some node can take keeps the run on every pass.

const PASS_MS = 15_000;
const THREE_HOURS = 3 * 3_600_000;
const jobsProbes = (calls: string[]) => calls.filter((c) => c.endsWith('/jobs')).length;
/** A waiting job only a node carrying `gpu-none` could take; the rig's node does not. */
const nobodysJob = { id: 1, status: 'queued', labels: ['self-hosted', 'gpu-none'] };

test('a past-hour run with a job a node can take is queued: probed every pass, never stuck', async () => {
	const log = recordingHost();
	const h = harness([queued(1, THREE_HOURS)]);
	for (let i = 0; i < 6; i++) {
		await runDispatchTick(base(), 'tok', h.gh, h.sh, NOW + i * PASS_MS);
	}
	assert.equal(jobsProbes(h.calls), 6, 'one probe per pass, like a run under the hour');
	assert.equal(log.stuck().length, 0, 'waiting in line is not stuck');
});

test('a past-hour run whose job no node carries the labels for is stuck: recovery clock, announced once', async () => {
	const log = recordingHost();
	const h = harness([queued(1, THREE_HOURS)], [nobodysJob]);
	for (let i = 0; i < 6; i++) {
		await runDispatchTick(base(), 'tok', h.gh, h.sh, NOW + i * PASS_MS);
	}
	assert.equal(jobsProbes(h.calls), 1, 'probed once to learn it, then left to its interval');
	assert.equal(log.stuck().length, 1);
	assert.match(log.stuck()[0], /WolffM\/hadoku-rally#1/);
	await runDispatchTick(base(), 'tok', h.gh, h.sh, NOW + RECOVERY_INTERVAL_MS);
	assert.equal(jobsProbes(h.calls), 2, 'and re-probed when its own interval runs out');
});

test('a stuck run becomes queued the moment a probe finds a job a node can take', async () => {
	const log = recordingHost();
	let jobs: unknown[] = [];
	const calls: string[] = [];
	const gh = {
		...fakeGh(),
		get: async (path: string) => {
			if (path.includes('status=queued')) return { workflow_runs: [queued(1, THREE_HOURS)] };
			if (path.endsWith('/jobs')) {
				calls.push(path);
				return { jobs };
			}
			return { runners: [] };
		},
	};
	const sh = fakeShell();
	await runDispatchTick(base(), 'tok', gh as never, sh, NOW);
	assert.equal(log.stuck().length, 1, 'nothing waiting: stuck');
	// A `needs:` job is created in the old run, as the `judge` job was at 07:25Z.
	jobs = [{ id: 2, status: 'queued', labels: ['self-hosted', 'hadoku-builder'] }];
	await runDispatchTick(base(), 'tok', gh as never, sh, NOW + RECOVERY_INTERVAL_MS);
	assert.equal(log.cleared().length, 1, 'the recovery probe clears it, and says so');
	await runDispatchTick(base(), 'tok', gh as never, sh, NOW + RECOVERY_INTERVAL_MS + PASS_MS);
	assert.equal(calls.length, 3, 'queued from then on: probed on the very next pass');
});

test('a hint naming a stuck run probes it at once, not on its interval', async () => {
	// The late job's own `workflow_job` delivery is the news; waiting out the
	// interval would charge it up to ten minutes for nothing.
	const log = recordingHost();
	let jobs: unknown[] = [];
	const calls: string[] = [];
	const gh = {
		...fakeGh(),
		get: async (path: string) => {
			if (path.includes('status=queued')) return { workflow_runs: [queued(1, THREE_HOURS)] };
			if (path.endsWith('/jobs')) {
				calls.push(path);
				return { jobs };
			}
			return { runners: [] };
		},
	};
	const sh = fakeShell();
	await runDispatchTick(base(), 'tok', gh as never, sh, NOW);
	assert.equal(log.stuck().length, 1);
	jobs = [{ id: 2, status: 'queued', labels: ['self-hosted', 'hadoku-builder'] }];
	const at = NOW + 2 * PASS_MS;
	recordWorkflowJobHint(
		{
			action: 'queued',
			repository: { full_name: 'WolffM/hadoku-rally' },
			workflow_job: {
				id: 2,
				run_id: 1,
				status: 'queued',
				created_at: new Date(at - 1_000).toISOString(),
				labels: ['self-hosted', 'hadoku-builder'],
			},
		},
		at
	);
	const r = await runDispatchTick(base(), 'tok', gh as never, sh, at);
	assert.equal(calls.length, 2, 'the hint bought a probe inside the interval');
	assert.equal(r.minted, 1, 'and the job it found was minted for');
});

test('only MAX_RECOVERY_PROBES unknown past-hour runs per repo are probed in one pass', async () => {
	// A restart forgets every verdict; the cap is what keeps that from being a
	// burst of one call per past-hour run at once.
	const runs = Array.from({ length: MAX_RECOVERY_PROBES + 3 }, (_, i) =>
		queued(i + 1, THREE_HOURS)
	);
	const h = harness(runs, [nobodysJob]);
	await runDispatchTick(base(), 'tok', h.gh, h.sh, NOW);
	assert.equal(jobsProbes(h.calls), MAX_RECOVERY_PROBES);
	await runDispatchTick(base(), 'tok', h.gh, h.sh, NOW + PASS_MS);
	assert.equal(jobsProbes(h.calls), MAX_RECOVERY_PROBES + 3, 'the rest on the next pass');
	await runDispatchTick(base(), 'tok', h.gh, h.sh, NOW + 2 * PASS_MS);
	assert.equal(jobsProbes(h.calls), MAX_RECOVERY_PROBES + 3, 'then all are on their interval');
});

test('a run with no verdict yet is neither announced nor cleared', async () => {
	// After a restart the book still names it but no probe has spoken. An
	// unreadable probe is "could not look", not "a node can take it".
	const log = recordingHost();
	let readable = true;
	const gh = {
		...fakeGh(),
		get: async (path: string) => {
			if (path.includes('status=queued')) return { workflow_runs: [queued(1, THREE_HOURS)] };
			if (path.endsWith('/jobs')) {
				if (!readable) throw new Error('502');
				return { jobs: [nobodysJob] };
			}
			return { runners: [] };
		},
	};
	const sh = fakeShell();
	await runDispatchTick(base(), 'tok', gh as never, sh, NOW);
	assert.equal(log.stuck().length, 1);
	await flushWrites();
	__restartPollCacheForTesting();
	readable = false;
	for (let i = 1; i < 4; i++) {
		await runDispatchTick(base(), 'tok', gh as never, sh, NOW + i * PASS_MS);
	}
	assert.equal(log.cleared().length, 0, 'an unanswered probe clears nothing');
	assert.equal(log.stuck().length, 1, 'and announces nothing again');
});
