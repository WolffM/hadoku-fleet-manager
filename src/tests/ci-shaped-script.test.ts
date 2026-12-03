/**
 * `ciShapedScript`: a process contained exactly as a CI job is, for the
 * hosting door's `--ci-shaped` and the claw io.cost A/B's burst.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

import { ciShapedScript, ciUnitProperties } from '../runners/ci-unit-properties.js';

void test('it carries every CI property, runs the command as given, and names its unit', () => {
	const cmd = `echo 'it''s' "$HOME"`;
	const s = ciShapedScript(cmd, { memoryMaxMb: 13867, unit: 'io-ab-burst-1' });
	for (const p of ciUnitProperties({ memoryMaxMb: 13867 })) assert.ok(s.includes(`'${p}'`), p);
	assert.match(s, /^set -eu$/m);
	assert.match(s, /'--unit=io-ab-burst-1' '--collect' '--property=Slice=/);
	assert.doesNotMatch(s, /--wait/);
	assert.match(s, /^echo 'CI-SHAPED io-ab-burst-1'$/m);
	// The shell reads back exactly the command that was given, quotes and all.
	const systemdRun = 'systemd-run() { while [ "$1" != -c ]; do shift; done; printf %s "$2"; }';
	const out = execFileSync('bash', ['-c', `${systemdRun}\n${s.replace('set -eu\n', '')}`], {
		encoding: 'utf8',
	});
	assert.equal(out, `${cmd}CI-SHAPED io-ab-burst-1\n`);
	assert.match(ciShapedScript('true', { memoryMaxMb: 1, wait: true }), /'--wait' '--pipe'/);
});
