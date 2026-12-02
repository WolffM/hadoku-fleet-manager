/**
 * `avx2`: the probe block EXECUTED, on this host's real CPU and on stubs.
 *
 * WHAT RUNS. The real script, phase `presence`, under `/bin/bash` with a PATH
 * that is ONLY a fixture bin. The first test links the host's real python3,
 * so the block runs the real instructions on whatever CPU runs this suite,
 * and the answer must agree with that CPU's own /proc/cpuinfo flags: CI runs
 * on claws, and two of them lack AVX2. The rest stub python3 to die on a real
 * SIGILL, fail some other way, or be absent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { capability, meetsBar } from '../dist/lib/capability-registry.js';

const PROBE = join(dirname(fileURLToPath(import.meta.url)), 'capability-probe.sh');

function which(u) {
	for (const d of ['/usr/bin', '/bin', '/usr/local/bin']) {
		if (existsSync(join(d, u))) return join(d, u);
	}
	throw new Error(`${u} not found on this host`);
}

/**
 * @param {'real' | string | null} python  'real' links the host's python3; a
 *   string is a stub's shell body; null leaves python3 off the PATH
 */
async function probeAvx2(python) {
	const root = mkdtempSync(join(tmpdir(), 'fleet-probe-avx2-'));
	const bin = join(root, 'bin');
	for (const d of [bin, join(root, 'tmp'), join(root, 'home')]) mkdirSync(d, { recursive: true });
	for (const u of ['date', 'mktemp', 'rm', 'cat', 'hostname', 'cut', 'awk']) {
		symlinkSync(which(u), join(bin, u));
	}
	if (python === 'real') {
		symlinkSync(which('python3'), join(bin, 'python3'));
	} else if (python !== null) {
		writeFileSync(join(bin, 'python3'), `#!/bin/sh\n${python}\n`);
		chmodSync(join(bin, 'python3'), 0o755);
	}
	try {
		const { stdout } = await promisify(execFile)('/bin/bash', [PROBE], {
			encoding: 'utf8',
			cwd: root,
			timeout: 60_000,
			env: {
				PATH: bin,
				HOME: join(root, 'home'),
				TMPDIR: join(root, 'tmp'),
				TZ: 'UTC',
				CAP_PROBE_PHASE: 'presence',
			},
		});
		return stdout.split('\n').find((l) => l.startsWith('CAP avx2 ')) ?? null;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

/** Whether this host's own cpuinfo names every x86-64-v3 flag the block executes. */
function cpuinfoSaysV3() {
	const flags = new Set(
		(readFileSync('/proc/cpuinfo', 'utf8').match(/^flags\s*:(.*)$/m)?.[1] ?? '').trim().split(/\s+/)
	);
	return ['avx2', 'fma', 'bmi2'].every((f) => flags.has(f));
}

test('on this host the executed instructions agree with its own cpuinfo', async () => {
	const line = await probeAvx2('real');
	assert.equal(line, cpuinfoSaysV3() ? 'CAP avx2 ok x86-64-v3' : 'CAP avx2 no sigill');
});

test('a CPU that traps the instructions: a real SIGILL reads as sigill, never as ok', async () => {
	assert.equal(await probeAvx2('kill -ILL $$'), 'CAP avx2 no sigill');
});

test('each other failure is named, never a pass', async () => {
	assert.equal(await probeAvx2(null), 'CAP avx2 no no-python3');
	assert.equal(await probeAvx2('exit 1'), 'CAP avx2 no probe-failed-1');
});

test('the registry proves avx2 on the ok line and only on it', () => {
	const avx2 = capability('avx2');
	assert.equal(meetsBar(avx2, true, 'x86-64-v3').proven, true);
	assert.equal(meetsBar(avx2, false, 'sigill').proven, false);
	assert.equal(avx2.measure, undefined);
	assert.deepEqual(avx2.jobProof.budget, { factor: 3, minProven: 2 });
	assert.match('avx2 proof: knip reported 126 findings', new RegExp(avx2.jobProof.evidence, 'i'));
	assert.doesNotMatch(
		'avx2 proof: knip reported 0 findings',
		new RegExp(avx2.jobProof.evidence, 'i')
	);
});
