/**
 * Bootcamp's idle re-measure never holds a node that carries prod work or a
 * lease (hadoku-cardtable, 2026-11-29): it used to measure "under someone
 * else's drain", which on a leased prod host is load on the tenant. The skip is
 * said as a warning, keeps the record, and is never a finding or a streak.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { runIdlePass2 } from './bootcamp-idle.mjs';
import { printReport } from './bootcamp-report-print.mjs';

const REASON =
	'claw-fixture is leased (cardtable tournament hold); a borrowed node is never loaded';

/** The run stop's surface (bootcamp-stop.mjs); counts what is still registered. */
function stopStub() {
	const live = new Set();
	return {
		live,
		onStop(fn) {
			live.add(fn);
			return () => live.delete(fn);
		},
	};
}

void test('PASS 2 skips a node with prod work: no drain, no probe, a prodSkip hold recorded', async () => {
	const idleHolds = {};
	const stop = stopStub();
	const asked = [];
	const lines = [];
	await runIdlePass2({
		WRITE: true,
		nodes: [['claw-fixture', { role: 'claw' }]],
		probed: { 'claw-fixture': { caps: { 'cargo-bevy': { ok: true } }, load: { 'cargo-bevy': 2 } } },
		IDLE_ONLY: ['cargo-bevy'],
		IDLE_TIMING: { pollMs: 1, settleMs: 1, timeoutMs: 1 },
		idleHolds,
		stop,
		log: (m) => lines.push(m),
		probe: () => {
			throw new Error('the node was probed');
		},
		prodWorkOn: async (n) => (asked.push(n), REASON),
	});
	assert.deepEqual(asked, ['claw-fixture']);
	assert.equal(stop.live.size, 0, 'the pass unregisters its stop cleanup when it ends');
	assert.deepEqual(idleHolds['claw-fixture'], {
		status: 'inconclusive',
		reason: `not re-measured idle: ${REASON}`,
		prodSkip: true,
		capabilities: ['cargo-bevy'],
	});
	assert.ok(
		lines.some((l) => l.includes('NOT re-measured')),
		lines.join('\n')
	);
});

void test('PASS 2 with no prod-work check wired skips too: could-not-look is never clear', async () => {
	const idleHolds = {};
	const stop = stopStub();
	await runIdlePass2({
		WRITE: true,
		nodes: [['claw-fixture', { role: 'claw' }]],
		probed: { 'claw-fixture': { caps: { 'cargo-bevy': { ok: true } }, load: { 'cargo-bevy': 1 } } },
		IDLE_ONLY: ['cargo-bevy'],
		IDLE_TIMING: { pollMs: 1, settleMs: 1, timeoutMs: 1 },
		idleHolds,
		stop,
		log: () => {},
		probe: () => {
			throw new Error('the node was probed');
		},
	});
	assert.equal(idleHolds['claw-fixture'].prodSkip, true);
	assert.match(idleHolds['claw-fixture'].reason, /no prod-work check is wired/);
});

const row = (inconclusive) => ({
	earned: [],
	notEarned: [],
	unearned: [],
	blocked: [],
	prereqs: [],
	unclaimed: [],
	unprobed: [],
	jobProofs: [],
	inconclusive,
});

function report(inconclusive) {
	const findings = [];
	const warnings = [];
	printReport({
		report: { 'claw-fixture': row(inconclusive) },
		toolResults: {},
		seedResultsByNode: {},
		WRITE: true,
		log: () => {},
		inconclusiveStreaks: {},
		finding: (node, kind, reason) => findings.push({ node, kind, reason }),
		warn: (node, kind, reason) => warnings.push({ node, kind, reason }),
	});
	// The fixture row carries no other evidence, which is its own (no-evidence)
	// finding; only what the inconclusive item became is under test.
	return {
		findings: findings.filter((f) => f.kind === 'inconclusive'),
		warnings: warnings.filter((w) => w.kind === 'inconclusive'),
	};
}

void test('a prodSkip inconclusive is a warning, never a finding', () => {
	const { findings, warnings } = report([
		{
			id: 'cargo-bevy',
			reason: `busy; idle re-measure: not re-measured idle: ${REASON}`,
			kept: 'earned',
			prodSkip: true,
		},
	]);
	assert.deepEqual(findings, []);
	assert.equal(warnings.length, 1);
	assert.match(warnings[0].reason, /cargo-bevy: .*leased.*previous record kept \(earned\)/);
});

void test('control: the same miss without prodSkip and no streak counted is still a finding', () => {
	const { findings } = report([{ id: 'cargo-bevy', reason: 'busy', kept: 'earned', retry: true }]);
	assert.equal(findings.length, 1);
});
