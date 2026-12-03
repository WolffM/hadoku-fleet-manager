import { afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { FINISHED_UNIT_GRACE_MS, stopFinishedUnits } from '../runners/ephemeral-exec-reap.js';
import {
	FINISHED_TTL_MS,
	__resetHintsForTesting,
	finishedRunners,
	forgetFinishedRunner,
	hintStats,
	recordWorkflowJobHint,
} from '../runners/dispatch-hint.js';
import {
	__resetFinishedRunnerLogForTesting,
	appendFinishedRunner,
	finishedRunnersDir,
	readFinishedRunners,
} from '../runners/finished-runner-log.js';
import { fakeShell } from './helpers/fleet-fakes.js';

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), 'finished-runners-'));
	__resetFinishedRunnerLogForTesting();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const NOW = 1_787_797_008_000;
const mins = (n: number) => n * 60_000;
// The 2026-11-21 unit, as hokon named it.
const HOKON = 'jit-hokon-hadoku-cardtable-j136775086827-r44880684892-1795246325';

function recordingShell(units: string[], unreachable: string[] = []) {
	const cmds: { node: string; cmd: string }[] = [];
	const inner = fakeShell({ units });
	const sh = async (node: string, cmd: string) => {
		cmds.push({ node, cmd });
		if (unreachable.includes(node)) return null;
		return inner(node, cmd);
	};
	return { sh, stops: () => cmds.filter((c) => c.cmd.includes('systemctl --user stop')), cmds };
}

const completed = (runnerName: unknown) => ({
	action: 'completed',
	repository: { full_name: 'WolffM/hadoku-cardtable' },
	workflow_job: {
		id: 136775086827,
		run_id: 44880684892,
		labels: ['self-hosted'],
		runner_name: runnerName,
	},
});

test('a completed delivery records its JIT runner, and nothing else does', () => {
	__resetHintsForTesting();
	recordWorkflowJobHint(completed(HOKON), NOW);
	recordWorkflowJobHint(completed('warm-claw-4-hadoku-cardtable-1'), NOW);
	recordWorkflowJobHint(completed(null), NOW); // cancelled before a runner took it
	recordWorkflowJobHint({ ...completed('jit-claw-6-x-j1-r2-3'), action: 'in_progress' }, NOW);
	assert.deepEqual([...finishedRunners(NOW).keys()], [HOKON]);
	assert.equal(hintStats(NOW).finished, 1);
	// A completed job is still not a dispatch hint.
	assert.equal(hintStats(NOW).accepted, 0);
});

test('the record expires, so a name that is never settled cannot pin the map', () => {
	__resetHintsForTesting();
	recordWorkflowJobHint(completed(HOKON), NOW);
	assert.equal(finishedRunners(NOW + 25 * 60 * 60_000).size, 0);
});

test('a unit still running past the grace after GitHub closed its job is stopped', async () => {
	const h = recordingShell([HOKON]);
	const r = await stopFinishedUnits(['hokon'], h.sh, new Map([[HOKON, NOW - mins(11)]]), NOW);
	assert.deepEqual(r.stopped, [HOKON]);
	assert.deepEqual(r.settled, [HOKON]);
	assert.equal(h.stops().length, 1);
	assert.equal(h.stops()[0]!.node, 'hokon');
	assert.ok(h.stops()[0]!.cmd.includes(HOKON));
});

test('inside the grace nothing is touched, and the node is not even probed', async () => {
	const h = recordingShell([HOKON]);
	const r = await stopFinishedUnits(
		['hokon'],
		h.sh,
		new Map([[HOKON, NOW - FINISHED_UNIT_GRACE_MS + 1000]]),
		NOW
	);
	assert.deepEqual(r, { stopped: [], settled: [], unreachable: [] });
	assert.equal(h.cmds.length, 0);
});

test('a unit that already exited is settled without a stop', async () => {
	const h = recordingShell([]);
	const r = await stopFinishedUnits(['hokon'], h.sh, new Map([[HOKON, NOW - mins(30)]]), NOW);
	assert.deepEqual(r.stopped, []);
	assert.deepEqual(r.settled, [HOKON], 'answered once, then forgotten');
	assert.equal(h.stops().length, 0);
});

test('an unreachable node is "could not look": the name stays for the next sweep', async () => {
	const h = recordingShell([HOKON], ['hokon']);
	const r = await stopFinishedUnits(['hokon'], h.sh, new Map([[HOKON, NOW - mins(30)]]), NOW);
	assert.deepEqual(r.settled, []);
	assert.deepEqual(r.unreachable, ['hokon']);
	assert.equal(h.stops().length, 0);
});

