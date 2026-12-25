import assert from 'node:assert/strict';
import { test } from 'node:test';

import { CAPABILITIES, capability } from '../../dist/lib/capability-registry.js';
import { workloadProofOf } from '../../dist/lib/workload-gate.js';
import { GROUPS, validateTest } from './qualify-registry.mjs';
import { catalogue, inFullBatch, QUALIFY_TESTS, selectTests } from './qualify-playlist.mjs';
import { canaryFor, canaryResult } from './qualify-canary.mjs';
import { judgeLabels } from './qualify-labels.mjs';
import { makeBenchmarkTest } from './qualify-benchmark.mjs';
import { outcomeOf, shadowed } from './bootcamp-canary.mjs';

const ALL = catalogue();

test('one catalogue: every test meets the contract, has a unique id, and every group holds one', () => {
	for (const t of ALL) assert.deepEqual(validateTest(t), [], t.id);
	const ids = ALL.map((t) => t.id);
	assert.equal(new Set(ids).size, ids.length);
	assert.ok(!ids.some((id) => GROUPS.includes(id)), 'an id that is also a group is ambiguous');
	for (const g of GROUPS)
		assert.ok(
			ALL.some((t) => t.group === g),
			`${g} is empty`
		);
	assert.deepEqual(
		ALL.filter((t) => t.group === 'stress').map((t) => t.id),
		QUALIFY_TESTS.map((t) => t.id),
		'the nightly window is the stress group'
	);
});

test('every declared workload proof is a test, budget or not (trunk-linters never ran without one)', () => {
	const canaries = ALL.filter((t) => t.group === 'canary').map((t) => t.capability);
	assert.deepEqual(
		canaries,
		CAPABILITIES.filter(workloadProofOf).map((c) => c.id)
	);
	for (const id of ['trunk-linters', 'service-host', 'hadoku-builder', 'jdk21'])
		assert.ok(canaries.includes(id), id);
});

test('a selection is ids and groups, in catalogue order, each once; an unknown name is an error', () => {
	const s = selectTests(ALL, ['concurrency-ramp', 'canary', 'canary-jdk21']);
	const ids = s.tests.map((t) => t.id);
	assert.equal(ids.filter((x) => x === 'canary-jdk21').length, 1);
	assert.equal(ids.at(-1), 'concurrency-ramp');
	assert.equal(selectTests(ALL, ['canary', 'ramp']).ok, false);
	assert.match(selectTests(ALL, ['ramp']).reason, /no such test or group: ramp/);
	assert.equal(selectTests(ALL, []).ok, false);
	const full = ALL.filter(inFullBatch).map((t) => t.group);
	assert.deepEqual([...new Set(full)], ['labels', 'speed', 'canary', 'stress']);
});

test('a canary applies where its label is held, and says why it does not', () => {
	const applies = (id, machine, earned = [], manifest = {}) =>
		canaryFor(id).appliesTo({ node: 'n', machine, manifest, earned });
	const claw = { role: 'claw', cores: 8 };
	assert.equal(applies('jdk21', claw, ['jdk21']), null);
	assert.match(applies('jdk21', claw), /does not hold jdk21/);
	assert.match(applies('jdk21', { ...claw, cores: 4 }, ['jdk21']), /CPU floor/);
	const declines = { ...claw, excludeRepos: { 'WolffM/hadoku-cardtable': 'x' } };
	assert.match(applies('jdk21', declines, ['jdk21']), /is excluded on this node/);
	assert.equal(applies('taskauto', { ...claw, labels: ['taskauto'] }), null);
	assert.match(applies('taskauto', claw), /does not hold/);
	// General CI is every claw's, declared or not, and never the backstop's to be judged by.
	assert.equal(applies('hadoku-builder', claw), null);
	assert.match(applies('hadoku-builder', { role: 'backstop' }), /does not hold/);
});

