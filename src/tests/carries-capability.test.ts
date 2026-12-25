/**
 * The one answer to "does this node carry this label", asked by a canary and by
 * `fleet prove-job`. On 2026-12-25 they disagreed on general CI, and the
 * canary the qualifier chose for claw-2 was refused by the proof it started.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { carriesCapability } from '../lib/capability-offer.js';
import type { ManifestNode } from '../lib/capability-registry.js';

const claw = {
	labels: ['taskauto'],
	$capabilities: { earned: ['docker'] },
} as unknown as ManifestNode;

void test('general CI is every claw, never the backstop', () => {
	assert.equal(carriesCapability(claw, 'hadoku-builder'), true);
	assert.equal(carriesCapability({ ...claw, role: 'backstop' }, 'hadoku-builder'), false);
});

void test('a probed label is carried when earned, an assigned one when declared', () => {
	assert.equal(carriesCapability(claw, 'docker'), true);
	assert.equal(carriesCapability(claw, 'jdk21'), false);
	assert.equal(carriesCapability(claw, 'taskauto'), true);
});
