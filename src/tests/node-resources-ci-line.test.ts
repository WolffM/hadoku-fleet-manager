import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ciLineFindings } from '../lib/node-resources.js';

// cardtable on claw-8: runners.slice max 27904 MiB, 8192 MiB of tenant slices.
const at = (highMb: number | null, tier1Mb: number, maxMb: number | null = 27904) =>
	ciLineFindings({
		maxRead: maxMb === null ? 'max' : String(maxMb),
		highRead: highMb === null ? 'max' : String(highMb),
		maxMb,
		highMb,
		tenantMb: 8192,
		tier1Mb,
	}).map((f) => `${f.class} ${f.category}`);

void test("a line over the tenants' share blocks: CI can push the box into reclaim", () => {
	assert.deepEqual(at(null, 0), ['blocking hosting-ci-headroom']);
	assert.deepEqual(at(27904 - 8192 + 1, 0), ['blocking hosting-ci-headroom']);
	assert.deepEqual(at(null, 0, null), ['blocking hosting-ci-headroom'], 'an unread max');
	// Lower than needed is fine: the deploy took the line from a smaller ceiling.
	assert.deepEqual(at(10000, 0), []);
});

void test("Garage's guarantee is a new share of the line, so it advises before it blocks", () => {
	// The line that was right before garage.slice guaranteed 1536 MiB.
	assert.deepEqual(at(27904 - 8192, 1536), ['advisory hosting-ci-headroom-tier1']);
	// The line --reassert writes once Garage's guarantee is in it.
	assert.deepEqual(at(27904 - 8192 - 1536, 1536), []);
	// No slice installed: nothing is guaranteed, so nothing more is held.
	assert.deepEqual(at(27904 - 8192, 0), []);
	// A line over the tenants' own share still blocks, Garage or not.
	assert.deepEqual(at(27904, 1536), ['blocking hosting-ci-headroom']);
});