test('a job canary drains and claims its own drain; a rehearsal does neither', async () => {
	const seen = [];
	const ctx = {
		node: 'claw-x',
		script: async (name, args) => (seen.push([name, ...args]), { doc: { ok: true } }),
	};
	const job = canaryFor('jdk21');
	const rehearsal = canaryFor('service-host');
	assert.deepEqual([job.hold, rehearsal.hold], ['ci', 'none']);
	await job.run(ctx);
	await rehearsal.run(ctx);
	assert.deepEqual(seen, [
		['prove-job.mjs', '--node', 'claw-x', '--capability', 'jdk21', '--json', '--under-own-drain'],
		['prove-service-host.mjs', '--node', 'claw-x', '--json'],
	]);
});

test("the proof script's document becomes one result, and bootcamp's outcome statuses are unchanged", () => {
	const window = (doc, why) => ({
		status: 'ran',
		reason: null,
		results: [canaryResult({ doc, why }, 'prove-job.mjs')],
	});
	const status = (doc, why) => outcomeOf('n', 'jdk21', window(doc, why));
	assert.equal(status(null, 'exit 1').status, 'error');
	assert.match(status(null, 'exit 1').reason, /did not produce JSON: exit 1/);
	assert.equal(status({ proofInconclusive: 'lost the race' }).status, 'inconclusive');
	assert.equal(status({ proofSkipped: 'hosts a slice' }).status, 'skipped');
	assert.equal(status({ ok: false, verdict: 'refused', findings: [] }).status, 'error');
	const fail = status({
		ok: true,
		runId: 9,
		proofRecord: { verdict: 'fail', why: '9 min against 5' },
	});
	assert.deepEqual([fail.status, fail.why, fail.runId], ['fail', '9 min against 5', 9]);
	assert.equal(status({ ok: true, evidence: ['played a match'] }).why, 'played a match');

	const refused = { status: 'refused', reason: 'already drained', results: [] };
	assert.equal(outcomeOf('n', 'jdk21', refused).status, 'skipped');
	const shut = {
		status: 'could-not-look',
		reason: 'the window never opened: timed out',
		results: [{ status: 'could-not-look', reason: 'x', metrics: {} }],
		undrainFailed: 'refused the undo',
	};
	const deferred = outcomeOf('n', 'jdk21', shut);
	assert.deepEqual([deferred.status, deferred.undrainFailed], ['deferred', 'refused the undo']);
	const quiet = { node: 'n', capability: 'service-host', status: 'fail', why: 'x' };
	assert.equal(shadowed(quiet).status, 'shadow-fail');
	assert.equal(capability('hadoku-builder').jobProof.budget.shadow, true);
});

test('label-probes reads bootcamp’s verdict: a broken label fails, no report is could-not-look', () => {
	const of = (r, why) => judgeLabels({ doc: r && { report: { n: r } }, why }, 'n');
	assert.equal(of({ earned: ['gh'], blocked: [], unearned: [] }).status, 'pass');
	const bad = of({ earned: [], blocked: [{ id: 'gh', detail: 'not found' }], unearned: [] });
	assert.deepEqual([bad.status, bad.reason], ['fail', 'required gh: not found']);
	assert.equal(of({ earned: [], unprobed: ['gh'] }).status, 'could-not-look');
	assert.match(of(null, 'timed out').reason, /timed out/);
});

test('benchmark passes only when the measurement was kept', async () => {
	const kept = { written: ['n'], degraded: [], unsaved: [], path: '/s/benchmark.json' };
	const run = (m, k = kept) =>
		makeBenchmarkTest({ measure: () => m, keep: async () => k, machines: () => ({ n: {} }) }).run({
			node: 'n',
		});
	const good = await run({ ok: true, record: { 'cpu.sha512SingleMBps': '512' } });
	assert.deepEqual([good.status, good.metrics.sha512SingleMBps], ['pass', 512]);
	assert.equal((await run({ ok: false, reason: 'busy' })).status, 'could-not-look');
	const torn = await run(
		{ ok: true, record: {} },
		{ ...kept, written: [], unsaved: ['disk full'] }
	);
	assert.deepEqual([torn.status, torn.reason], ['could-not-look', 'disk full']);
});
