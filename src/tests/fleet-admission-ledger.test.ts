import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { NodeProbe } from '../lib/node-probe.js';
import type { ManifestNode } from '../routes/fleet-manifest.js';
import { admission } from '../routes/fleet-admission.js';
import { LEDGER_FRESH_MS } from '../runners/capacity-ledger.js';

const NOW = Date.now();
const jit = (maxConcurrent: number) => ({ ephemeral: true, maxConcurrent }) as ManifestNode;
const probe = (workers: number) => ({ reachable: true, workers }) as NodeProbe;
const ledger = (budget: number, inFlight: number, agoMs = 0) => ({
	at: new Date(NOW - agoMs).toISOString(),
	budget,
	inFlight,
});
const free = (m: ManifestNode, p: NodeProbe, l: ReturnType<typeof ledger> | null): number | null =>
	admission(m, p, l, NOW).admissionFree;

void test("a jdk21 claw charged 1/1 reads free 0, not the probe's 1 (2026-11-08 03:41Z)", () => {
	// The probe had not yet counted the warm listener holding the slot.
	assert.equal(free(jit(1), probe(0), ledger(1, 1)), 0);
});

void test('room on the ledger is room: budget 2, one in flight, reads free 1', () => {
	assert.equal(free(jit(2), probe(0), ledger(2, 1)), 1);
});

void test("free never exceeds today's capacity (2026-11-09 15:31:25Z: claw-1 cut 2 to 1, ledger still budget 2)", () => {
	const a = admission(jit(1), probe(0), ledger(2, 0), NOW);
	assert.equal(a.admissionFree, 1);
	assert.ok(a.admissionFree! <= a.admissionCapacity!);
});

void test('one slot held by a warm listener leaves nothing to mint', () => {
	assert.equal(free(jit(1), probe(0), ledger(0, 0)), 0);
});

void test("a stale ledger, or none, falls back to the probe's figure", () => {
	assert.equal(free(jit(1), probe(0), ledger(1, 1, LEDGER_FRESH_MS + 60_000)), 1);
	assert.equal(free(jit(2), probe(1), null), 1);
});

void test('a standing node keeps its own free count, ledger or not', () => {
	const standing = { ephemeral: false } as ManifestNode;
	const p = { reachable: true, workers: 0, capacity: 3, free: 2 } as NodeProbe;
	assert.equal(free(standing, p, ledger(0, 0)), 2);
});
