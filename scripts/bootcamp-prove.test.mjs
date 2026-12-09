import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import process from 'node:process';

import { writeProof } from '../dist/lib/measured-proof.js';
import { deadlineOf, KILL_MARGIN_MS, printProveResults } from './lib/bootcamp-canary.mjs';
import { TRIALS_FILE } from './lib/bootcamp-trial.mjs';

import {
	CLAW,
	DOCKER_PRESENT_CASE,
	BACKSTOP_TOOLS_PRESENT_CASE,
	JDK_PRESENT_CASE,
	NO_DATA_ENDPOINT,
	run,
	SCRIPTS,
} from './lib/bootcamp-fixtures.mjs';

// ---------------------------------------------------------------------------
// `--prove` (wave 4e, #102) — the CPU pre-filter and the `--due` freshness
// skip, the two gates that fire BEFORE bootcamp would ever drain a node or
// shell out to `fleet prove-job`. The canary-dispatch path itself is already
// proven end to end in `prove-job.test.mjs`/`prove-job.test.ts`; re-driving a
// real drain + a real prove-job subprocess from inside THIS fixture would
// mean standing up a second, parallel copy of that machinery, so this stays
// at the boundary: does bootcamp correctly SKIP, naming why, without ever
// reaching for the node a second time.
//
// RAM IS KEPT BELOW `JDK21_MIN_INSTALLED_MB` DELIBERATELY: `maven`'s REPAIRS
// entry installs on any node whose declared RAM clears that floor, regardless
// of whether it has earned the label yet (the two are independent — see
// `toolchain-floor.mjs`). A low-RAM fixture node never triggers that install
// attempt; the JDK itself applies to every claw and the shim answers its
// detect as present, so the probe is the only thing these two tests are about.
/** A recorded trial verdict for CLAW's jdk21, `days` old (lib/bootcamp-trial.mjs). */
function writeTrialRecord(stateDir, days, raw = null) {
	writeFileSync(
		join(stateDir, TRIALS_FILE),
		raw ??
			JSON.stringify({
				[`${CLAW}\u0000jdk21`]: {
					node: CLAW,
					capability: 'jdk21',
					verdict: 'pass',
					runs: 5,
					at: new Date(Date.now() - days * 86_400_000).toISOString(),
				},
			})
	);
}

function proveFixture({ cores = 8, excludeRepos, extraClaw = false, busy = null } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'fleet-bootcamp-prove-'));
	const manifestDir = join(root, 'manifests');
	const stateDir = join(root, 'state');
	const bin = join(root, 'bin');
	for (const d of [manifestDir, stateDir, bin]) mkdirSync(d, { recursive: true });
	const manifestPath = join(manifestDir, 'fleet-runner-manifest.json');
	writeFileSync(
		manifestPath,
		JSON.stringify(
			{
				toolchain: { capabilities: [] },
				machines: {
					[CLAW]: {
						role: 'claw',
						labels: [],
						maxConcurrent: 2,
						minFreeMb: 1024,
						cores,
						ramGb: 8, // below JDK21_MIN_INSTALLED_MB (12 GiB) — no install attempt
						...(excludeRepos ? { excludeRepos } : {}),
					},
					// A second claw, so the real drain-node capacity guard lets CLAW go.
					...(extraClaw
						? {
								'fixture-claw-2.invalid': {
									role: 'claw',
									labels: [],
									maxConcurrent: 2,
									minFreeMb: 1024,
									cores: 4,
									ramGb: 8,
								},
							}
						: {}),
				},
			},
			null,
			2
		)
	);
	const calls = join(root, 'calls.log');
	const sshShim = join(bin, 'ssh');
	writeFileSync(
		sshShim,
		[
			'#!/bin/sh',
			// `busy`: the job count drain-node (an argument) and the drain wait
			// (a script) read, as the idle fixture answers them.
			...(busy === null ? [] : [`case "$*" in *pgrep*) echo ${busy}; exit 0 ;; esac`]),
			'script="$(cat)"',
			'case "$script" in',
			JDK_PRESENT_CASE,
			DOCKER_PRESENT_CASE,
			BACKSTOP_TOOLS_PRESENT_CASE,
			// The probe script itself mentions `[R]unner`, so it is matched first.
			...(busy === null
				? []
				: [
						'  *"capability-probe — EXECUTE"*)',
						`    echo PROBE >>${JSON.stringify(calls)}`,
						"    printf 'CAP jdk21 ok 21.0.1\\nPROBE-END\\n' ;;",
						`  *"[R]unner"*) echo ${busy}; exit 0 ;;`,
					]),
			'  *)',
			`    echo PROBE >>${JSON.stringify(calls)}`,
			"    printf 'CAP jdk21 ok 21.0.1\\nPROBE-END\\n' ;;",
			'esac',
			'',
		].join('\n')
	);
	chmodSync(sshShim, 0o755);
	return {
		root,
		manifestPath,
		stateDir,
		calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []),
		env: {
			...process.env,
			FLEET_MANIFEST_DIR: manifestDir,
			HADOKU_STATE_DIR: stateDir,
			HADOKU_SITE_ROOT: root,
			FLEET_DATA_URL: NO_DATA_ENDPOINT,
			PATH: `${bin}:${process.env.PATH}`,
		},
	};
}

