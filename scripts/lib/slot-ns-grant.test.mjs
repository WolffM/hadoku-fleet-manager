/**
 * The slot-namespace grant (fleet-manager#206): the root-owned helper, its
 * installer, and the provision step that decides whether a slot's `.env` may
 * name the shared cargo home.
 *
 * The helper's real work needs root and cannot run here. What CAN be held
 * here is everything that would make it wrong without anyone running it: the
 * one path spelled in four files, the two sudoers lines, the refusals that
 * need no privilege, and the rule that a slot's `.env` names the shared path
 * ONLY when the helper answered on that node. The privileged half is proved
 * where it runs: `install.sh --confirm` ends by executing the helper as the CI
 * user and reading back what that process sees.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HELPER = join(ROOT, 'deploy', 'slot-ns', 'fleet-slot-ns');
const INSTALL = join(ROOT, 'deploy', 'slot-ns', 'install.sh');
const { SHARED_CARGO_HOME } = await import('../../dist/runners/slot-ns.js');
const { SLOT_NS_HELPER } = await import('../../dist/lib/node-users.js');
const { nodeScriptText } = await import('../../dist/runners/node-script.js');

const cleanups = [];
const take = (d) => (cleanups.push(d), d);
test.after(() => {
	for (const d of cleanups) rmSync(d, { recursive: true, force: true });
});

const helperText = readFileSync(HELPER, 'utf8');
const installText = readFileSync(INSTALL, 'utf8');
const payloadText = readFileSync(join(ROOT, 'scripts', 'runner-payload.sh'), 'utf8');

void test('both shell files parse as POSIX sh', () => {
	for (const f of [HELPER, INSTALL]) execFileSync('sh', ['-n', f]);
});

void test('the shared path and the helper path are spelled the same in all four files', () => {
	// The path is hashed into every cargo fingerprint built through it, so a
	// second spelling is a silent fleet-wide cold build, or a `.env` naming a
	// directory nothing is bound on.
	assert.match(helperText, new RegExp(`^MOUNT_POINT=${SHARED_CARGO_HOME}$`, 'm'));
	assert.match(installText, new RegExp(`^MOUNT_POINT=${SHARED_CARGO_HOME}$`, 'm'));
	assert.match(installText, new RegExp(`^HELPER=${SLOT_NS_HELPER}$`, 'm'));
	assert.match(payloadText, new RegExp(`^\\t\\tsce_mount=${SHARED_CARGO_HOME}$`, 'm'));
	assert.ok(payloadText.includes(`sudo -n ${SLOT_NS_HELPER} `));
});

void test('the installer writes two sudoers lines, and both name only the helper', () => {
	const body = /^want_sudoers\(\) \{\n([\s\S]*?)\n\}/m.exec(installText)?.[1] ?? '';
	const lines = body.split('\n').map((l) => l.trim());
	assert.deepEqual(lines, [
		`printf '%s ALL=(root) NOPASSWD: %s\\n' "$user" "$HELPER"`,
		`printf 'Defaults!%s !pam_session, !pam_setcred, !use_pty\\n' "$HELPER"`,
	]);
	// No wildcard, no ALL command, no second file: the grant is the one path.
	assert.equal(
		(installText.match(/NOPASSWD/g) ?? []).length,
		2,
		'once in the header, once written'
	);
	assert.ok(!/NOPASSWD:\s*ALL/.test(installText));
});

void test('the helper refuses to run without root, and the installer without a user', () => {
	if (process.getuid?.() === 0) return; // root in a container: the refusal under test cannot occur
	const h = spawnSync('sh', [HELPER, 'jit/slot0', '0', '0', '--', 'true'], { encoding: 'utf8' });
	assert.equal(h.status, 64);
	assert.match(h.stderr, /must run as root, through sudo/);

	const noUser = spawnSync('sh', [INSTALL], { encoding: 'utf8' });
	assert.equal(noUser.status, 2);
	const notRoot = spawnSync('sh', [INSTALL, '--confirm', 'someone'], { encoding: 'utf8' });
	assert.equal(notRoot.status, 1);
	assert.match(notRoot.stderr, /must run as root/);
});

void test('the helper checks every input before it unshares anything', () => {
	// Order matters: `exec unshare` is the first privileged act, so every `die`
	// must sit above it.
	const at = helperText.indexOf('\nexec unshare ');
	assert.ok(at > 0);
	const tail = helperText.slice(at);
	assert.ok(!tail.includes('die '), 'no check may come after the namespace is made');
	const head = helperText.slice(0, at);
	for (const check of [
		'jit/slot[0-9] | jit/slot[0-9][0-9] | warm/listener) ;;',
		`[ "$uid" != 0 ] || die`,
		`[ ! -L "$src" ]`,
		`[ "$(stat -c %u "$src")" = "$uid" ]`,
		`[ "$(stat -c %u "$MOUNT_POINT")" = 0 ]`,
	]) {
		assert.ok(head.includes(check), `missing: ${check}`);
	}
	// The command is handed over only after the drop to the caller's ids.
	assert.match(tail, /setpriv --reuid "\$uid" --regid "\$gid" --init-groups -- "\$@"/);
});

// --- the provision step --------------------------------------------------------

/** A fixture $HOME with a runnable payload, and a `sudo` on PATH that answers as told. */
function fixture(sudoBody) {
	const home = take(mkdtempSync(join(tmpdir(), 'slot-ns-')));
	mkdirSync(join(home, '.hadoku'), { recursive: true });
	writeFileSync(join(home, '.hadoku', 'runner.env'), `TMPDIR=${home}/runner-tmp\n`);
	const payload = join(home, '.hadoku', 'jit', 'payload');
	mkdirSync(join(payload, 'bin'), { recursive: true });
	mkdirSync(join(payload, 'externals'), { recursive: true });
	writeFileSync(
		join(payload, 'bin', 'Runner.Listener'),
		'#!/usr/bin/env bash\nif [ "${1:-}" = "--version" ]; then echo "2.336.0"; exit 0; fi\nexit 0\n',
		{ mode: 0o755 }
	);
	writeFileSync(join(payload, 'externals', 'node20'), 'x');
	const bin = join(home, 'stub-bin');
	mkdirSync(bin);
	// pgrep finds nothing, so the script never walks the real host's runners.
	writeFileSync(join(bin, 'pgrep'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
	writeFileSync(join(bin, 'sudo'), `#!/bin/sh\necho "$*" >>"$HOME/sudo.log"\n${sudoBody}\n`, {
		mode: 0o755,
	});
	const run = (env) =>
		execFileSync('bash', ['-c', nodeScriptText('jit-provision.sh'), 'jit-provision.sh'], {
			encoding: 'utf8',
			env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, RESET: '1', ...env },
		});
	const cargoHome = (slot) =>
		readFileSync(join(home, '.hadoku', 'jit', `slot${slot}`, '.env'), 'utf8')
			.split('\n')
			.filter((l) => l.startsWith('CARGO_HOME='));
	const sudoLog = () => {
		try {
			return readFileSync(join(home, 'sudo.log'), 'utf8');
		} catch {
			return '';
		}
	};
	return { home, run, cargoHome, sudoLog };
}

void test('#206: a slot names the shared path only when the helper answered, and goes back when it stops', () => {
	const f = fixture('echo SLOT-NS-PROBE-OK');
	const own = `CARGO_HOME=${f.home}/.hadoku/jit/slot1/cargo`;

	// Not asked: the helper is never run, and the slot keeps its own path.
	const plain = f.run({ SLOT: '1' });
	assert.deepEqual(f.cargoHome(1), [own]);
	assert.ok(!plain.includes('SLOT-NS'));
	assert.equal(f.sudoLog(), '');

	// Asked, and the helper ran: the shared path, once, and the line the controller reads.
	const shared = f.run({ SLOT: '1', SLOT_NS: '1' });
	assert.deepEqual(f.cargoHome(1), [`CARGO_HOME=${SHARED_CARGO_HOME}`]);
	assert.match(shared, new RegExp(`^SLOT-NS-OK ${SHARED_CARGO_HOME}$`, 'm'));
	assert.match(shared, /^SLOT-READY /m);
	// The helper was asked for THIS slot, by the name it accepts.
	assert.match(f.sudoLog(), new RegExp(`^-n ${SLOT_NS_HELPER} jit/slot1 0 0 -- /bin/sh -c `, 'm'));

	// The next mint is not asked (the flag came off): the path goes back.
	f.run({ SLOT: '1' });
	assert.deepEqual(f.cargoHome(1), [own]);
});

void test('#206: asked on a node with no grant, the slot keeps its own path and says why', () => {
	const f = fixture('echo "sudo: a password is required" >&2; exit 1');
	const out = f.run({ SLOT: '0', SLOT_NS: '1' });
	assert.deepEqual(f.cargoHome(0), [`CARGO_HOME=${f.home}/.hadoku/jit/slot0/cargo`]);
	assert.match(out, /^SLOT-NS-UNAVAILABLE sudo: a password is required$/m);
	assert.ok(!/^SLOT-NS-OK/m.test(out));
	// The mint itself still succeeds: a colder cache, not a failed job.
	assert.match(out, /^SLOT-READY /m);
});

void test('#206: a helper that runs but does not show the slot at the shared path is not a yes', () => {
	// Exit 0 with no marker: the bind is missing, or it is some other slot's.
	const f = fixture('exit 0');
	const out = f.run({ SLOT: '0', SLOT_NS: '1' });
	assert.deepEqual(f.cargoHome(0), [`CARGO_HOME=${f.home}/.hadoku/jit/slot0/cargo`]);
	assert.match(out, /^SLOT-NS-UNAVAILABLE the helper did not find this slot at the shared path$/m);
});

void test('#206: the warm slot asks the helper by its own name', () => {
	const home = take(mkdtempSync(join(tmpdir(), 'slot-ns-warm-')));
	const bin = join(home, 'stub-bin');
	mkdirSync(bin);
	writeFileSync(
		join(bin, 'sudo'),
		'#!/bin/sh\necho "$*" >>"$HOME/sudo.log"\necho SLOT-NS-PROBE-OK\n',
		{ mode: 0o755 }
	);
	const slot = join(home, '.hadoku', 'warm', 'listener');
	const out = execFileSync(
		'bash',
		['-c', `${payloadText}\nFAILP=WARM-FAIL\nslot_cargo_env "$1"`, 'warm', slot],
		{ encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, SLOT_NS: '1' } }
	);
	assert.match(out, /^SLOT-NS-OK /m);
	assert.match(readFileSync(join(home, 'sudo.log'), 'utf8'), /^-n \S+ warm\/listener 0 0 -- /m);
	assert.match(
		readFileSync(join(slot, '.env'), 'utf8'),
		new RegExp(`^CARGO_HOME=${SHARED_CARGO_HOME}$`, 'm')
	);
});
