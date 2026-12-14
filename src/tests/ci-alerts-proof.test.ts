/**
 * fleet-manager#266: a bootcamp proof dispatch is not the workflow's state.
 *
 * Since 549d648 (2026-12-10) bootcamp proves `docker` by dispatching
 * brave-quartet's `publish-server-image.yml` on a proof runner. The proofs
 * that failed on claw-1 and claw-2 on 12-11 (48786847947, 48788101263) were
 * booked "CI broken — brave-quartet / publish-server-image" while no real
 * publish had run since a green v0.1.8.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { runCiAlerts } from '../ci-alerts.js';
import type { CiRun } from '../ci-alerts-decide.js';
import { __setHostForTesting, stateDir } from '../host.js';
import { isAnyProofRunnerName } from '../lib/jit-naming.js';
import { testHost } from './install-test-host.js';
import { ghRun, withTempHost } from './helpers/ci-alerts-rig.js';

const TARGET = {
	owner: 'WolffM',
	repo: 'brave-quartet',
	workflow: 'publish-server-image.yml',
	label: 'brave-quartet / publish-server-image',
};
const PROOF_RUNNER = 'jit-claw-1-proof-brave-quartet-j0-r0-1797124488';

async function tick(runs: CiRun[], jobsOf: (id: number) => unknown) {
	const booked: string[] = [];
	const out = await withTempHost(async (manifests, log) => {
		writeFileSync(
			join(manifests, 'ci-watch.generated.json'),
			JSON.stringify({ targets: [TARGET] })
		);
		__setHostForTesting({
			...testHost,
			manifestDir: manifests,
			stateDir: stateDir(),
			logger: {
				info: (m: string) => log.info.push(m),
				warn: (m: string) => log.warn.push(m),
				error: () => undefined,
			},
			alerts: {
				post: () => {
					throw new Error('ci-alerts must not page Discord');
				},
				recordQuietly: (content: string) => {
					booked.push(content);
				},
			},
		});
		const ghGet = async <T>(path: string): Promise<T | null> => {
			if (path === '') return await Promise.resolve({ default_branch: 'main' } as T);
			if (path.startsWith('/actions/runs?'))
				return await Promise.resolve({ workflow_runs: runs } as T);
			const m = /^\/actions\/runs\/(\d+)\/jobs/.exec(path);
			if (m) return await Promise.resolve(jobsOf(Number(m[1])) as T);
			throw new Error(`unexpected path ${path}`);
		};
		const summary = await runCiAlerts('tok', ghGet);
		return { summary, warn: [...log.warn] };
	});
	return { ...out, booked };
}

const ended = () => new Date(Date.now() - 60_000).toISOString();
const dispatched = (id: number, conclusion: string): CiRun => ({
	...ghRun(id, conclusion, ended(), ended(), TARGET.workflow),
	event: 'workflow_dispatch',
	head_branch: 'main',
});

test('isAnyProofRunnerName: a proof name for any node, never a real mint', () => {
	assert.equal(isAnyProofRunnerName(PROOF_RUNNER), true);
	assert.equal(isAnyProofRunnerName('jit-claw-10-proof-hadoku-watchparty-j0-r0-1797253029'), true);
	assert.equal(
		isAnyProofRunnerName('jit-claw-4-hadoku-cardtabl-j151023360197-r49096075604-1797158769'),
		false
	);
	assert.equal(isAnyProofRunnerName('warm-claw-2-brave-quartet'), false);
});

test('a failed proof dispatch books nothing and is counted as a proof', async () => {
	const { summary, booked } = await tick([dispatched(48786847947, 'failure')], () => ({
		jobs: [{ runner_name: PROOF_RUNNER }],
	}));
	// MUTATION: drop the proof skip and this books "CI broken".
	assert.deepEqual(booked, []);
	assert.equal(summary.proof, 1);
	assert.equal(summary.evaluated, 0);
});

test('a dispatched run on an ordinary runner is still the workflow, and breaks it', async () => {
	const { summary, booked } = await tick([dispatched(5001, 'failure')], () => ({
		jobs: [{ runner_name: 'jit-claw-1-brave-quartet-j1-r5001-1797124488' }],
	}));
	assert.equal(summary.proof, 0);
	assert.ok(booked.some((b) => b.includes('CI broken')));
});

test('unreadable jobs hold the run for the next tick, never pass it as a proof', async () => {
	const { summary, booked, warn } = await tick([dispatched(5002, 'failure')], () => null);
	assert.deepEqual(booked, []);
	assert.equal(summary.proof, 0);
	assert.equal(summary.unreadable, 1);
	assert.ok(warn.some((w) => w.includes('could not tell whether dispatched run 5002')));
});
