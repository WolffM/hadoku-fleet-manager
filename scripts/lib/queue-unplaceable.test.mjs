/**
 * fleet-manager#197: a run past the stuck ceiling that the dispatcher refused
 * on every node, while it placed other work, is `unplaceable`, not
 * "the fleet stopped serving". On 2026-12-03 dataplatform's first vibeCheck
 * run (47086788741) was worded an outage for 77 sweeps while the dispatcher
 * placed 112 jobs an hour.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { summariseQueue, queueFindings } from './queue-health.mjs';
import {
	SERVING_WINDOW_MS,
	describeRefusals,
	dispatcherVerdicts,
	markUnplaceable,
} from './queue-unplaceable.mjs';

const NOW = Date.now();
const at = (sec) => new Date(NOW - sec * 1000).toISOString();
const RUN = 47086788741;
const LABEL = 'does not carry self-hosted, hadoku-builder, avx2';
const refused = [
	...['claw-1', 'claw-3', 'claw-4', 'claw-5', 'claw-6', 'claw-9', 'claw-10', 'hokon'].map(
		(node) => ({ node, reason: LABEL })
	),
	{
		node: 'claw-2',
		reason:
			"placement: this repo's known floor is 8192MB — every run that produced it was itself capped",
	},
	{ node: 'claw-8', reason: 'at capacity: 2/2 in flight' },
];
const refusedRow = (sec, kind = 'unplaceable') => ({ at: at(sec), kind, runId: RUN, refused });
const placedRow = (sec, runId = 47100000000) => ({
	at: at(sec),
	kind: 'placed',
	runId,
	refused: [],
});

test('refused on every node while other work is placed: unplaceable, with the refusals', () => {
	const v = dispatcherVerdicts([refusedRow(2400), placedRow(60)], [String(RUN)], NOW);
	assert.deepEqual([...v.keys()], [String(RUN)]);
	assert.equal(v.get(String(RUN)).kind, 'unplaceable');
	assert.match(v.get(String(RUN)).refusals, /^8 nodes: does not carry .*avx2; claw-2: placement/);
});

test('a `held` row is the same refusal under the probe backoff', () => {
	const v = dispatcherVerdicts([refusedRow(600, 'held'), placedRow(60)], [RUN], NOW);
	assert.equal(v.get(String(RUN))?.kind, 'held');
});

test('no other placement in the window: not unplaceable — that is the outage shape', () => {
	assert.equal(dispatcherVerdicts([refusedRow(60)], [RUN], NOW).size, 0, 'nothing placed');
	const stale = placedRow(SERVING_WINDOW_MS / 1000 + 60);
	assert.equal(
		dispatcherVerdicts([stale, refusedRow(60)], [RUN], NOW).size,
		0,
		'placed too long ago'
	);
	const ownOnly = placedRow(60, RUN);
	assert.equal(
		dispatcherVerdicts([ownOnly, refusedRow(30)], [RUN], NOW).size,
		0,
		'placing this run itself is not serving others'
	);
});

test('only the LATEST row counts: a run since placed, or never looked at, stays stranded', () => {
	const placedSince = { ...placedRow(30, RUN) };
	assert.equal(
		dispatcherVerdicts([refusedRow(600), placedSince, placedRow(20)], [RUN], NOW).size,
		0
	);
	assert.equal(dispatcherVerdicts([placedRow(60)], [RUN], NOW).size, 0);
	assert.equal(
		dispatcherVerdicts([{ ...refusedRow(60), refused: [] }, placedRow(30)], [RUN], NOW).size,
		0,
		'a refusal naming no node proves nothing'
	);
});

test('describeRefusals groups by reason, most nodes first, and cuts a long reason', () => {
	const s = describeRefusals([
		{ node: 'a', reason: 'x' },
		{ node: 'b', reason: 'y'.repeat(200) },
		{ node: 'c', reason: 'x' },
		{ node: 'd', reason: 'x' },
	]);
	assert.match(s, /^3 nodes: x; b: y+…$/);
	assert.ok(s.length < 120);
});

test('summariseQueue: the marked run goes to unplaceable, an unmarked one stays stranded', () => {
	const runs = [
		{ repo: 'WolffM/hadoku-dataplatform', id: String(RUN), createdAt: at(26863) },
		{ repo: 'WolffM/other', id: '1', createdAt: at(4000) },
	];
	runs[0].unplaceable = { at: at(60), kind: 'unplaceable', refusals: '8 nodes: x' };
	const q = summariseQueue(runs, { stuckMs: 3_600_000, nowMs: NOW });
	assert.deepEqual(
		q.unplaceable.map((u) => [u.repo, u.id, u.refusals]),
		[['WolffM/hadoku-dataplatform', String(RUN), '8 nodes: x']]
	);
	assert.deepEqual(
		q.stranded.map((s) => s.repo),
		['WolffM/other']
	);
	assert.equal(q.stuck.length, 2, '`stuck` stays whole: mgmt-api reads it');
	const findings = queueFindings(q);
	assert.equal(findings.length, 2, 'unplaceable is still a finding');
	assert.match(findings[0], /stopped serving.*WolffM\/other/);
	assert.match(
		findings[1],
		/no node will take.*not an outage.*run 47086788741 26863s \(8 nodes: x\)/
	);
});

test('markUnplaceable reads the log once, and an unreadable log leaves every run stranded', () => {
	const root = mkdtempSync(join(tmpdir(), 'qh-unplaceable-'));
	const logs = [];
	const run = { repo: 'r', id: String(RUN), createdAt: at(26863) };
	markUnplaceable([run], { stateDir: root, log: (s) => logs.push(s), nowMs: NOW });
	assert.equal(run.unplaceable, undefined);
	assert.match(logs.join('\n'), /could not read the dispatcher's decision log: .*stay stranded/);

	mkdirSync(join(root, 'dispatch-decisions'));
	writeFileSync(
		join(root, 'dispatch-decisions', `${new Date(NOW).toISOString().slice(0, 10)}.jsonl`),
		[refusedRow(2400), placedRow(60)].map((r) => JSON.stringify({ v: 1, ...r })).join('\n') + '\n'
	);
	markUnplaceable([run], { stateDir: root, log: (s) => logs.push(s), nowMs: NOW });
	assert.equal(run.unplaceable?.kind, 'unplaceable');
});
