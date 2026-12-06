/**
 * The whole checker, `check-queue-health.mjs`, against a fake `gh`
 * (fleet-manager#214).
 *
 * The gate decided which runs to examine (a jobs read, and with it every
 * exemption: saturated, admission-full, drain hold, started) on the clock read
 * after the filtered listings, and aged them for the p95 on a clock read after
 * the unfiltered listing, 20 to 60 s later. A run that crossed the 300 s floor
 * in between was never examined and still counted. On 2026-12-06, 7 of 8 p95
 * pages were such runs, refused by the dispatcher on a full fleet. The unit
 * tests beside `queue-admission-full.mjs` could not see it: the rule was right
 * and the script never reached it.
 *
 * The fake stamps the run's creation 298 s before the queued listing answers
 * and holds the unfiltered listing for 3 s, so the run is under the floor when
 * the listings end and over it by the old end-of-sweep clock, however fast or
 * slow the machine is.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { tempDir } from './test-tmpdir.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'check-queue-health.mjs');
const BUILT = join(ROOT, 'dist', 'runners', 'decision-log-storage.js');

const REPO = 'WolffM/fixture-queue-repo';
const RUN = 4_700_000_001;
const JOB = 146_000_000_001;
/** Not a fleet node: a fixture named like a real one goes red only on that node. */
const NODE = 'fixture-node-a';

/**
 * A `gh` that answers the five reads the checker makes, in the shapes its `-q`
 * filters produce. `ageSec` is the run's age when the queued listing answers;
 * `unfilteredDelayMs` holds the unfiltered listing, the last read of a sweep.
 */
function fakeGh({ ageSec, unfilteredDelayMs }) {
	const dir = tempDir('fleet-qh-gh-');
	const stamp = join(dir, 'created');
	const bin = join(dir, 'gh');
	writeFileSync(
		bin,
		`#!${process.execPath}
const fs = require('node:fs');
const url = process.argv[3] ?? '';
const created = () => fs.readFileSync(${JSON.stringify(stamp)}, 'utf8');
if (url.includes('status=queued')) {
	const at = new Date(Date.now() - ${ageSec * 1000}).toISOString().replace(/\\.\\d+Z$/, 'Z');
	fs.writeFileSync(${JSON.stringify(stamp)}, at);
	console.log(\`${RUN} \${at} 11 main\`);
} else if (url.includes('status=pending')) {
	// none
} else if (url.includes('/jobs')) {
	console.log(JSON.stringify({ total: 1, running: 0, inProgress: [], queued: [
		{ id: ${JOB}, name: 'build', labels: ['self-hosted', 'hadoku-builder'], created_at: created() },
	] }));
} else if (url.includes('/runners')) {
	console.log('[]');
} else if (url.includes('actions/runs?')) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${unfilteredDelayMs});
	console.log(\`${RUN} queued \${created()}\`);
} else {
	console.error('fake gh: unexpected ' + process.argv.slice(2).join(' '));
	process.exit(1);
}
`
	);
	chmodSync(bin, 0o755);
	return dir;
}

/** The dispatcher refused the job `rowKind` on a full node, and minted another run onto it. */
function stateWith(rowKind) {
	const state = tempDir('fleet-qh-state-');
	const dir = join(state, 'dispatch-decisions');
	mkdirSync(dir, { recursive: true });
	const now = Date.now();
	const at = (agoSec) => new Date(now - agoSec * 1000).toISOString();
	const capacity = [{ node: NODE, busy: 2, max: 2 }];
	const rows = [
		{
			v: 1,
			at: at(60),
			kind: 'placed',
			outcome: 'minted',
			repo: 'WolffM/other',
			runId: 4_700_000_002,
			jobId: 146_000_000_002,
			winner: NODE,
			refused: [],
			capacity,
		},
		{
			v: 1,
			at: at(20),
			kind: rowKind,
			outcome: null,
			repo: REPO,
			runId: RUN,
			jobId: JOB,
			jobName: 'build',
			winner: null,
			refused:
				rowKind === 'unplaceable' ? [{ node: NODE, reason: 'at capacity: 2/2 in flight' }] : [],
			capacity,
		},
	];
	const day = new Date(now).toISOString().slice(0, 10);
	writeFileSync(join(dir, `${day}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
	return state;
}

function manifestsFor() {
	const dir = tempDir('fleet-qh-manifests-');
	cpSync(join(ROOT, 'manifests'), dir, { recursive: true });
	writeFileSync(join(dir, 'fleet-runner-coverage.json'), JSON.stringify({ repos: [REPO] }));
	return dir;
}

function sweep(gh, state) {
	let out;
	try {
		out = execFileSync(process.execPath, [SCRIPT, '--json'], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			env: {
				...process.env,
				PATH: `${gh}:${process.env.PATH}`,
				FLEET_MANIFEST_DIR: manifestsFor(),
				HADOKU_STATE_DIR: state,
				FLEET_USAGE_DIR: 'off',
			},
			timeout: 60_000,
		});
	} catch (err) {
		out = err.stdout;
	}
	return JSON.parse(out);
}

test('a run that crosses the floor while the sweep reads is aged as of the look (#214)', (t) => {
	if (!existsSync(BUILT)) return t.skip('dist is not built');
	const r = sweep(fakeGh({ ageSec: 298, unfilteredDelayMs: 3000 }), stateWith('unplaceable'));
	// Before the fix: p95 ≈ 301 s from the end-of-sweep clock, never examined, red.
	assert.ok(r.p95 <= r.failSeconds, JSON.stringify(r));
	assert.equal(r.ok, true, JSON.stringify(r.findings));
});

test('a run past the floor when the listings end is examined: refused on a full fleet is capacity', (t) => {
	if (!existsSync(BUILT)) return t.skip('dist is not built');
	const r = sweep(fakeGh({ ageSec: 302, unfilteredDelayMs: 3000 }), stateWith('unplaceable'));
	assert.equal(r.saturated, 1, JSON.stringify(r));
	assert.equal(r.saturatedRuns[0].via, 'dispatcher');
	assert.equal(r.p95, 0);
	assert.equal(r.ok, true, JSON.stringify(r.findings));
});

test('a run left in the p95 says which exemption failed, in the finding (#214)', (t) => {
	if (!existsSync(BUILT)) return t.skip('dist is not built');
	const r = sweep(fakeGh({ ageSec: 320, unfilteredDelayMs: 0 }), stateWith('in-flight'));
	assert.equal(r.ok, false);
	assert.equal(r.saturated, 0);
	assert.match(r.waiting[0].why, /^build \(146000000001\): latest row `in-flight` at /);
	assert.match(
		r.findings[0],
		/not called capacity: WolffM\/fixture-queue-repo run 4700000001 3\d\ds, build/
	);
});
