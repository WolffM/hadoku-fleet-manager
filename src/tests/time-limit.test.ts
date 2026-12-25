/**
 * The time-limit check: the limit a workflow states, the placement it would
 * refuse, and the note the decision carries (fleet-manager#77).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	JOB_TIME_LIMITS_FILE,
	readJobTimeLimits,
	timeLimitSec,
	writeJobTimeLimits,
	type JobTimeLimits,
} from '../job-time-limits.js';
import { TIME_LIMIT_ENFORCED, timeLimitNote } from '../runners/time-limit.js';
import type { SpeedModel } from '../runners/speed-tier.js';

const REPO = 'WolffM/fixture';
const LIMITS: JobTimeLimits = {
	at: '2026-12-25T00:00:00Z',
	repos: {
		[REPO]: [
			{ name: 'pytest \\(.+/3\\)', minutes: 25 },
			{ name: 'check', minutes: 5 },
			{ name: 'check', minutes: 10 },
		],
	},
};
const model = (sec: number | null): SpeedModel =>
	({ expectedRunSec: () => sec }) as unknown as SpeedModel;

void test('the limit is matched on the whole displayed name; the longer of two answers', () => {
	assert.equal(timeLimitSec(LIMITS, REPO, 'pytest (1/3)'), 1500);
	assert.equal(timeLimitSec(LIMITS, REPO, 'check'), 600);
	assert.equal(timeLimitSec(LIMITS, REPO, 'pre-check'), null);
	assert.equal(timeLimitSec(LIMITS, 'WolffM/other', 'check'), null);
});

void test('noted at the limit, not under it, and never without both halves', () => {
	const note = timeLimitNote(LIMITS, model(2004), 'claw-5', REPO, 'pytest (1/3)');
	assert.equal(TIME_LIMIT_ENFORCED, false);
	assert.deepEqual(note, {
		enforced: false,
		expectedSec: 2004,
		limitSec: 1500,
		why: `${REPO} pytest (1/3) on claw-5: expected ~2004s, its time limit is 1500s`,
	});
	assert.equal(timeLimitNote(LIMITS, model(1499), 'claw-5', REPO, 'pytest (1/3)'), null);
	assert.equal(timeLimitNote(LIMITS, model(null), 'claw-5', REPO, 'pytest (1/3)'), null);
	assert.equal(timeLimitNote(LIMITS, model(9999), 'claw-5', REPO, 'unlisted'), null);
});

void test('an unread repo keeps its limits, a vanished one goes, a torn file is said', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'time-limits-'));
	try {
		assert.deepEqual(readJobTimeLimits(dir), { ok: true, doc: null });
		const one = [{ name: 'a', minutes: 1 }];
		await writeJobTimeLimits(dir, { 'o/kept': one, 'o/gone': one }, [], LIMITS.at);
		await writeJobTimeLimits(dir, { 'o/new': one }, ['o/kept'], LIMITS.at);
		const read = readJobTimeLimits(dir);
		assert.ok(read.ok && read.doc);
		assert.deepEqual(Object.keys(read.doc.repos).sort(), ['o/kept', 'o/new']);
		writeFileSync(join(dir, JOB_TIME_LIMITS_FILE), '{');
		assert.equal(readJobTimeLimits(dir).ok, false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

void test('a run that read no repo keeps the last record', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'time-limits-none-'));
	const limits = { r: [{ name: 'ci', minutes: 5 }] };
	assert.equal((await writeJobTimeLimits(dir, limits, [], '2026-12-25T00:00:00Z')).ok, true);
	assert.equal((await writeJobTimeLimits(dir, {}, [], '2026-12-26T00:00:00Z')).ok, false);
	const read = readJobTimeLimits(dir);
	assert.deepEqual(read.ok && read.doc?.repos, limits);
	rmSync(dir, { recursive: true, force: true });
});
