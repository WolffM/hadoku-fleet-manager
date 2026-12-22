/**
 * The tailscale watchdog, run for real: the node-side script against stub
 * `tailscale`, `ip`, `ping` and `systemctl` binaries, and the install script
 * against a scratch root. The 12-21 shape is claw-9's: BackendState NoState
 * with a lease and a gateway that answers.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { tempDir } from './test-tmpdir.mjs';
import {
	WATCHDOG_BIN,
	WATCHDOG_SERVICE,
	WATCHDOG_TIMER,
	judgeWatchdog,
	watchdogHash,
	watchdogInstallScript,
	watchdogProbeLines,
	watchdogScript,
	watchdogService,
	watchdogTimer,
} from './tailscale-watchdog.mjs';

/** A scratch node: stub binaries whose answers the test sets, and a log of systemctl calls. */
function node({ state = 'NoState', route = true, pingOk = true, tailscale = true } = {}) {
	const dir = tempDir('ts-watchdog-');
	const bin = join(dir, 'bin');
	mkdirSync(bin);
	const stub = (name, body) =>
		writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	if (tailscale)
		stub(
			'tailscale',
			`[ "$1 $2" = "status --json" ] && printf '{\\n  "Version": "1.104.7",\\n  "BackendState": "${state}",\\n  "TUN": true\\n}\\n'`
		);
	stub('ip', route ? 'echo "default via 192.0.2.254 dev enp8s0 proto dhcp"' : 'true');
	stub('ping', pingOk ? 'exit 0' : 'exit 1');
	stub('systemctl', `echo "$*" >> ${dir}/systemctl.log`);
	writeFileSync(join(dir, 'wd'), watchdogScript(), { mode: 0o755 });
	const mark = join(dir, 'since');
	const run = (grace = 0) =>
		execFileSync('sh', [join(dir, 'wd')], {
			// Only the stubs and the coreutils the script needs: a real tailscale on the test box must not answer.
			env: { PATH: `${bin}:/usr/bin:/bin`, GRACE: String(grace), MARK: mark },
		}).toString();
	const restarts = () =>
		existsSync(join(dir, 'systemctl.log')) ? readFileSync(join(dir, 'systemctl.log'), 'utf8') : '';
	return { run, restarts, mark };
}

test('the 12-21 shape: NoState with a live gateway is marked on the first tick and restarted once the grace passes', () => {
	const n = node();
	assert.equal(n.run(), '');
	assert.ok(existsSync(n.mark), 'the first stalled tick only starts the clock');
	assert.equal(n.restarts(), '');
	const out = n.run(0);
	assert.match(
		out,
		/'NoState' for \d+s while gateway 192\.0\.2\.254 answers: restarting tailscaled/
	);
	assert.equal(n.restarts(), 'restart tailscaled\n');
	assert.ok(!existsSync(n.mark), 'the clock resets after a restart');
});

test('a stall younger than the grace is left alone', () => {
	const n = node();
	n.run();
	assert.equal(n.run(180), '');
	assert.equal(n.restarts(), '');
});

test('Running, Stopped and NeedsLogin are never restarted, and clear a pending clock', () => {
	for (const state of ['Running', 'Stopped', 'NeedsLogin', 'NeedsMachineAuth']) {
		const n = node({ state });
		writeFileSync(n.mark, '0');
		assert.equal(n.run(0), '', state);
		assert.equal(n.restarts(), '', state);
		assert.ok(!existsSync(n.mark), `${state} clears the clock`);
	}
});

test('no network to log in over is not a stall: no default route, or a gateway that does not answer', () => {
	for (const opts of [{ route: false }, { pingOk: false }]) {
		const n = node(opts);
		writeFileSync(n.mark, '0');
		assert.equal(n.run(0), '');
		assert.equal(n.restarts(), '');
		assert.ok(!existsSync(n.mark));
	}
});

test('tailscaled not answering at all counts as a stall; no tailscale installed is not', () => {
	const silent = node({ state: '' });
	silent.run();
	assert.match(silent.run(0), /'no answer'/);
	assert.equal(silent.restarts(), 'restart tailscaled\n');
	const none = node({ tailscale: false });
	assert.equal(none.run(0), '');
	assert.equal(none.restarts(), '');
});

test('the install writes the three files the probe hashes, and enables and restarts the timer', () => {
	const dir = tempDir('ts-watchdog-install-');
	const bin = join(dir, 'bin');
	mkdirSync(bin);
	writeFileSync(join(bin, 'sudo'), '#!/bin/sh\n[ "$1" = -n ] && shift\nexec "$@"\n', {
		mode: 0o755,
	});
	writeFileSync(
		join(bin, 'install'),
		`#!/bin/sh\nfor a; do last=$a; done\nsrc=$(eval echo \\$$(($#-1)))\nmkdir -p "$(dirname "$last")"\ncp "$src" "$last"\n`,
		{ mode: 0o755 }
	);
	writeFileSync(join(bin, 'systemctl'), `#!/bin/sh\necho "$*" >> ${dir}/systemctl.log\n`, {
		mode: 0o755,
	});
	const root = join(dir, 'root');
	const rooted = (s) =>
		[WATCHDOG_BIN, WATCHDOG_SERVICE, WATCHDOG_TIMER].reduce((t, f) => t.replaceAll(f, root + f), s);
	const out = execFileSync('bash', ['-c', `set -eu\n${rooted(watchdogInstallScript())}`], {
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
	}).toString();
	assert.match(out, /WATCHDOG-INSTALLED/);
	assert.equal(readFileSync(root + WATCHDOG_BIN, 'utf8'), watchdogScript());
	assert.equal(readFileSync(root + WATCHDOG_SERVICE, 'utf8'), watchdogService());
	assert.equal(readFileSync(root + WATCHDOG_TIMER, 'utf8'), watchdogTimer());
	assert.equal(
		readFileSync(join(dir, 'systemctl.log'), 'utf8'),
		'daemon-reload\nenable fleet-tailscale-watchdog.timer\nrestart fleet-tailscale-watchdog.timer\n'
	);
	// The probe, run against what was installed, reads the hash judgeWatchdog expects.
	writeFileSync(join(bin, 'systemctl'), '#!/bin/sh\necho active\n', { mode: 0o755 });
	const probed = execFileSync('sh', ['-c', rooted(watchdogProbeLines())], {
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
	}).toString();
	const hash = /^TSWD (\S+)$/m.exec(probed)?.[1];
	assert.equal(hash, watchdogHash());
	assert.deepEqual(judgeWatchdog({ hash, timer: 'active' }), []);
});
