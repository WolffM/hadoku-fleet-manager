/**
 * `docker`: the probe block EXECUTED against a stub `docker`, so nothing on
 * the host is asked.
 *
 * WHY A RUN (fleet-manager#267). The block built an image FROM scratch, then
 * `create` + `cp`: none of that STARTS a container. claw-1 and claw-2 earned
 * `docker` that way while their rootless daemon could start no container at
 * all: /proc is `hidepid` there, so `busctl --user status` has no OwnerUID,
 * runc takes itself for root, asks the SYSTEM bus for the container's scope,
 * and polkit refuses ("Interactive authentication required"). brave-quartet's
 * publish job boots a buildx builder container and failed there on 12-11.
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

const PROBE = join(dirname(fileURLToPath(import.meta.url)), 'capability-probe.sh');

function which(u) {
	for (const d of ['/usr/bin', '/bin', '/usr/local/bin']) {
		if (existsSync(join(d, u))) return join(d, u);
	}
	throw new Error(`${u} not found on this host`);
}

const CGROUP_ERR =
	'docker: Error response from daemon: failed to create task for container: failed to create shim task: ' +
	'OCI runtime create failed: runc create failed: unable to start container process: unable to apply cgroup ' +
	'configuration: unable to start unit "docker-1.scope": Interactive authentication required.: unknown';

/**
 * @param {object} o
 * @param {'ok' | 'cgroup' | 'other'} [o.run]  how `docker run` behaves
 */
async function probeDocker({ run = 'ok' } = {}) {
	const root = mkdtempSync(join(tmpdir(), 'fleet-probe-docker-'));
	const bin = join(root, 'bin');
	for (const d of [bin, join(root, 'tmp'), join(root, 'home')]) mkdirSync(d, { recursive: true });
	for (const u of [
		'date',
		'mktemp',
		'rm',
		'cat',
		'hostname',
		'cut',
		'awk',
		'grep',
		'head',
		'tar',
		'printf',
	]) {
		symlinkSync(which(u), join(bin, u));
	}
	// `cp` answers with a tar of the probe file, the shape `docker cp - ` streams.
	const runCase = {
		ok: 'echo "tini version 0.19.0"; exit 0',
		cgroup: `echo '${CGROUP_ERR}' >&2; exit 125`,
		other: 'echo "docker: some other failure" >&2; exit 125',
	}[run];
	writeFileSync(
		join(bin, 'docker'),
		`#!/bin/bash
case "$1" in
  info) [ "$2" = --format ] && echo "[name=seccomp name=rootless]"; exit 0 ;;
  version) echo 26.1.5; exit 0 ;;
  buildx) exit 0 ;;
  create) echo cid1; exit 0 ;;
  cp) d=$(mktemp -d); printf 'DOCKER-PROBE-OK\\n' > "$d/probe"; tar -C "$d" -cf - probe; rm -rf "$d"; exit 0 ;;
  rm|image) exit 0 ;;
  run) ${runCase} ;;
esac
exit 1
`
	);
	chmodSync(join(bin, 'docker'), 0o755);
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
		return stdout.split('\n').find((l) => l.startsWith('CAP docker ')) ?? null;
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test('a daemon that builds, round-trips a layer and STARTS a container: ok', async () => {
	assert.equal(await probeDocker(), 'CAP docker ok 26.1.5-rootless');
});

test('a daemon that builds but cannot start a container is refused, and says why (#267)', async () => {
	// MUTATION: drop the run step and this prints ok, the claw-1/claw-2 false pass.
	assert.equal(await probeDocker({ run: 'cgroup' }), 'CAP docker no run-cgroup');
	assert.equal(await probeDocker({ run: 'other' }), 'CAP docker no run-failed');
});
