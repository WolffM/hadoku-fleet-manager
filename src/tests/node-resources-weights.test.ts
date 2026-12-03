/**
 * Tier 1's weights on the parent `hosting.slice`, as read from the node
 * (claw-resource-ranks step 2a): CPU blocking, IO advisory and repaired by the
 * hourly re-assert.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	REASSERT_REPAIRS,
	TIER1_CPU_WEIGHT,
	TIER1_IO_WEIGHT,
	tier1WeightFindings,
} from '../lib/node-resources.js';

const at = (cpu: number | null, io: string | null) =>
	tier1WeightFindings('hosting.slice', cpu, io).map((f) => [f.class, f.category]);

void test("the parent at tier 1's weights has no finding", () => {
	assert.deepEqual(at(TIER1_CPU_WEIGHT, `default ${TIER1_IO_WEIGHT}`), []);
	assert.deepEqual(
		at(TIER1_CPU_WEIGHT, `default ${TIER1_IO_WEIGHT}\n8:0 500`),
		[],
		'a per-device line is not the default'
	);
});

void test('an equal CPU weight blocks; an IO weight not yet written only advises, and the re-assert repairs it', () => {
	assert.deepEqual(at(100, `default ${TIER1_IO_WEIGHT}`), [['blocking', 'hosting-cpu-weight']]);
	for (const io of ['default 100', '', null, 'garbage'])
		assert.deepEqual(at(TIER1_CPU_WEIGHT, io), [['advisory', 'hosting-io-weight']], String(io));
	assert.ok(REASSERT_REPAIRS.has('hosting-io-weight'));
	assert.ok(
		!REASSERT_REPAIRS.has('hosting-cpu-weight'),
		'a blocking finding is repaired as not-guaranteed'
	);
});
