/**
 * `trunk-linters`: the probe block EXECUTED against trunk-shaped caches.
 *
 * WHAT RUNS. The real script, phase `presence`, under `/bin/bash` with a PATH
 * that is ONLY a fixture bin and a HOME holding a fixture ~/.cache/trunk. The
 * broken venvs fail the way claw-1's and claw-6's did on 2026-12-04: an entry
 * script whose shebang names an interpreter in a directory this user cannot
 * enter (execve EACCES, exit 126), and a python3 that is a link to a
 * directory, not an interpreter.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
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

/** A venv dir under the fixture cache, with pyvenv.cfg. */
function venv(home, tool, version) {
	const dir = join(home, '.cache/trunk/tools', tool, version);
	mkdirSync(join(dir, 'bin'), { recursive: true });
	writeFileSync(join(dir, 'pyvenv.cfg'), `home = ${home}/.cache/trunk/tools/python/3.14.4/bin\n`);
	return dir;
}

function script(path, body) {
	writeFileSync(path, body);
	chmodSync(path, 0o755);
}

/** @param {(home: string, root: string) => void} build  lays out the cache */
async function probeTrunk(build) {
	const root = mkdtempSync(join(tmpdir(), 'fleet-probe-trunk-'));
	const bin = join(root, 'bin');
	const home = join(root, 'home');
	for (const d of [bin, join(root, 'tmp'), home]) mkdirSync(d, { recursive: true });
	for (const u of ['date', 'mktemp', 'rm', 'cat', 'hostname', 'cut', 'awk', 'timeout']) {
		symlinkSync(which(u), join(bin, u));
	}
	build(home, root);
	try {
		const { stdout } = await promisify(execFile)('/bin/bash', [PROBE], {
			encoding: 'utf8',
			cwd: root,
			timeout: 60_000,
			env: {
				PATH: bin,
				HOME: home,
				TMPDIR: join(root, 'tmp'),
				TZ: 'UTC',
				CAP_PROBE_PHASE: 'presence',
			},
		});
		return stdout.split('\n').find((l) => l.startsWith('CAP trunk-linters ')) ?? null;
	} finally {
		chmodSync(root, 0o755);
		for (const d of [join(root, 'other')]) if (existsSync(d)) chmodSync(d, 0o755);
		rmSync(root, { recursive: true, force: true });
	}
}

test('venvs whose tools run: ok, counting each', async () => {
	const line = await probeTrunk((home) => {
		script(join(venv(home, 'bandit', '1.9.4-041fcc7a'), 'bin/bandit'), '#!/bin/sh\nexit 0\n');
		const y = venv(home, 'yamllint', '1.38.0-6106e22e');
		script(join(y, 'bin/python3'), '#!/bin/sh\nexit 0\n');
	});
	assert.equal(line, 'CAP trunk-linters ok 2-venvs-ran');
});

test("an entry whose shebang names another user's home cannot execute: named, never ok", async () => {
	const line = await probeTrunk((home, root) => {
		const other = join(root, 'other');
		mkdirSync(other);
		script(join(other, 'python'), '#!/bin/sh\nexit 0\n');
		chmodSync(other, 0o000);
		script(join(venv(home, 'bandit', '1.9.4-041fcc7a'), 'bin/bandit'), `#!${other}/python\n`);
	});
	assert.equal(line, 'CAP trunk-linters no bandit@1.9.4-041fcc7a-exit-126');
});

// fleet-manager#362: `checkov --version` imports the whole package, ~11 s per
// venv from a cold cache, and ran a freshly booted claw-1's probe out of time.
test('a python entry runs its #! interpreter, never the tool: an import is not the check', async () => {
	const line = await probeTrunk((home, root) => {
		// Answers `-c pass` at once; anything else (the tool's own run) hangs past the test.
		script(
			join(root, 'python3.12'),
			'#!/bin/sh\n[ "$1" = -c ] && [ "$2" = pass ] && exit 0\nexec sleep 600\n'
		);
		const c = venv(home, 'checkov', '3.4.20-8bf6d949');
		script(join(c, 'bin/checkov'), `#!${root}/python3.12\nfrom checkov.main import Checkov\n`);
		// A binary entry (ruff) has no #! line and still runs itself.
		script(join(venv(home, 'ruff', '0.17.8-86cfa6d8'), 'bin/ruff'), '\x7fELF\nexit 0\n');
	});
	assert.equal(line, 'CAP trunk-linters ok 2-venvs-ran');
});

test('a python entry whose #! interpreter is gone is named, not passed', async () => {
	const line = await probeTrunk((home, root) => {
		const b = venv(home, 'black', '26.12.0-b196543c');
		script(join(b, 'bin/black'), `#!${root}/gone/bin/python\nimport sys\n`);
	});
	assert.equal(line, 'CAP trunk-linters no black@26.12.0-b196543c-exit-127');
});

test('a python3 re-pointed at the bare home is not an interpreter', async () => {
	const line = await probeTrunk((home) => {
		const isort = venv(home, 'isort', '9.0.2-13ea6341');
		symlinkSync(`${home}/`, join(isort, 'bin/python3'));
	});
	assert.equal(line, 'CAP trunk-linters no isort@9.0.2-13ea6341-exit-126');
});

test('no trunk cache at all: ok, nothing to run', async () => {
	assert.equal(await probeTrunk(() => {}), 'CAP trunk-linters ok 0-venvs-ran');
});

test('the registry proves trunk-linters on the ok line, and its evidence is vibeCheck’s summary', () => {
	const tl = capability('trunk-linters');
	assert.equal(meetsBar(tl, true, '8-venvs-ran').proven, true);
	assert.equal(meetsBar(tl, false, 'bandit@1.9.4-exit-126').proven, false);
	const evidence = new RegExp(tl.jobProof.evidence, 'i');
	assert.match(
		'  Trunk linters: 20 ran (actionlint, bandit, black, isort, yamllint), 0 failed',
		evidence
	);
	assert.doesNotMatch(
		'  Trunk linters: 20 ran (actionlint, bandit, black), 2 failed: bandit, black',
		evidence
	);
	assert.doesNotMatch('  Trunk linters: 3 ran (actionlint, eslint, prettier), 0 failed', evidence);
	// clippy fails on the scanned repo's own Rust fixture, on every claw: not a node finding.
	const six = (failed) =>
		`  Trunk linters: 6 ran (bandit, black, clippy, isort, ruff, yamllint), ${failed}`;
	assert.match(six('1 failed: clippy'), evidence);
	for (const linter of ['bandit', 'black', 'isort', 'ruff', 'yamllint'])
		assert.doesNotMatch(six(`2 failed: clippy, ${linter}`), evidence);
});
