/**
 * `manifests/runner-labels.json` is generated, and other repos read it from
 * main (fleet-manager#224, vibecheck#660). A capability added, renamed or
 * moved off `surface: 'label'` without a regenerate fails here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RUNNER_LABELS_PATH, runnerLabelsDoc, runnerLabelsText } from './runner-labels.mjs';
import {
	IMPLICIT_LABELS,
	LANE_LABEL_RE,
	labelCapabilities,
} from '../../dist/lib/capability-labels.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('the committed roster is exactly what the capability registry generates', () => {
	const committed = readFileSync(join(ROOT, RUNNER_LABELS_PATH), 'utf8');
	assert.equal(
		committed,
		runnerLabelsText(),
		`${RUNNER_LABELS_PATH} is stale: pnpm run build && node scripts/runner-labels.mjs --write`
	);
});

test('the roster carries every label capability, the implicit labels and the lane pattern', () => {
	const doc = runnerLabelsDoc();
	assert.deepEqual(new Set(doc.labels), new Set(labelCapabilities().map((c) => c.id)));
	assert.deepEqual(doc.implicit, [...IMPLICIT_LABELS]);
	assert.equal(new RegExp(doc.laneRegex, 'i').test('lane-forge'), LANE_LABEL_RE.test('lane-forge'));
	// The labels the fleet's workflows route on today (12-07 sweep of local checkouts).
	for (const l of ['hadoku-builder', 'pm2-host', 'taskauto', 'data-peer', 'ml-cpu', 'av1-nvenc'])
		assert.ok(doc.labels.includes(l), `${l} is routable`);
	// A manifest id no job routes on stays out.
	for (const l of ['jitconfig', 'rust', 'gh']) assert.ok(!doc.labels.includes(l), `${l} is not`);
});
