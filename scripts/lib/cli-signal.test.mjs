/**
 * fleet-manager#198: a signal to the `fleet` wrapper reaches its command.
 *
 * mgmt-api's `execFile` timeout signals the pid it spawned, the wrapper. With
 * no handler there, the wrapper died and its script ran on, orphaned: on
 * 2026-12-03 `fleet bootcamp --prove` drained one more node and wrote
 * `$capabilities` 12 min after mgmt-api had killed it.
 *
 * The wrapper runs from a throwaway tree whose `dist/` and `scripts/lib/` are
 * the real ones (symlinked; `--preserve-symlinks-main` keeps the wrapper's
 * own path, which is where it finds its scripts) and whose
 * `check-queue-health.mjs` is a stand-in that records its pid and waits.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function wrapperTree({ handler = '' } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'fleet-cli-signal-'));
	symlinkSync(join(REPO, 'dist'), join(root, 'dist'));
	symlinkSync(join(REPO, 'node_modules'), join(root, 'node_modules'));
	writeFileSync(join(root, 'package.json'), readFileSync(join(REPO, 'package.json')));
	mkdirSync(join(root, 'scripts'));
	mkdirSync(join(root, 'state'));
	symlinkSync(join(REPO, 'scripts', 'lib'), join(root, 'scripts', 'lib'));
	writeFileSync(
		join(root, 'scripts', 'check-queue-health.mjs'),
		[
			"import { writeFileSync } from 'node:fs';",
			handler,
			'writeFileSync(process.env.PIDFILE, String(process.pid));',
			'setInterval(() => {}, 1000);',
			'',
		].join('\n')
	);
	const pidFile = join(root, 'pid');
	const child = spawn(
		process.execPath,
		[
			'--preserve-symlinks',
			'--preserve-symlinks-main',
			join(root, 'dist', 'cli.js'),
			'queue-health',
		],
		{
			stdio: 'ignore',
			env: {
				...process.env,
				PIDFILE: pidFile,
				FLEET_NO_BANNER: '1',
				HADOKU_STATE_DIR: join(root, 'state'),
			},
		}
	);
	const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })));
	return { root, child, exited, pidFile };
}

async function until(what, fn, ms = 20_000) {
	const deadline = Date.now() + ms;
	while (!fn()) {
		assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
		await new Promise((r) => setTimeout(r, 25));
	}
}

const alive = (pid) => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		if (e.code === 'ESRCH') return false;
		throw e;
	}
};

test('SIGTERM to the wrapper stops its command, and the wrapper still dies by SIGTERM', async () => {
	const t = wrapperTree();
	let pid = 0;
	try {
		await until(
			'the command to start',
			() => existsSync(t.pidFile) && readFileSync(t.pidFile, 'utf8')
		);
		pid = Number(readFileSync(t.pidFile, 'utf8'));
		t.child.kill('SIGTERM');
		assert.deepEqual(
			await t.exited,
			{ code: null, signal: 'SIGTERM' },
			'a signal death never reads as success'
		);
		await until('the command to exit', () => !alive(pid), 5_000);
	} finally {
		// A red run is exactly an orphaned command: never leave it running.
		if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
		t.child.kill('SIGKILL');
		rmSync(t.root, { recursive: true, force: true });
	}
});

test('a command that handles SIGTERM itself exits with its own code, through the wrapper', async () => {
	const t = wrapperTree({ handler: "process.on('SIGTERM', () => process.exit(143));" });
	let pid = 0;
	try {
		await until(
			'the command to start',
			() => existsSync(t.pidFile) && readFileSync(t.pidFile, 'utf8')
		);
		pid = Number(readFileSync(t.pidFile, 'utf8'));
		t.child.kill('SIGTERM');
		assert.deepEqual(await t.exited, { code: 143, signal: null });
		await until('the command to exit', () => !alive(pid), 5_000);
	} finally {
		// A red run is exactly an orphaned command: never leave it running.
		if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
		t.child.kill('SIGKILL');
		rmSync(t.root, { recursive: true, force: true });
	}
});
