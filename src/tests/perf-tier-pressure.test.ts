/**
 * Each tier's own pressure in the perf probe (claw-resource-ranks step 4):
 * `tierp` run over a fake cgroupfs shaped on claw-8's tree of 2026-12-03,
 * then parsed into the row.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

import { TIER1_SYSTEM_SLICES } from '../lib/node-resources.js';
import { PERF_PROBE_SCRIPT, TIER_PRESSURE_FN, parsePerfProbe } from '../perf-probe.js';

const psi = (some: string, full: string) => `some ${some}\nfull ${full}\n`;

/** `tierp` over a fake cgroupfs built by `build(root)`. */
function tierpWith(build: (root: string) => void): string {
	const root = mkdtempSync(join(tmpdir(), 'tierp-'));
	try {
		build(root);
		return execFileSync('bash', ['-c', `${TIER_PRESSURE_FN}\ntierp "$1"`, 'tierp', root], {
			encoding: 'utf8',
		});
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

const cg = (root: string, rel: string, files: Record<string, string>) => {
	mkdirSync(join(root, rel), { recursive: true });
	for (const [f, text] of Object.entries(files)) writeFileSync(join(root, rel, f), text);
};

void test('tier 1, each tenant and CI are read from their own cgroups, totals and avg300', () => {
	const out = tierpWith((root) => {
		cg(root, TIER1_SYSTEM_SLICES.garage, {
			'cpu.pressure': psi(
				'avg10=0.00 avg60=0.00 avg300=0.10 total=4698863',
				'avg10=0.00 avg60=0.00 avg300=0.05 total=4152026'
			),
			'io.pressure': psi(
				'avg10=1.00 avg60=2.00 avg300=3.25 total=1455648',
				'avg10=1.00 avg60=2.00 avg300=3.00 total=1444077'
			),
		});
		cg(root, 'hosting.slice/hosting-cardtable.slice', {
			'memory.pressure': psi(
				'avg10=0.00 avg60=0.00 avg300=0.00 total=31119',
				'avg10=0.00 avg60=0.00 avg300=0.00 total=28908'
			),
		});
		cg(root, 'user.slice/user-1001.slice/user@1001.service/runners.slice', {
			'io.pressure': psi(
				'avg10=0.10 avg60=0.09 avg300=0.08 total=28572120873',
				'avg10=0.07 avg60=0.07 avg300=0.07 total=3411142149'
			),
		});
	});
	const r = parsePerfProbe(`${out}end=1\n`);
	assert.ok(r.ok);
	assert.deepEqual(r.fields.tiers, [
		{
			kind: 'tier1',
			name: 'garage',
			cpu: { some300: 0.1, someUsec: 4698863, full300: 0.05, fullUsec: 4152026 },
			io: { some300: 3.25, someUsec: 1455648, full300: 3, fullUsec: 1444077 },
			memory: null,
		},
		{
			kind: 'tenant',
			name: 'cardtable',
			cpu: null,
			io: null,
			memory: { some300: 0, someUsec: 31119, full300: 0, fullUsec: 28908 },
		},
		{
			kind: 'ci',
			name: 'ci',
			cpu: null,
			io: { some300: 0.08, someUsec: 28572120873, full300: 0.07, fullUsec: 3411142149 },
			memory: null,
		},
	]);
	assert.match(PERF_PROBE_SCRIPT, /^tierp \/sys\/fs\/cgroup$/m);
});

void test("hokon's CI is its user manager's ci.slice; a node with no tier cgroups is [], an older probe unknown", () => {
	const hokon = tierpWith((root) =>
		cg(root, 'user.slice/user-1000.slice/user@1000.service/ci.slice', {
			'cpu.pressure': psi(
				'avg10=2 avg60=2 avg300=2.35 total=9',
				'avg10=1 avg60=1 avg300=1.46 total=8'
			),
		})
	);
	const h = parsePerfProbe(`${hokon}end=1\n`);
	assert.ok(h.ok);
	assert.deepEqual(
		h.fields.tiers?.map((t) => [t.kind, t.name, t.cpu?.some300]),
		[['ci', 'ci', 2.35]]
	);

	const bare = parsePerfProbe(`${tierpWith(() => {})}end=1\n`);
	assert.ok(bare.ok);
	assert.deepEqual(bare.fields.tiers, [], 'none of these cgroups: read, and empty');

	const older = parsePerfProbe('workers=0\nend=1\n');
	assert.ok(older.ok);
	assert.equal(older.fields.tiers, null, 'no cg.read line: not read, never empty');
});
