/**
 * The cut-off risk (fleet-manager#77): the cap a kind's own cancels teach, the
 * placement the rule would refuse, and the shadow note a decision carries.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { JobRecord } from '../job-history-store.js';
import { CUT_OFF_ENFORCED, CUT_OFF_MARGIN, cutOffNote, kindCaps } from '../runners/cut-off-risk.js';
import type { SpeedModel } from '../runners/speed-tier.js';
import { JitDecisionBook } from '../runners/decision-log-record.js';
import {
	__resetDecisionLogForTesting,
	__restoreDecisionSinkForTesting,
	__setDecisionSinkForTesting,
} from '../runners/decision-log.js';

const NODES = ['claw-1', 'claw-2', 'claw-4', 'claw-5', 'hokon'];
const NOW = Date.parse('2026-12-09T00:00:00Z');
const SINCE = NOW - 14 * 86_400_000;
const REPO = 'WolffM/dataplatform-fixture';
let id = 1;

function rec(
	node: string,
	conclusion: string,
	runSec: number,
	name = 'pytest (1/3)',
	runner?: string
): JobRecord {
	const jobId = id++;
	return {
		repo: REPO,
		runId: 7000 + jobId,
		jobId,
		name,
		runner: runner ?? `jit-${node}-dataplatform-fixture-j${jobId}-r1-1`,
		labels: ['self-hosted'],
		startedAt: new Date(NOW - 86_400_000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
		durationSec: runSec + 10,
		runSec,
		conclusion,
	};
}

/** The 12-08 shape: ~600 s shards elsewhere, claw-5 at 1,260 s and cut off at 1,502 s. */
const history = (): JobRecord[] => [
	rec('claw-1', 'success', 610),
	rec('claw-2', 'success', 590, 'pytest (2/3)'),
	rec('claw-4', 'success', 600, 'pytest (3/3)'),
	rec('claw-5', 'success', 1260),
	rec('claw-5', 'cancelled', 1502, 'pytest (3/3)'),
	// Superseded early: no evidence of the cap.
	rec('claw-2', 'cancelled', 90),
];

const model = (extra: number | null): SpeedModel =>
	({ expectedExtraSec: () => extra }) as unknown as SpeedModel;

void test('a kind learns its cap from a cancel past every success, and only then', () => {
	const caps = kindCaps(history(), NODES, SINCE);
	const kind = [...caps.values()];
	assert.equal(kind.length, 1);
	assert.equal(kind[0].capSec, 1502);
	assert.equal(kind[0].cuts, 1);
	// Only early cancels: a superseded run teaches no cap.
	assert.equal(
		kindCaps(
			history()
				.slice(0, 4)
				.concat(rec('claw-2', 'cancelled', 90)),
			NODES,
			SINCE
		).size,
		0
	);
	// A proof runner's cancel is a canary, not the kind's cap.
	const proof = rec(
		'claw-5',
		'cancelled',
		1502,
		'pytest (1/3)',
		'jit-claw-5-proof-dataplatform-fixture-j0-r0-1'
	);
	assert.equal(kindCaps(history().slice(0, 4).concat(proof), NODES, SINCE).size, 0);
});

void test('a node expected past the margin of the cap is noted; one under it is not', () => {
	const caps = kindCaps(history(), NODES, SINCE);
	// Others' median 600 + 660 extra = 1,260, 84% of 1,502.
	const note = cutOffNote(caps, model(660), 'claw-5', REPO, 'pytest (2/3)');
	assert.ok(note);
	assert.equal(note.enforced, CUT_OFF_ENFORCED);
	assert.equal(CUT_OFF_ENFORCED, false);
	assert.equal(note.expectedSec, 1260);
	assert.equal(note.capSec, 1502);
	assert.match(
		note.why,
		/expected ~1260s on claw-5, 84% of its learned cut-off 1502s \(1 run\(s\)/
	);
	// MUTATION: dropping the margin check notes this one too.
	const under = Math.floor(CUT_OFF_MARGIN * 1502) - 600 - 1;
	assert.equal(cutOffNote(caps, model(under), 'claw-5', REPO, 'pytest (2/3)'), null);
	// No speed estimate, or no model: nothing to judge by.
	assert.equal(cutOffNote(caps, model(null), 'claw-5', REPO, 'pytest (2/3)'), null);
	assert.equal(cutOffNote(caps, undefined, 'claw-5', REPO, 'pytest (2/3)'), null);
	// A kind with no learned cap is never judged.
	assert.equal(cutOffNote(caps, model(5000), 'claw-5', REPO, 'lint'), null);
});

void test('fewer than three successes on other claws is no baseline', () => {
	const thin = history().filter((r) => r.runner.includes('claw-4') === false);
	assert.equal(
		cutOffNote(kindCaps(thin, NODES, SINCE), model(900), 'claw-5', REPO, 'pytest (1/3)'),
		null
	);
});

void test('a placed decision carries the cut-off note; one on a safe node carries none', () => {
	__resetDecisionLogForTesting();
	const rows: { jobId: number | null; cutOff?: unknown }[] = [];
	__setDecisionSinkForTesting((rs) => rows.push(...rs));
	try {
		const note = { enforced: false, expectedSec: 1260, capSec: 1502, why: 'claw-5 cut off' };
		const book = new JitDecisionBook(NOW, NODES, undefined, undefined, (n) =>
			n === 'claw-5' ? note : null
		);
		const placed = (jobId: number, node: string) =>
			book.observe({
				run: { id: jobId, jobId, jobName: 'pytest (2/3)', repo: REPO },
				passIndex: 0,
				outcome: 'placed',
				candidates: [],
				placed: { heavy: false, passed: [], node, viaAffinity: false },
			});
		placed(1, 'claw-5');
		placed(2, 'claw-1');
		book.flush();
		assert.deepEqual(rows.find((r) => r.jobId === 1)?.cutOff, note);
		assert.equal(rows.find((r) => r.jobId === 2)?.cutOff, undefined);
	} finally {
		__restoreDecisionSinkForTesting();
	}
});
