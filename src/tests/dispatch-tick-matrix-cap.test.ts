/**
 * #294 at the tick: a matrix leg its own run's `max-parallel` holds is not
 * minted for once the cap is learned, and is minted for before it is.
 * cardtable run 49096075604 (2026-12-13) minted for `forge-jvm (4)` ten times.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { runDispatchTick } from '../runners/dispatch-tick.js';
import { __resetMatrixCapForTesting, noteIdleBeside } from '../runners/matrix-cap.js';
import {
	base,
	harness,
	NOW,
	queued,
	recordingHost,
	installDispatchTickRig,
} from './helpers/dispatch-tick-rig.js';

installDispatchTickRig();
beforeEach(() => __resetMatrixCapForTesting());

const LABELS = ['self-hosted', 'hadoku-builder'];
const leg = (n: number, status: string, startedAgoMs?: number) => ({
	id: 9000 + n,
	name: `forge-jvm (${n})`,
	status,
	labels: LABELS,
	created_at: new Date(NOW - 20 * 60_000).toISOString(),
	started_at: startedAgoMs === undefined ? null : new Date(NOW - startedAgoMs).toISOString(),
	completed_at: null,
	runner_name: status === 'in_progress' ? 'jit-claw-1-x' : null,
});
const JOBS = [
	leg(1, 'in_progress', 10 * 60_000),
	leg(2, 'queued'),
	leg(3, 'queued'),
	leg(4, 'queued'),
];

/** The jobs endpoint answers with `total_count`, as GitHub's does. */
function wholeHarness(jobs: unknown[]) {
	const h = harness([queued(1, 20 * 60_000)], jobs);
	const gh = {
		...h.gh,
		get: async (path: string, token?: string, repo?: string) => {
			if (path.endsWith('/jobs')) {
				h.gh.calls.push(path);
				return { total_count: jobs.length, jobs };
			}
			return h.gh.get(path, token, repo);
		},
	};
	return { ...h, gh };
}

test('#294: before any runner was declined, the queued legs are minted for', async () => {
	const h = wholeHarness(JOBS);
	const r = await runDispatchTick(base(), 'tok', h.gh, h.sh, NOW);
	assert.ok(r.minted > 0, 'an uncapped matrix the fleet is short for still gets runners');
});

test('#294: once a runner sat idle beside a leg, no leg of the full family is minted for', async () => {
	const rec = recordingHost();
	noteIdleBeside('WolffM/hadoku-rally', 9004, NOW - 60_000);
	const h = wholeHarness(JOBS);
	const r = await runDispatchTick(base(), 'tok', h.gh, h.sh, NOW);
	// MUTATION: drop the cap-held filter in the tick and this mints.
	assert.equal(r.minted, 0);
	assert.ok(!h.calls.some((c) => c.includes('generate-jitconfig')));
	assert.ok(
		rec.infos.some((i) => i.includes('not minting for 3 queued leg(s)') && i.includes('forge-jvm')),
		'said once, with the family'
	);
	assert.ok(
		!rec.infos.some((i) => i.includes('have no job waiting')),
		'a run its own cap holds is not a blocked run'
	);
});
