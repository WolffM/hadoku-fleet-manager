/**
 * A floor is built from memory a job could not give back (2026-12-04).
 *
 * The harvest's sampled unreclaimable peak is joined onto each JIT row, a
 * row is capped by that figure rather than by its cache-inclusive
 * `peakBytes`, and a job the harvest saw killed (which writes no metrics row)
 * becomes a capped row of its own. The numbers below are bomberman's
 * `game-check` and dataplatform's `train` as measured that day.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	deriveJobReserves,
	floorFigureMb,
	isClippedRow,
	UNRECLAIMABLE_NEAR_CAP_FRACTION,
} from './demand-derive.mjs';
import { harvestReadScript, joinHarvest, killedRows } from './job-metrics-harvest.mjs';
import { readOutcome } from './job-metrics-read.mjs';
import { jobIdResolver } from './reconcile-job-reserves.mjs';

const MiB = 1048576;
const NOW = Date.now();
const at = (daysAgo) => new Date(NOW - daysAgo * 86_400_000).toISOString();
const unit = (node, j) => `jit-${node}-hadoku-bomberma-j${j}-r1-1.service`;
const cgroup = (u) => `/user.slice/user-1001.slice/user@1001.service/app.slice/${u}`;

// ── isClippedRow / floorFigureMb ────────────────────────────────────────────

test('a run whose cache filled its unit is not capped once its unreclaimable peak is known', () => {
	// claw-5, 2026-11-29: 13,596 of 13,830 MB, 2,358 MB of it unreclaimable.
	const row = {
		peakBytes: 13596 * MiB,
		limitBytes: 13830 * MiB,
		oomKill: 0,
		unreclaimablePeakBytes: 2358 * MiB,
	};
	assert.equal(isClippedRow(row), false);
	assert.equal(floorFigureMb(row, false), 2358);
	const { unreclaimablePeakBytes: _, ...unjoined } = row;
	assert.equal(isClippedRow(unjoined), true, 'without the harvest the old rule still holds');
	assert.equal(floorFigureMb(unjoined, true), 13596);
});

test('a run whose unreclaimable peak came near its limit is capped, at the limit', () => {
	const limitBytes = 6336 * MiB;
	const near = Math.ceil(limitBytes * UNRECLAIMABLE_NEAR_CAP_FRACTION);
	const row = { peakBytes: limitBytes, limitBytes, unreclaimablePeakBytes: near };
	assert.equal(isClippedRow(row), true);
	assert.equal(floorFigureMb(row, true), 6336);
	assert.equal(isClippedRow({ ...row, unreclaimablePeakBytes: near - 64 * MiB }), false);
});

test('a kill the harvest saw caps the row whatever its peaks say', () => {
	assert.equal(
		isClippedRow({ peakBytes: 100 * MiB, unreclaimablePeakBytes: 50 * MiB, harvestClipped: true }),
		true
	);
});

// ── the node-side read ──────────────────────────────────────────────────────

test('the harvest read keeps JIT windows inside the window, ends with the sentinel, and counts a broken line', () => {
	const home = mkdtempSync(join(tmpdir(), 'harvest-read-'));
	try {
		const dir = join(home, 'state', 'hadoku', 'runner-mem');
		mkdirSync(dir, { recursive: true });
		const w = (u, start) =>
			`{"host": "claw-9", "unit": "${u}", "start": ${start}, "peak_unreclaimable_mb": 3275.7, "clipped": false}`;
		writeFileSync(
			join(dir, 'samples.jsonl'),
			[
				w('jit-claw-9-a-j1-r1-1.service', 2000.5),
				w('jit-claw-9-a-j2-r1-1.service', 500.1),
				w('warm-claw-9-hadoku_site.service', 2000.5),
				'{"host": "claw-9", "unit": "jit-claw-9-a-j3-r1-1.service", "start": 2100.0, \u0000',
			].join('\n') + '\n'
		);
		const res = spawnSync('bash', ['-c', harvestReadScript(1000)], {
			env: { ...process.env, HOME: home, XDG_STATE_HOME: join(home, 'state') },
			encoding: 'utf8',
		});
		const out = readOutcome('claw-9', {
			ok: res.status === 0,
			out: res.stdout,
			status: res.status,
		});
		assert.equal(out.read, 'ok');
		assert.deepEqual(
			out.rows.map((r) => r.unit),
			['jit-claw-9-a-j1-r1-1.service']
		);
		assert.equal(out.skipped, 1, 'the cut-short line is counted, not fatal');
		assert.equal(out.older, 1);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

test('the harvest read refuses a window start that is not a positive integer', () => {
	assert.throws(() => harvestReadScript(1.5), TypeError);
	assert.throws(() => harvestReadScript('1; rm -rf /'), TypeError);
});

// ── joinHarvest / killedRows ────────────────────────────────────────────────

test('joinHarvest joins a JIT row to the window of its own unit on its own node, and nothing else', () => {
	const u = unit('claw-9', 1);
	const rows = [
		{ node: 'claw-9', kind: 'jit', cgroup: cgroup(u) },
		{ node: 'claw-6', kind: 'jit', cgroup: cgroup(u) },
		{ node: 'claw-9', kind: 'standing', cgroup: cgroup(u) },
	];
	const windows = new Map([
		['claw-9', [{ unit: u, peak_unreclaimable_mb: 3275.7, clipped: false }]],
	]);
	assert.deepEqual(joinHarvest(rows, windows), { joined: 1, unjoined: 1 });
	assert.equal(rows[0].unreclaimablePeakBytes, Math.round(3275.7 * MiB));
	assert.equal(rows[0].harvestClipped, false);
	assert.equal(rows[1].unreclaimablePeakBytes, undefined);
	assert.equal(rows[2].unreclaimablePeakBytes, undefined);
});

test('killedRows makes a capped row for a killed job with no metrics row, named from job history', () => {
	const recorded = unit('claw-5', 1);
	const killed = unit('hokon', 2);
	const forgotten = unit('claw-1', 3);
	const kill = (u, cap) => ({
		unit: u,
		end: NOW / 1000,
		cap_mb: cap,
		peak_unreclaimable_mb: 6640.7,
		oom_kills: 1,
		clipped: true,
	});
	const rows = [{ node: 'claw-5', kind: 'jit', cgroup: cgroup(recorded) }];
	const windows = new Map([
		['claw-5', [kill(recorded, 6336)]],
		['hokon', [kill(killed, 8192)]],
		['claw-1', [kill(forgotten, 6336)]],
	]);
	const history = new Map([
		[killed.replace('.service', ''), { repo: 'WolffM/hadoku-dataplatform', name: 'train (1)' }],
	]);
	const out = killedRows(rows, windows, history, (_repo, name) => name.replace(/ \(\d+\)$/, ''));
	assert.equal(out.unnamed, 1, 'a window job history no longer holds cannot be named');
	assert.equal(out.rows.length, 1, 'a killed job that did write a row is not added twice');
	const [r] = out.rows;
	assert.equal(r.repo, 'WolffM/hadoku-dataplatform');
	assert.equal(r.job, 'train');
	assert.equal(r.peakBytes, 8192 * MiB);
	assert.equal(isClippedRow(r), true);
});

test('jobIdResolver takes the one job id a display name ran as, else its kind', () => {
	const jobIdOf = jobIdResolver([
		{ repo: 'WolffM/c', name: 'judge forge-jvm', job: 'forge-jvm-judge' },
		{ repo: 'WolffM/c', name: 'twice', job: 'a' },
		{ repo: 'WolffM/c', name: 'twice', job: 'b' },
	]);
	assert.equal(jobIdOf('WolffM/c', 'judge forge-jvm'), 'forge-jvm-judge');
	assert.equal(jobIdOf('WolffM/c', 'forge-e2e (1)'), 'forge-e2e');
	assert.equal(jobIdOf('WolffM/c', 'twice'), 'twice');
});

// ── deriveJobReserves end to end ────────────────────────────────────────────

test("game-check: cache-filled runs give no floor, and a killed run's floor is its cap", () => {
	const repo = 'WolffM/hadoku-bomberman';
	const cacheRun = (d) => ({
		repo,
		ts: at(d),
		job: 'game-check',
		kind: 'jit',
		peakBytes: 13596 * MiB,
		limitBytes: 13830 * MiB,
		unreclaimablePeakBytes: 2358 * MiB,
	});
	const opts = { repos: [repo], nowMs: NOW, windowDays: 14 };
	const rows = [1, 2, 3, 4, 5, 6].map(cacheRun);
	const quiet = deriveJobReserves(rows, opts).byRepo[repo];
	assert.equal(
		quiet.lowerBound,
		undefined,
		'no run came near its limit with what it could not give back'
	);

	const kill = {
		repo,
		ts: at(1),
		job: 'game-check',
		kind: 'jit',
		peakBytes: 6336 * MiB,
		limitBytes: 6336 * MiB,
		oomKill: 1,
		harvestClipped: true,
		unreclaimablePeakBytes: 6202 * MiB,
	};
	const floored = deriveJobReserves([...rows, kill], opts).byRepo[repo];
	assert.equal(floored.lowerBound, true);
	assert.deepEqual(
		floored.jobFloorsMb,
		{ 'game-check': 6336 },
		'the floor is the cap it was killed at, not the p95 of cache-inclusive peaks'
	);
});
