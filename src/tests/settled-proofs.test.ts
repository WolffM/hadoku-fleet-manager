import assert from 'node:assert/strict';
import { test } from 'node:test';

import { capability } from '../lib/capability-registry.js';
import { type ProofRecord, settledChanges } from '../lib/workload-gate.js';

const rec = (node: string, durationSec: number, at: string, over: Partial<ProofRecord> = {}) => ({
	node,
	capability: 'docker',
	runId: 1,
	runner: null,
	conclusion: 'success',
	durationSec,
	evidenceMatched: true,
	budgetSec: null,
	verdict: 'pass' as const,
	why: 'pass (budget unbootstrapped: 0/2 proven node(s))',
	at,
	...over,
});
const docker = capability('docker')!;

void test('the first claw of a round is judged once the others have run', () => {
	const changes = settledChanges(docker, [
		rec('slow', 126, '2026-12-22T01:00:00Z'),
		rec('a', 29, '2026-12-22T02:00:00Z'),
		rec('b', 40, '2026-12-22T03:00:00Z'),
		rec('c', 32, '2026-12-22T04:00:00Z'),
	]);
	assert.deepEqual(
		changes.map((c) => [c.node, c.recorded, c.settled]),
		[['slow', 'pass', 'fail']]
	);
});

void test('a fail that was only early turns into a pass; a job that failed is never rescued', () => {
	const changes = settledChanges(docker, [
		rec('early', 40, '2026-12-22T01:00:00Z', { verdict: 'fail', why: '0.7 min against 0.5' }),
		rec('a', 38, '2026-12-22T02:00:00Z'),
		rec('b', 41, '2026-12-22T03:00:00Z'),
		rec('broken', 10, '2026-12-22T03:00:00Z', { verdict: 'fail', conclusion: 'failure' }),
	]);
	assert.deepEqual(
		changes.map((c) => [c.node, c.settled]),
		[['early', 'pass']]
	);
});

void test('peers outside the round, or too few of them, leave the recorded verdict alone', () => {
	const slow = rec('slow', 126, '2026-12-12T01:00:00Z');
	const later = [rec('a', 29, '2026-12-22T02:00:00Z'), rec('b', 40, '2026-12-22T03:00:00Z')];
	assert.deepEqual(settledChanges(docker, [slow, ...later]), []);
	assert.deepEqual(settledChanges(docker, [slow, rec('a', 29, '2026-12-12T02:00:00Z')]), []);
	// The pinned general-CI canary compares across a month (`peerDays`).
	const as = (r: ProofRecord): ProofRecord => ({ ...r, capability: 'hadoku-builder' });
	assert.equal(settledChanges(capability('hadoku-builder')!, [slow, ...later].map(as)).length, 1);
});