test('claw-1 never claims a claw-10 unit', async () => {
	const unit = 'jit-claw-10-hadoku-site-j5-r6-1795246325';
	const h = recordingShell([unit]);
	await stopFinishedUnits(['claw-1', 'claw-10'], h.sh, new Map([[unit, NOW - mins(30)]]), NOW);
	assert.deepEqual(
		h.stops().map((c) => c.node),
		['claw-10']
	);
});

// fleet-manager#203, as it happened on 2026-12-03: instance a held the leader
// lock and received the completed deliveries for claw-8's two lane-stolen
// units at 18:19:46Z and 18:21:55Z, then restarted for a deploy at 18:24:55Z.
// b took the lock with an empty map, and both units ran until ~20:58Z.
const CLAW8_A = 'jit-claw-8-hadoku_site-j144469042504-r47166811203-1796320179';
const CLAW8_B = 'jit-claw-8-hadoku_site-j144470236458-r47167146218-1796320299';
const at = (iso: string) => Date.parse(iso);

function receive(name: string, nowMs: number): void {
	const v = recordWorkflowJobHint(completed(name), nowMs);
	assert.equal(v.accepted, false);
	assert.ok(!v.accepted && v.finishedRunner === name, 'the verdict hands the name to the caller');
	// What index.ts's hintWorkflowJob does with it.
	appendFinishedRunner({ name, receivedAtMs: nowMs }, root);
}

test('#203: a completion the previous leader received is stopped by the next one', async () => {
	__resetHintsForTesting();
	receive(CLAW8_A, at('2026-12-03T18:19:46Z'));
	receive(CLAW8_B, at('2026-12-03T18:21:55Z'));
	// SIGINT for the deploy: process a's memory is gone. b sweeps.
	__resetHintsForTesting();
	const sweepAt = at('2026-12-03T18:33:00Z');
	assert.equal(finishedRunners(sweepAt).size, 0, 'b received neither delivery itself');
	const shared = readFinishedRunners(sweepAt, FINISHED_TTL_MS, root);
	const h = recordingShell([CLAW8_A, CLAW8_B]);
	const r = await stopFinishedUnits(
		['claw-8', 'claw-9'],
		h.sh,
		finishedRunners(sweepAt, shared.finished),
		sweepAt
	);
	assert.deepEqual(r.stopped.sort(), [CLAW8_A, CLAW8_B].sort());
	assert.deepEqual(
		h.stops().map((c) => c.node),
		['claw-8', 'claw-8']
	);
});

test('a name the reap settled does not come back from the record', () => {
	__resetHintsForTesting();
	receive(CLAW8_A, NOW);
	const later = NOW + mins(11);
	const shared = readFinishedRunners(later, FINISHED_TTL_MS, root).finished;
	assert.ok(finishedRunners(later, shared).has(CLAW8_A));
	forgetFinishedRunner(CLAW8_A, later);
	assert.equal(finishedRunners(later + mins(1), shared).has(CLAW8_A), false);
});

test('the record keeps the EARLIEST delivery, drops past the TTL, and counts a torn line', () => {
	appendFinishedRunner({ name: CLAW8_A, receivedAtMs: NOW + 5_000 }, root);
	appendFinishedRunner({ name: CLAW8_A, receivedAtMs: NOW }, root);
	appendFinishedRunner({ name: HOKON, receivedAtMs: NOW - FINISHED_TTL_MS - 1 }, root);
	const dir = finishedRunnersDir(root);
	appendFileSync(join(dir, readdirSync(dir).sort().at(-1)!), '{"name":"jit-x","at');
	const r = readFinishedRunners(NOW + 10_000, FINISHED_TTL_MS, root);
	assert.deepEqual([...r.finished], [[CLAW8_A, NOW]]);
	assert.equal(r.torn, 1);
	assert.deepEqual(r.unreadable, []);
});

test('a missing record is no rows, and days past retention are pruned on append', () => {
	assert.equal(readFinishedRunners(NOW, FINISHED_TTL_MS, root).finished.size, 0);
	appendFinishedRunner({ name: CLAW8_A, receivedAtMs: NOW - 3 * 86_400_000 }, root);
	__resetFinishedRunnerLogForTesting();
	appendFinishedRunner({ name: CLAW8_B, receivedAtMs: NOW }, root);
	assert.equal(readdirSync(finishedRunnersDir(root)).length, 1);
});
