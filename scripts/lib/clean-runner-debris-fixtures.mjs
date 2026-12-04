// clean-runner-debris.sh's test harness, shared by its test files. Drives the
// REAL script against fixture roots only: never the real /tmp, ~/.hadoku, or
// ~/.cache.
//
// FENCE: every spawn of the script goes through run() below, which THROWS
// unless HOME, TMPFS_ROOT, TMPDIR_DISK, NODE_COMPILE_CACHE_DISK, JIT_ROOT and
// RUNNER_ENV_FILE are all set and all resolve inside the fixture root passed
// to it. No test may spawn the script any other way. The ambient process env
// is never spread into the child — only PATH (stub bin dir first) plus the
// fixture vars and the knobs each test is exercising.

import { after } from 'node:test';
import { spawnSync } from 'node:child_process';
import {
	mkdtempSync,
	mkdirSync,
	writeFileSync,
	utimesSync,
	readdirSync,
	chmodSync,
	rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const SH = join(__dirname, '..', 'clean-runner-debris.sh');
const REQUIRED_VARS = [
	'HOME',
	'TMPFS_ROOT',
	'TMPDIR_DISK',
	'NODE_COMPILE_CACHE_DISK',
	'JIT_ROOT',
	'RUNNER_ENV_FILE',
];

/** Every fixture and stub dir this file creates, removed when the suite ends.
 *  They used to be left behind: 1,331 `crd-fix-*` and 1,209 `crd-bin-*` sat in
 *  the claws' /tmp on 2026-10-10, from CI runs of this very suite. */
export const created = [];
after(() => {
	for (const d of created) rmSync(d, { recursive: true, force: true });
});

/** A fresh fixture root for one test. Nothing outside it may be touched. */
export function mkfixture() {
	const d = mkdtempSync(join(tmpdir(), 'crd-fix-'));
	created.push(d);
	return d;
}

/** Age a path N minutes (or days*1440) into the past. */
export function age(path, minutesAgo) {
	const t = (Date.now() - minutesAgo * 60_000) / 1000;
	utimesSync(path, t, t);
}

/** Age every entry under root (root included) N minutes into the past. */
export function ageAll(root, minutesAgo) {
	age(root, minutesAgo);
	for (const name of readdirSync(root, { recursive: true })) {
		age(join(root, name), minutesAgo);
	}
}

/** Build the standard fenced env for a fixture root; overrides win. */
export function baseEnv(fixtureRoot, overrides = {}) {
	const home = join(fixtureRoot, 'home');
	mkdirSync(home, { recursive: true });
	return {
		HOME: home,
		TMPFS_ROOT: join(fixtureRoot, 'tmp'),
		TMPDIR_DISK: join(fixtureRoot, 'disk-tmp'),
		NODE_COMPILE_CACHE_DISK: join(fixtureRoot, 'disk-tmp', 'node-compile-cache'),
		JIT_ROOT: join(home, '.hadoku', 'jit'),
		RUNNER_ENV_FILE: join(home, '.hadoku', 'runner.env'),
		APPLY: '1',
		...overrides,
	};
}

/** Fake pgrep/lsof/fuser. Default: nothing live, nothing open — deterministic
 *  regardless of what is actually installed or running on the host this
 *  suite executes on (CI runs it mid-job, with a real live Worker/Listener
 *  and a real tmpfs /tmp on the node; none of that may leak in). */
export function mkStubBin({
	workerPid,
	listenerPid,
	lsofHit,
	lsofOpen,
	lsofLog,
	mountOpts = 'rw,relatime',
} = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'crd-bin-'));
	created.push(dir);
	writeFileSync(
		join(dir, 'pgrep'),
		`#!/bin/sh\ncase "$2" in\n` +
			`Runner.Worker) ${workerPid ? `echo ${workerPid}; exit 0` : 'exit 1'} ;;\n` +
			`Runner.Listener) ${listenerPid ? `echo ${listenerPid}; exit 0` : 'exit 1'} ;;\n` +
			`esac\nexit 1\n`
	);
	// `lsofOpen`: paths reported open, in `lsof -Fn` form, which is what the
	// bulk passes ask for (one call per root, see open_tops()).
	const lsofBody = lsofOpen
		? lsofOpen.map((p) => `echo 'n${p}'`).join('\n') + '\nexit 0'
		: lsofHit
			? 'echo fake-open; exit 0'
			: 'exit 1';
	// `lsofLog`: a file each call appends its argv to, for asserting HOW lsof
	// was asked, not only what it answered.
	const logLine = lsofLog ? `echo "$*" >> '${lsofLog}'\n` : '';
	writeFileSync(join(dir, 'lsof'), `#!/bin/sh\n${logLine}${lsofBody}\n`);
	writeFileSync(join(dir, 'fuser'), `#!/bin/sh\nexit 1\n`);
	// The android sweep reads its mount's atime policy; never the host's.
	writeFileSync(join(dir, 'findmnt'), `#!/bin/sh\necho '${mountOpts}'\n`);
	for (const f of ['pgrep', 'lsof', 'fuser', 'findmnt']) chmodSync(join(dir, f), 0o755);
	return dir;
}

/** THE central spawn point. Throws if any required var escapes fixtureRoot. */
export function run(fixtureRoot, env, { stubBin } = {}) {
	for (const k of REQUIRED_VARS) {
		if (!(k in env) || !env[k]) throw new Error(`run(): ${k} must be set`);
		const v = resolve(env[k]);
		if (v !== fixtureRoot && !v.startsWith(fixtureRoot + sep)) {
			throw new Error(`run(): ${k}=${env[k]} escapes fixture root ${fixtureRoot}`);
		}
	}
	const bin = stubBin ?? mkStubBin();
	const full = { ...env, PATH: `${bin}:${process.env.PATH}` };
	return spawnSync('bash', [SH], { encoding: 'utf8', env: full });
}
