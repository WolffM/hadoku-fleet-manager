/**
 * `TIER1_MIN_SH` under `set -eu`, executed (fleet-manager#210). The hosting
 * deploy script runs it that way; on a node with no Garage slice the bare
 * `cat` substitution exited the deploy silently, and both shared-tenant
 * re-asserts on claw-4 and claw-6 paged with no cause on 2026-12-03.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { TIER1_MIN_SH, TIER1_SYSTEM_SLICES } from '../lib/node-resources.js';

/** Run the fragment as the deploy does, against `root` in place of /sys/fs/cgroup. */
function runStrict(root: string): { status: number | null; stdout: string } {
	const sh = TIER1_MIN_SH.replaceAll('/sys/fs/cgroup', root);
	const r = spawnSync('bash', ['-c', `set -eu\n${sh}\necho "T1=$t1"`], { encoding: 'utf8' });
	return { status: r.status, stdout: r.stdout };
}

void test('a node with no tier-1 slice reads a guarantee of 0 and the script carries on', () => {
	const root = mkdtempSync(join(tmpdir(), 'cg-none-'));
	try {
		assert.deepEqual(runStrict(root), { status: 0, stdout: 'T1=0\n' });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

void test('a node with the slice reads its memory.min, summed into $t1', () => {
	const root = mkdtempSync(join(tmpdir(), 'cg-garage-'));
	try {
		for (const slice of Object.values(TIER1_SYSTEM_SLICES)) {
			mkdirSync(join(root, slice), { recursive: true });
			writeFileSync(join(root, slice, 'memory.min'), '1073741824\n');
		}
		const n = Object.keys(TIER1_SYSTEM_SLICES).length;
		assert.deepEqual(runStrict(root), { status: 0, stdout: `T1=${n * 1073741824}\n` });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