test('--prove is OFF by default — no CPU check, no $proof read, no canary, byte-identical to before this wave', () => {
	const f = proveFixture({ cores: 4 });
	try {
		const r = run(['--machine', CLAW, '--no-push', '--json'], f.env);
		assert.equal(r.code, 0, `${r.out}\n${r.err}`);
		const doc = JSON.parse(r.out);
		assert.ok(!('prove' in doc), 'the prove key is absent entirely without the flag');
		assert.deepEqual(f.calls(), ['PROBE'], 'exactly the existing probe, nothing more');
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("--prove skips an undersized node's canary on the CPU floor — one probe, never a drain", () => {
	const f = proveFixture({ cores: 4 }); // claw-3-shaped: below JDK21_CANARY_MIN_THREADS (6)
	try {
		const r = run(['--machine', CLAW, '--no-push', '--prove', '--json'], f.env);
		assert.equal(r.code, 0, `${r.out}\n${r.err}`);
		const doc = JSON.parse(r.out);
		assert.deepEqual(doc.prove, [
			{
				node: CLAW,
				capability: 'jdk21',
				status: 'skipped',
				reason: 'CPU floor not met for the canary (cores=4)',
			},
		]);
		assert.deepEqual(
			f.calls(),
			['PROBE'],
			'the pre-filter decided without ever draining the node or shelling out to prove-job'
		);
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test('--prove --due <n> skips a node with an existing FRESH pass — "not due yet", no canary attempted', async () => {
	const f = proveFixture({ cores: 8 }); // clears the CPU floor
	try {
		await writeProof(
			{
				node: CLAW,
				capability: 'jdk21',
				runId: 1,
				runner: 'jit-fixture-claw-1-proof-hadoku-cardtable-j0-r0-1',
				conclusion: 'success',
				durationSec: 300,
				evidenceMatched: true,
				budgetSec: null,
				verdict: 'pass',
				why: 'pass (budget unbootstrapped: 0/2 proven node(s))',
				at: new Date(Date.now() - 1 * 86_400_000).toISOString(),
			},
			{ dir: f.stateDir }
		);
		// And a fresh trial verdict: without one, a passing claw is owed its
		// trial runs (lib/bootcamp-trial.mjs), which the trial tests below cover.
		writeTrialRecord(f.stateDir, 1);
		const r = run(['--machine', CLAW, '--no-push', '--prove', '--due', '30', '--json'], f.env);
		assert.equal(r.code, 0, `${r.out}\n${r.err}`);
		const doc = JSON.parse(r.out);
		assert.equal(doc.prove.length, 1);
		assert.equal(doc.prove[0].status, 'not-due');
		assert.match(doc.prove[0].reason, /last pass .* \(1\.0\/30d\)/);
		assert.deepEqual(f.calls(), ['PROBE'], 'an existing fresh pass never triggers a new canary');
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test('--prove waits out --due after a FAIL too, so a failing node is not drained every night', async () => {
	const f = proveFixture({ cores: 8 });
	try {
		await writeProof(
			{
				node: CLAW,
				capability: 'jdk21',
				runId: 1,
				runner: 'jit-fixture-claw-1-proof-hadoku-cardtable-j0-r0-1',
				conclusion: 'failure',
				durationSec: 300,
				evidenceMatched: false,
				budgetSec: null,
				verdict: 'fail',
				why: 'the job failed',
				at: new Date(Date.now() - 3 * 86_400_000).toISOString(),
			},
			{ dir: f.stateDir }
		);
		const r = run(['--machine', CLAW, '--no-push', '--prove', '--due', '25', '--json'], f.env);
		assert.equal(r.code, 0, `${r.out}\n${r.err}`);
		const doc = JSON.parse(r.out);
		assert.equal(doc.prove[0].status, 'not-due');
		assert.match(doc.prove[0].reason, /last fail .* \(3\.0\/25d\)/);
		assert.equal(doc.prove.length, 1, 'nor handed a trial run: a trial follows a passing proof');
		assert.deepEqual(f.calls(), ['PROBE']);
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test('--prove retries at once after an ERROR: it says nothing about the node, so it never waits out --due', async () => {
	const f = proveFixture({ cores: 8 });
	try {
		await writeProof(
			{
				node: CLAW,
				capability: 'jdk21',
				runId: 1,
				runner: null,
				conclusion: null,
				durationSec: null,
				evidenceMatched: false,
				budgetSec: null,
				verdict: 'error',
				why: 'the workflow skipped the job',
				at: new Date(Date.now() - 1 * 86_400_000).toISOString(),
			},
			{ dir: f.stateDir }
		);
		const r = run(['--machine', CLAW, '--no-push', '--prove', '--due', '25', '--json'], f.env);
		const doc = JSON.parse(r.out);
		assert.notEqual(doc.prove[0].status, 'not-due', JSON.stringify(doc.prove));
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test("--prove skips a node that excludes the canary's repo — never drained for a proof it cannot use", () => {
	const f = proveFixture({
		cores: 8,
		excludeRepos: { 'WolffM/hadoku-cardtable': 'fixture: declines cardtable' },
	});
	try {
		const r = run(['--machine', CLAW, '--no-push', '--prove', '--json'], f.env);
		assert.equal(r.code, 0, `${r.out}\n${r.err}`);
		const doc = JSON.parse(r.out);
		assert.deepEqual(doc.prove, [
			{
				node: CLAW,
				capability: 'jdk21',
				status: 'skipped',
				reason: 'WolffM/hadoku-cardtable is excluded on this node',
			},
		]);
		assert.deepEqual(f.calls(), ['PROBE']);
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test('a DUE canary that could not run (never went quiet, drain refused) is a finding; a not-due or excluded one is not', () => {
	const lines = [];
	const recorded = [];
	const ctx = {
		findings: 0,
		log: (m) => lines.push(m),
		finding(node, kind, reason) {
			ctx.findings++;
			recorded.push({ node, kind, reason });
		},
	};
	printProveResults(ctx, [
		{
			node: 'claw-8',
			capability: 'jdk21',
			status: 'deferred',
			reason: 'never went quiet: timed out',
		},
		{ node: 'claw-9', capability: 'jdk21', status: 'not-due', reason: 'last pass … (1.0/25d)' },
		{ node: 'claw-1', capability: 'jdk21', status: 'skipped', reason: 'excluded' },
	]);
	assert.equal(ctx.findings, 1);
	assert.ok(lines.some((l) => /DEFERRED: jdk21@claw-8 — never went quiet/.test(l)));
	// …and the finding carries its reason into the --json document.
	assert.deepEqual(recorded, [
		{
			node: 'claw-8',
			kind: 'canary-deferred',
			reason: 'jdk21: never went quiet: timed out; the proof is due and was not re-run',
		},
	]);
});

// ── the canary's capture is file-based, not a pipe (F6, #33) ───────────────
//
// `runCanary` is not exported from the CLI; since wave 5p lane D it lives in
// `scripts/lib/bootcamp-canary.mjs` (bootcamp.mjs passes its flags and
// run-scoped state in through `ctx`), and the comment above this block
// already explains why a real drain + a real prove-job subprocess is not
// re-driven from this fixture: it would stand up a second copy of that
// machinery. The CORRECTNESS of the file-vs-pipe fix is proven directly
// against the shared helper in `spawn-json.test.mjs` ("a large document
// survives whole"); this is the TOPOLOGY half — that `runCanary` actually
// calls through that helper, with the same argv and ceiling the old
// `execFileSync` call used, so a revert to the pipe-capturing shape is caught
// here even though no fixture drives a real canary this big.
test('the canary reads fleet prove-job through spawnJsonToFile, not a pipe', () => {
	const src = readFileSync(join(SCRIPTS, 'lib', 'bootcamp-canary.mjs'), 'utf8');
	assert.match(src, /import \{ spawnJsonToFile \} from '\.\/spawn-json\.mjs';/);
	assert.ok(
		!src.includes("from 'node:child_process'"),
		'execFileSync is no longer imported at all'
	);
	const canary = src.slice(
		src.indexOf('async function proveOnce'),
		src.indexOf('async function proveWorkloads')
	);
	assert.doesNotMatch(
		canary,
		/execFileSync\(/,
		'the prove-job spawn must not go back to a pipe-capturing execFileSync call'
	);
	assert.match(
		canary,
		/spawnJsonToFile\(\s*process\.execPath,\s*\[\s*ctx\.PROVE_JOB_SCRIPT,\s*'--node',\s*name,\s*'--capability',\s*id,\s*'--json',\s*'--under-own-drain',\s*\/\/[^\n]*\n\s*\.\.\.\(trial \? \['--no-record'\] : \[\]\),\s*\],\s*\{\s*timeoutMs: Math\.max\(1, Math\.min\(CANARY_TIMEOUT_MS, ctx\.deadline\.ms - Date\.now\(\)\)\),\s*onChild: \(child\) => ctx\.stop\.track\(child\),\s*\}\s*\)/,
		"the same argv (a trial run adds --no-record), the 45-minute ceiling cut to the caller's kill (#198), and the child tracked by the run stop"
	);
	assert.match(src, /export const CANARY_TIMEOUT_MS = 45 \* 60_000;/);
	assert.match(
		canary,
		/doc === null/,
		'parseable stdout — not the exit code — decides the outcome'
	);
});

// ── the caller's kill time (#198) ───────────────────────────────────────────
//
// 2026-12-03: a new workload-gated label made its proof due on every node at
// once, and seven serial canaries ran past the window and the caller's kill.
// mgmt-api tells a one-shot when it is killed (HADOKU_KILL_AT_MS). A canary
// starts only with CANARY_MIN_MS left before that, less the run's own margin;
// the rest are postponed, a finding only when a pass lapses meanwhile.
/** The caller kills the run 10 min from now: inside the margin plus a canary's minimum. */
const killSoon = (env) => ({ ...env, HADOKU_KILL_AT_MS: String(Date.now() + 10 * 60_000) });
const proofAt = (verdict, days) => ({
	node: CLAW,
	capability: 'jdk21',
	runId: 1,
	runner: null,
	conclusion: verdict === 'pass' ? 'success' : null,
	durationSec: null,
	evidenceMatched: verdict === 'pass',
	budgetSec: null,
	verdict,
	why: 'fixture',
	at: new Date(Date.now() - days * 86_400_000).toISOString(),
});

test('HADOKU_KILL_AT_MS: a due canary too close to the kill is postponed, never drained, not a finding', async () => {
	const f = proveFixture({ cores: 8 });
	try {
		await writeProof(proofAt('error', 1), { dir: f.stateDir });
		const r = run(['--machine', CLAW, '--no-push', '--prove', '--json'], killSoon(f.env));
		assert.equal(r.code, 0, `${r.out}\n${r.err}`);
		const [p] = JSON.parse(r.out).prove;
		assert.equal(p.status, 'postponed');
		assert.match(
			p.reason,
			/^killed at \d{4}-\d\d-\d\dT[\d:.]+Z \(HADOKU_KILL_AT_MS\): \d+ min left after the run's own 5, a canary starts with 20; proved on a later run$/
		);
		assert.equal(p.lapsing, false);
		assert.deepEqual(f.calls(), ['PROBE'], 'no drain, no canary');
		assert.ok(
			!existsSync(join(f.stateDir, 'fleet-drain.json')) ||
				!readFileSync(join(f.stateDir, 'fleet-drain.json'), 'utf8').includes(CLAW)
		);
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test('HADOKU_KILL_AT_MS: postponing a pass that lapses before the next run IS a finding', async () => {
	const f = proveFixture({ cores: 8 });
	try {
		await writeProof(proofAt('pass', 29.5), { dir: f.stateDir });
		const r = run(
			['--machine', CLAW, '--no-push', '--prove', '--due', '25', '--json'],
			killSoon(f.env)
		);
		assert.equal(r.code, 1, `${r.out}\n${r.err}`);
		const doc = JSON.parse(r.out);
		assert.equal(doc.prove[0].status, 'postponed');
		assert.equal(doc.prove[0].lapsing, true);
		assert.ok(doc.findings.some((x) => x.kind === 'canary-postponed' && x.node === CLAW));
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test('killed mid-canary, bootcamp lifts the canary drain and exits 143 (#198)', async () => {
	// The 2026-12-03 shape: the caller's kill arrived while a canary held its
	// node drained. The drain lands, then the run is signalled while it waits.
	// Busy, so the canary drains and then waits for quiet it never gets.
	const f = proveFixture({ cores: 8, extraClaw: true, busy: 1 });
	const drainFile = join(f.stateDir, 'fleet-drain.json');
	const drained = () =>
		existsSync(drainFile) && JSON.parse(readFileSync(drainFile, 'utf8')).nodes?.[CLAW];
	let child;
	try {
		await writeProof(proofAt('error', 1), { dir: f.stateDir });
		child = spawn(
			process.execPath,
			[join(SCRIPTS, 'bootcamp.mjs'), '--machine', CLAW, '--no-push', '--prove', '--json'],
			{ env: f.env, stdio: 'ignore' }
		);
		const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
		const deadline = Date.now() + 60_000;
		while (!drained()) {
			assert.ok(Date.now() < deadline, 'bootcamp never drained the canary node');
			await new Promise((r) => setTimeout(r, 25));
		}
		assert.match(drained().reason, /jdk21 workload canary/);
		child.kill('SIGTERM');
		assert.equal(await exited, 143);
		assert.ok(!drained(), 'a killed bootcamp left the canary node drained');
	} finally {
		child?.kill('SIGKILL');
		rmSync(f.root, { recursive: true, force: true });
	}
});

test('deadlineOf: the kill time less the run margin; no kill time is no deadline, never an invented one', () => {
	const killAt = Date.now() + 3_600_000;
	assert.deepEqual(deadlineOf(String(killAt)), {
		ms: killAt - KILL_MARGIN_MS,
		killAt: new Date(killAt).toISOString(),
	});
	for (const raw of [undefined, '', 'soon', '0', '-5'])
		assert.deepEqual(deadlineOf(raw), { ms: Infinity, killAt: null }, String(raw));
});

// ── the label trial (lib/bootcamp-trial.mjs) ────────────────────────────────
//
// A claw whose proof passed and which has fewer than five canary runs in the
// window is handed the runs it lacks, unrecorded as $proof. Shadow: a trial
// outcome is never a finding. These stop at the deadline, before any drain:
// the drain-and-run itself is runCanary's, covered above and in prove-job's tests.

test('the trial: a passing claw with no canary runs is owed five, postponed by the kill, never a finding', async () => {
	const f = proveFixture({ cores: 8 });
	try {
		await writeProof(proofAt('pass', 1), { dir: f.stateDir });
		const r = run(
			['--machine', CLAW, '--no-push', '--prove', '--due', '25', '--json'],
			killSoon(f.env)
		);
		assert.equal(r.code, 0, `${r.out}\n${r.err}`);
		const doc = JSON.parse(r.out);
		assert.deepEqual(
			doc.prove.map((p) => [p.status, p.result ?? null, p.run ?? null]),
			[
				['not-due', null, null],
				['trial', 'postponed', '1/5'],
			]
		);
		assert.deepEqual(f.calls(), ['PROBE'], 'no drain, no canary');
		const t = doc.labelTrials.proof.find((x) => x.capability === 'jdk21');
		assert.deepEqual([t.node, t.verdict, t.runs, t.need], [CLAW, 'trial', 0, 5]);
		assert.deepEqual(doc.labelTrials.recorded, []);
		assert.ok(!('error' in doc.labelTrials));
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test('the trial: a stale verdict is owed its runs again; a fresh one is not', async () => {
	const f = proveFixture({ cores: 8 });
	try {
		await writeProof(proofAt('pass', 1), { dir: f.stateDir });
		writeTrialRecord(f.stateDir, 26);
		const args = ['--machine', CLAW, '--no-push', '--prove', '--due', '25', '--json'];
		const stale = JSON.parse(run(args, killSoon(f.env)).out);
		assert.equal(stale.prove.filter((p) => p.status === 'trial').length, 1);
		writeTrialRecord(f.stateDir, 2);
		const fresh = JSON.parse(run(args, killSoon(f.env)).out);
		assert.deepEqual(
			fresh.prove.map((p) => p.status),
			['not-due']
		);
		assert.equal(fresh.labelTrials.proof.find((x) => x.capability === 'jdk21').fresh, true);
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});

test('the trial: an unreadable record hands out nothing and writes nothing, and says why', async () => {
	const f = proveFixture({ cores: 8 });
	try {
		await writeProof(proofAt('pass', 1), { dir: f.stateDir });
		writeTrialRecord(f.stateDir, 0, '{ torn');
		const r = run(
			['--machine', CLAW, '--no-push', '--prove', '--due', '25', '--json'],
			killSoon(f.env)
		);
		assert.equal(r.code, 0, `${r.out}\n${r.err}`);
		const doc = JSON.parse(r.out);
		assert.deepEqual(
			doc.prove.map((p) => p.status),
			['not-due']
		);
		assert.match(doc.labelTrials.error, /label-trials\.json is malformed/);
		assert.equal(readFileSync(join(f.stateDir, TRIALS_FILE), 'utf8'), '{ torn');
	} finally {
		rmSync(f.root, { recursive: true, force: true });
	}
});
