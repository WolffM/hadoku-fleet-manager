/**
 * The dispatcher does not mint for a matrix leg its own run's `max-parallel`
 * holds, and learns that cap only from a runner GitHub declined (#294).
 *
 * Shape from cardtable nightly Forge run 49096075604 (2026-12-13): forge-jvm
 * capped at 1, four shards; (1) ran 10:16:04-10:46:02 while (2)-(4) read
 * `queued`, and the dispatcher minted for (4) ten times.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { __resetMatrixCapForTesting, capHeldLegs, noteIdleBeside } from '../runners/matrix-cap.js';
import { matrixHold } from '../lib/matrix-hold.js';

const REPO = 'WolffM/hadoku-cardtable';
const RUN = 49096075604;
const LABELS = ['self-hosted', 'hadoku-builder', 'jdk21', 'lane-forge'];
const at = (hms: string) => `2026-12-13T${hms}Z`;
const NOW = Date.parse(at('10:30:00'));

const leg = (n: number, status: string, started?: string, completed?: string) => ({
	id: 151023360190 + n,
	name: `forge-jvm (${n})`,
	labels: LABELS,
	status,
	started_at: started ? at(started) : null,
	completed_at: completed ? at(completed) : null,
});

/** (1) running, (2)-(4) queued: the family at its peak of 1. */
const AT_PEAK = [
	leg(1, 'in_progress', '10:16:04'),
	leg(2, 'queued'),
	leg(3, 'queued'),
	leg(4, 'queued'),
];

beforeEach(() => __resetMatrixCapForTesting());

test('a family at its peak with no evidence of a cap is minted for as before', () => {
	// An uncapped matrix the fleet gave one runner reads exactly like this.
	// MUTATION: hold on the peak alone and this returns three legs.
	assert.deepEqual(capHeldLegs(REPO, RUN, AT_PEAK, { nowMs: NOW, whole: true }), []);
});

test('once GitHub declines an idle runner beside a leg, every queued leg at the peak is held', () => {
	noteIdleBeside(REPO, leg(4, 'queued').id, NOW);
	const held = capHeldLegs(REPO, RUN, AT_PEAK, { nowMs: NOW, whole: true });
	assert.deepEqual(
		held.map((h) => h.name),
		['forge-jvm (2)', 'forge-jvm (3)', 'forge-jvm (4)']
	);
	assert.deepEqual(
		{ family: held[0].family, running: held[0].running, cap: held[0].cap },
		{ family: 'forge-jvm', running: 1, cap: 1 }
	);
});

test('between two legs of a learned cap, with none running, only the cap is minted for', () => {
	noteIdleBeside(REPO, leg(4, 'queued').id, NOW);
	capHeldLegs(REPO, RUN, AT_PEAK, { nowMs: NOW, whole: true });
	// (1) ended at 10:46:02 and GitHub's released leg has no runner yet.
	const handOff = [
		leg(1, 'completed', '10:16:04', '10:46:02'),
		leg(2, 'queued'),
		leg(3, 'queued'),
		leg(4, 'queued'),
	];
	// MUTATION: skip a family with nothing running and all three are minted for.
	assert.deepEqual(
		capHeldLegs(REPO, RUN, handOff, { nowMs: NOW + 1, whole: true }).map((h) => h.name),
		['forge-jvm (3)', 'forge-jvm (4)']
	);
});

test('below its peak a family teaches no cap, whatever sits idle beside it', () => {
	const wide = [
		leg(1, 'completed', '10:00:00', '10:20:00'),
		leg(2, 'completed', '10:00:00', '10:25:00'),
		leg(3, 'in_progress', '10:20:00'),
		leg(4, 'queued'),
	];
	noteIdleBeside(REPO, leg(4, 'queued').id, NOW);
	assert.deepEqual(capHeldLegs(REPO, RUN, wide, { nowMs: NOW, whole: true }), []);
});

test('a learned cap withholds the legs past its free slots', () => {
	// forge-e2e at 3: three ran together, then two running with three queued.
	const e2e = (n: number, status: string, s?: string, c?: string) => ({
		...leg(n, status, s, c),
		id: 151023360300 + n,
		name: `forge-e2e (${n})`,
	});
	const peak = [
		e2e(1, 'in_progress', '10:04:00'),
		e2e(2, 'in_progress', '10:04:00'),
		e2e(3, 'in_progress', '10:04:00'),
		e2e(4, 'queued'),
		e2e(5, 'queued'),
		e2e(6, 'queued'),
	];
	noteIdleBeside(REPO, e2e(5, 'queued').id, NOW);
	assert.equal(capHeldLegs(REPO, RUN, peak, { nowMs: NOW, whole: true }).length, 3);
	const oneFree = [
		e2e(1, 'completed', '10:04:00', '10:20:00'),
		e2e(2, 'in_progress', '10:04:00'),
		e2e(3, 'in_progress', '10:04:00'),
		e2e(4, 'queued'),
		e2e(5, 'queued'),
		e2e(6, 'queued'),
	];
	// MUTATION: withhold every queued leg once capped and (4) is held too.
	assert.deepEqual(
		capHeldLegs(REPO, RUN, oneFree, { nowMs: NOW, whole: true }).map((h) => h.name),
		['forge-e2e (5)', 'forge-e2e (6)']
	);
});

test('a partial jobs read withholds nothing', () => {
	noteIdleBeside(REPO, leg(4, 'queued').id, NOW);
	assert.deepEqual(capHeldLegs(REPO, RUN, AT_PEAK, { nowMs: NOW, whole: false }), []);
});

test('evidence is per run: the same leg ids in another run learn nothing from it', () => {
	noteIdleBeside(REPO, leg(4, 'queued').id, NOW);
	capHeldLegs(REPO, RUN, AT_PEAK, { nowMs: NOW, whole: true });
	const otherRun = AT_PEAK.map((j) => ({ ...j, id: j.id + 1000 }));
	assert.deepEqual(capHeldLegs(REPO, RUN + 7, otherRun, { nowMs: NOW, whole: true }), []);
});

test('the shared rule still answers queue-health: held at the peak, released below it', () => {
	const { held } = matrixHold(AT_PEAK, { nowMs: NOW });
	assert.deepEqual(
		[...held.keys()],
		[2, 3, 4].map((n) => leg(n, 'queued').id)
	);
});
