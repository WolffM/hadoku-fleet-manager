/**
 * check-queue-health's read guard and its concurrent `gh` reads
 * (fleet-manager#215): the sync and async reads share one rate-limit stop,
 * an async read is retried like a sync one, and a failed `gh` rejects with
 * the shape `describeReadFailure` reads.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { createReadGuard } from './queue-read-guard.mjs';
import { readQueuedWithRetryAsync } from './queue-health.mjs';
import { ghApi } from './queue-run-reads.mjs';
import { tempDir } from './test-tmpdir.mjs';

const RATE_LIMIT = Object.assign(new Error('Command failed'), {
	status: 1,
	stderr: 'gh: API rate limit exceeded for installation ID 1. (HTTP 403)',
});

test('an async read that fails once is tried again and its answer used', async () => {
	let calls = 0;
	let slept = 0;
	const read = await readQueuedWithRetryAsync(
		'WolffM/x',
		async () => {
			if (calls++ === 0) throw Object.assign(new Error('x'), { status: 1, stderr: 'HTTP 502' });
			return ['run-line'];
		},
		{ sleep: async () => slept++ }
	);
	assert.deepEqual(read, { ok: true, created: ['run-line'] });
	assert.equal(calls, 2);
	assert.equal(slept, 1);
});

test('a rate limit met by a concurrent read stops every read after it, sync or async', async () => {
	const guard = createReadGuard({ timeoutMs: 1000, retryDelayMs: 0, sleepSync: () => {} });
	const first = await guard.readAsync('WolffM/a', 'queued listing', async () => {
		throw RATE_LIMIT;
	});
	assert.equal(first.ok, false);
	assert.match(first.reason, /API rate limit exceeded/);

	let asked = 0;
	const later = await guard.readAsync('WolffM/b', 'queued listing', async () => asked++);
	const sync = guard.read('WolffM/c', 'runners listing', () => asked++);
	// MUTATION: drop the stop and `asked` is 2.
	assert.equal(asked, 0);
	assert.match(later.reason, /already spent this sweep .* queued listing not attempted/);
	assert.match(sync.reason, /runners listing not attempted/);
});

test('any other failure does not stop the sweep', async () => {
	const guard = createReadGuard({ timeoutMs: 1000, retryDelayMs: 0, sleepSync: () => {} });
	await guard.readAsync('WolffM/a', 'queued listing', async () => {
		throw Object.assign(new Error('x'), { status: 1, stderr: 'HTTP 404: Not Found' });
	});
	const next = await guard.readAsync('WolffM/b', 'queued listing', async () => ['ok']);
	assert.deepEqual(next, { ok: true, created: ['ok'] });
});

test('a gh that fails rejects with its exit status and stderr, so the reason names the cause', async () => {
	const dir = tempDir('fleet-qh-ghapi-');
	const bin = join(dir, 'gh');
	writeFileSync(bin, '#!/bin/sh\necho "gh: Not Found (HTTP 404)" >&2\nexit 4\n');
	chmodSync(bin, 0o755);
	const path = process.env.PATH;
	process.env.PATH = `${dir}:${path}`;
	try {
		const guard = createReadGuard({ timeoutMs: 5000, retryDelayMs: 0, sleepSync: () => {} });
		const read = await guard.readAsync('WolffM/x', 'queued listing', () =>
			ghApi(['repos/WolffM/x/actions/runs'], 5000)
		);
		assert.equal(read.ok, false);
		assert.equal(read.reason, 'exit 4: gh: Not Found (HTTP 404) (attempt 2/2)');
	} finally {
		process.env.PATH = path;
	}
});
