/**
 * #294: job history ages a leg of a matrix family whose cap the dispatcher
 * learned from its RELEASE, not its creation. cardtable run 49096075604
 * (2026-12-13) recorded 41,601 s of queue across its 12 capped legs;
 * `forge-jvm (4)` alone read queueSec 5175 while it waited on its siblings.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { jobRecords } from '../job-history-store.js';
import { ingestRuns } from '../job-history-ingest.js';
import { matrixFamily, matrixReleasedAt } from '../lib/matrix-hold.js';
import { appendMatrixCap, MATRIX_CAPS_FILE } from '../runners/matrix-cap-record.js';
import { stateDir } from '../host.js';
import { at, installJobHistoryRig } from './helpers/job-history-rig.js';

installJobHistoryRig();
beforeEach(() => rmSync(join(stateDir(), MATRIX_CAPS_FILE), { force: true }));

const REPO = 'WolffM/hadoku-cardtable';
const RUN = 49096075604;
const LABELS = ['self-hosted', 'hadoku-builder', 'jdk21', 'lane-forge'];
const FAMILY = matrixFamily({ name: 'forge-jvm (1)', labels: LABELS })!;

/** Four shards, all created at 0, run one after another behind a cap of 1. */
const leg = (n: number, start: number, end: number, runner = `jit-claw-4-x-j${n}-r${RUN}-1`) => ({
	id: 151023360190 + n,
	name: `forge-jvm (${n})`,
	labels: LABELS,
	runner_name: runner,
	status: 'completed',
	created_at: at(0),
	started_at: at(start),
	completed_at: at(end),
	conclusion: 'success',
});
const SERIAL = [leg(1, 30, 1800), leg(2, 1802, 3000), leg(3, 3001, 4400), leg(4, 4410, 5900)];

test('matrixReleasedAt: each capped leg is released by the end of the sibling before it', () => {
	const r = matrixReleasedAt(SERIAL, (k) => (k === FAMILY ? 1 : undefined));
	assert.equal(r.has(SERIAL[0].id), false, 'the first leg was never held');
	assert.equal(r.get(SERIAL[1].id), Date.parse(at(1800)));
	assert.equal(r.get(SERIAL[3].id), Date.parse(at(4400)));
});

test('matrixReleasedAt: a family with no learned cap is left alone', () => {
	assert.equal(matrixReleasedAt(SERIAL, () => undefined).size, 0);
});

test('ingest: a leg of a learned-cap family is queued from its release, the rest is matrixHeldSec', async () => {
	appendMatrixCap(
		{ repo: REPO, runId: RUN, family: FAMILY, cap: 1, at: at(600) },
		Date.parse(at(600))
	);
	await ingestRuns(REPO, [{ id: RUN, status: 'completed' }], () =>
		Promise.resolve({ jobs: SERIAL })
	);
	const byName = new Map(jobRecords().map((r) => [r.name, r]));
	assert.equal(byName.get('forge-jvm (1)')!.queueSec, 30);
	assert.equal(byName.get('forge-jvm (1)')!.matrixHeldSec, undefined);
	// MUTATION: age from creation and this reads 4410.
	assert.equal(byName.get('forge-jvm (4)')!.queueSec, 10);
	assert.equal(byName.get('forge-jvm (4)')!.matrixHeldSec, 4400);
	const total = [...byName.values()].reduce((s, r) => s + (r.queueSec ?? 0), 0);
	assert.equal(total, 30 + 2 + 1 + 10);
});

test('ingest: with no learned cap, a matrix leg is aged from its creation as before', async () => {
	await ingestRuns(REPO, [{ id: RUN, status: 'completed' }], () =>
		Promise.resolve({ jobs: SERIAL })
	);
	const four = jobRecords().find((r) => r.name === 'forge-jvm (4)')!;
	assert.equal(four.queueSec, 4410);
	assert.equal(four.matrixHeldSec, undefined);
});
