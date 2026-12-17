/**
 * apt-security: the policy, its two renderers, and the dry-run judgement.
 *
 * The probe fixtures are claw-4's real output on 2026-10-25, before and after
 * the conf was rewritten — the incident and its fix, verbatim.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
	AUTO_UPGRADES_CONF,
	aptSecurityPolicy,
	judgeProbe,
	parseProbe,
	probeScript,
	renderUnattendedConf,
} from './apt-security.mjs';
import { loadNodeProfiles } from './node-profiles.mjs';
import { tempDir } from './test-tmpdir.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROFILES = join(HERE, '..', '..', 'manifests', 'node-profiles.json');
const BOOTSTRAP = join(HERE, '..', 'node-bootstrap.sh');

const profiles = () => loadNodeProfiles({ path: PROFILES }).profiles;

test('the package profiles agree on one policy, and it pins the security archive by label', () => {
	const policy = aptSecurityPolicy(profiles());
	assert.deepEqual(policy.originsPattern, [
		'origin=Debian,codename=${distro_codename}-security,label=Debian-Security',
	]);
	assert.equal(policy.automaticReboot, false);
});

test('aptSecurityPolicy refuses the 10-25 shape, a missing block, and profiles that disagree', () => {
	const base = { automaticReboot: false, removeUnusedKernelPackages: true };
	const one = (uu) => new Map([['a', { unattendedUpgrades: uu }]]);
	assert.throws(
		() =>
			aptSecurityPolicy(
				one({ ...base, allowedOrigins: ['${distro_id}:${distro_codename}-security'] })
			),
		/originsPattern must be a non-empty list/
	);
	assert.throws(
		() =>
			aptSecurityPolicy(
				one({ ...base, originsPattern: ['origin=Debian,codename=trixie-security'] })
			),
		/names label=Debian-Security/
	);
	assert.throws(() => aptSecurityPolicy(new Map([['a', {}]])), /declares no unattendedUpgrades/);
	const pat = ['origin=Debian,codename=${distro_codename}-security,label=Debian-Security'];
	assert.throws(
		() =>
			aptSecurityPolicy(
				new Map([
					['a', { unattendedUpgrades: { ...base, originsPattern: pat } }],
					['b', { unattendedUpgrades: { ...base, automaticReboot: true, originsPattern: pat } }],
				])
			),
		/declare different unattendedUpgrades/
	);
});

/**
 * node-bootstrap's step 10, RUN, with `write_file` capturing into a directory.
 * The block between the markers is the bootstrap's whole renderer; if it reads
 * a key this stub does not provide, jq says so and the test fails.
 */
function bootstrapRender(profileJson) {
	const src = readFileSync(BOOTSTRAP, 'utf8');
	const block = /# BEGIN apt-security render\.[\s\S]*?# END apt-security render\./.exec(src)?.[0];
	assert.ok(block, 'node-bootstrap.sh lost its apt-security render markers');
	const dir = tempDir('apt-render-');
	const profile = join(dir, 'profile.json');
	writeFileSync(profile, JSON.stringify(profileJson));
	const script = `set -eu
PROFILE_FILE=${JSON.stringify(profile)}
OUT=${JSON.stringify(dir)}
parr() { jq -r "$1 // empty | .[]" "$PROFILE_FILE"; }
write_file() { local c; c="$(cat)"; printf '%s\\n' "$c" > "$OUT/$(basename "$1")"; }
${block}
`;
	execFileSync('bash', ['-c', script]);
	return {
		auto: readFileSync(join(dir, '20auto-upgrades'), 'utf8'),
		uu: readFileSync(join(dir, '50unattended-upgrades'), 'utf8'),
	};
}

test('node-bootstrap and `fleet apt-security --confirm` write the same bytes from the same profile', () => {
	for (const [id, p] of profiles()) {
		const got = bootstrapRender(p);
		const policy = aptSecurityPolicy(new Map([[id, p]]));
		assert.equal(got.uu, renderUnattendedConf(policy), id);
		assert.equal(got.auto, AUTO_UPGRADES_CONF, id);
		assert.match(got.uu, /^Unattended-Upgrade::Origins-Pattern \{$/m);
		assert.doesNotMatch(got.uu, /Allowed-Origins/);
	}
});

const probe = ({
	exit = 0,
	origins,
	selected,
	candidates = '30',
	pkgs,
	refused,
	timer = 'enabled',
	tail,
} = {}) =>
	[
		'BEGIN apt-security',
		`DRYRUN-EXIT ${exit}`,
		origins !== undefined ? `ORIGINS ${origins}` : null,
		selected !== undefined ? `SELECTED ${selected}` : null,
		...(tail ?? []).map((t) => `DRYRUN-TAIL ${t}`),
		...(refused ?? []).map((r) => `REFUSED ${r}`),
		`CANDIDATES ${candidates}`,
		pkgs !== undefined ? `CANDIDATE-PKGS ${pkgs}` : null,
		'PERIODIC 1 1',
		`TIMER apt-daily.timer ${timer}`,
		'TIMER apt-daily-upgrade.timer enabled',
		'END apt-security',
	]
		.filter((l) => l !== null)
		.join('\n');

test('claw-4 on 10-25, BEFORE: the resolved origin pins nothing and 30 pending are selected by none', () => {
	const p = parseProbe(probe({ origins: 'o=Debian,a=trixie-security' }));
	assert.equal(p.ok, true);
	const drift = judgeProbe(p);
	assert.equal(drift.length, 2, drift.join('\n'));
	assert.match(drift[0], /resolved origins "o=Debian,a=trixie-security".*label=Debian-Security/);
	assert.match(drift[1], /30 security update\(s\) are pending and the dry run selects none/);
});

test('claw-4 on 10-25, AFTER: the pattern resolves and selects — no drift', () => {
	const p = parseProbe(
		probe({
			origins: 'origin=Debian,codename=trixie-security,label=Debian-Security',
			selected: 'ca-certificates curl jq libssl3t64 linux-image-amd64 openssl',
		})
	);
	assert.deepEqual(judgeProbe(p), []);
	assert.equal(p.selected.length, 6);
});

test('a pinned pattern that still selects nothing while updates are pending is drift', () => {
	// The file looks right and the box does not patch: the check is the dry run, not the file.
	const p = parseProbe(
		probe({ origins: 'origin=Debian,codename=trixie-security,label=Debian-Security' })
	);
	assert.deepEqual(
		judgeProbe(p).map((d) => d.slice(0, 20)),
		['30 security update(s']
	);
	// Nothing pending and nothing selected is a patched box.
	assert.deepEqual(
		judgeProbe(
			parseProbe(
				probe({
					candidates: '0',
					origins: 'origin=Debian,codename=trixie-security,label=Debian-Security',
				})
			)
		),
		[]
	);
});

// fleet-manager#258, claw-1 on 2026-12-10: libc6-dev 2.41-12+deb13u6 Breaks
// libdpkg-perl (<< 1.22.22), and 1.22.22 is only in the stable point release,
// so unattended-upgrades refused the whole glibc set. containerd was selected,
// and "selected is non-empty" read the node as converged.
const PINNED = 'origin=Debian,codename=trixie-security,label=Debian-Security';
const GLIBC = 'libc6-dev libc-dev-bin libc6 libc-bin libc-l10n locales';

test('#258: one selected update does not cover six refused ones; the refusal is named', () => {
	const p = parseProbe(
		probe({
			origins: PINNED,
			selected: 'containerd',
			candidates: '7',
			pkgs: `${GLIBC} containerd `,
			refused: ['pkg build-essential is marked to be deleted'],
		})
	);
	assert.deepEqual(p.candidatePkgs, [...GLIBC.split(' '), 'containerd']);
	const drift = judgeProbe(p);
	assert.equal(drift.length, 1, drift.join('\n'));
	assert.match(
		drift[0],
		/^6 of 7 pending security update\(s\) are not selected by the dry run: libc6-dev, libc-dev-bin, libc6, libc-bin, libc-l10n, locales; unattended-upgrades refused them \(pkg build-essential is marked to be deleted\)/
	);
});

test('#258: the same node with containerd installed is still drift, as "selects none"', () => {
	const p = parseProbe(probe({ origins: PINNED, candidates: '6', pkgs: GLIBC }));
	assert.match(
		judgeProbe(p)[0],
		/^6 security update\(s\) are pending and the dry run selects none of them: libc6-dev/
	);
});

test('#258: every candidate selected by name is converged; an answer without names keeps the count rule', () => {
	assert.deepEqual(
		judgeProbe(
			parseProbe(
				probe({
					origins: PINNED,
					selected: 'containerd libc6',
					candidates: '2',
					pkgs: 'libc6 containerd',
				})
			)
		),
		[]
	);
	const legacy = parseProbe(probe({ origins: PINNED, selected: 'containerd', candidates: '7' }));
	assert.equal(legacy.candidatePkgs, null);
	assert.deepEqual(judgeProbe(legacy), []);
});

/**
 * The probe script, RUN, against stub apt tools on PATH. `dryRun` is what the
 * stub `unattended-upgrade --dry-run -d` prints and `sim` what `apt-get -s
 * dist-upgrade` prints; the log records every `apt-get -s install` the probe
 * makes for candidates it believes were refused.
 */
function runProbe(dryRun, sim) {
	const dir = tempDir('apt-probe-');
	const log = join(dir, 'calls.log');
	const stub = (name, body) => {
		writeFileSync(join(dir, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${body}\n`);
		chmodSync(join(dir, name), 0o755);
	};
	writeFileSync(join(dir, 'dryrun.txt'), dryRun);
	writeFileSync(join(dir, 'sim.txt'), sim);
	writeFileSync(log, '');
	stub('sudo', '[ "$1" = -n ] && shift; exec "$@"');
	stub('unattended-upgrade', `cat "${dir}/dryrun.txt"`);
	stub('apt-get', `case "$*" in *dist-upgrade*) cat "${dir}/sim.txt" ;; esac`);
	stub('apt-mark', ':');
	stub('apt-config', `echo "UPL='1'"; echo "UU='1'"`);
	stub('systemctl', 'echo enabled');
	const out = execFileSync('bash', ['-c', probeScript()], {
		encoding: 'utf8',
		env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
	});
	return { p: parseProbe(out), calls: readFileSync(log, 'utf8').trim().split('\n') };
}

const ALLOWED = `Allowed origins are: ${PINNED}`;

// claw-4's dry run and simulation on 2026-12-17 18:45Z, the lines the probe
// reads, verbatim. linux-image-amd64 is upgraded; the 6.12.122 image is a NEW
// package it depends on, so it is named only in an `applying set`.
const CLAW4_DRYRUN = `${ALLOWED}
pkgs that look like they should be upgraded: libtdb1
Packages that will be upgraded: libtdb1 linux-image-amd64 linux-libc-dev
applying set ['linux-image-6.12.122+deb13-amd64', 'linux-image-amd64']
applying set ['libtdb1']
applying set ['linux-libc-dev']
`;
const CLAW4_SIM = `Inst linux-image-6.12.122+deb13-amd64 (6.12.122-1 Debian-Security:13/stable-security [amd64])
Inst libtdb1 [2:1.4.13+samba4.22.11+dfsg-0+deb13u2] (2:1.4.13+samba4.22.11+dfsg-0+deb13u3 Debian-Security:13/stable-security [amd64])
Inst linux-image-amd64 [6.12.121-1] (6.12.122-1 Debian-Security:13/stable-security [amd64])
Inst linux-libc-dev [6.12.121-1] (6.12.122-1 Debian-Security:13/stable-security [all])
`;

test('#258, claw-4 12-17: a new package an upgrade pulls in is selected, not refused', () => {
	const { p, calls } = runProbe(CLAW4_DRYRUN, CLAW4_SIM);
	assert.equal(p.ok, true);
	assert.deepEqual(p.selected, [
		'libtdb1',
		'linux-image-6.12.122+deb13-amd64',
		'linux-image-amd64',
		'linux-libc-dev',
	]);
	assert.equal(p.candidates, 4);
	assert.deepEqual(judgeProbe(p), []);
	// Nothing was missed, so the probe never asks apt what a refusal would need.
	assert.deepEqual(
		calls.filter((c) => c.includes('--only-upgrade')),
		[]
	);
});

test('#258: a refused set is in no applying set, so the union still reads it as refused', () => {
	// claw-1 12-10: containerd applied, the glibc set refused by the sanity check.
	const glibc = GLIBC.split(' ');
	const { p, calls } = runProbe(
		`${ALLOWED}
sanity check failed for: {'libc6=2.41-12+deb13u6', 'dpkg-dev=1.22.21'} : pkg build-essential is marked to be deleted
Packages that will be upgraded: containerd
applying set ['containerd']
`,
		[...glibc, 'containerd']
			.map((n) => `Inst ${n} [1] (2 Debian-Security:13/stable-security [amd64])`)
			.join('\n') + '\n'
	);
	assert.deepEqual(p.selected, ['containerd']);
	const drift = judgeProbe(p);
	assert.equal(drift.length, 1, drift.join('\n'));
	assert.match(
		drift[0],
		/^6 of 7 pending security update\(s\) are not selected by the dry run: libc6-dev/
	);
	assert.match(drift[0], /refused them \(pkg build-essential is marked to be deleted\)/);
	// The refused six, and only those, are what the probe asks apt about.
	const asked = calls.filter((c) => c.includes('--only-upgrade'));
	assert.equal(asked.length, 1, calls.join('\n'));
	assert.match(asked[0], new RegExp(`--only-upgrade ${glibc.join(' ')}$`));
});

test('#258: a dry run that selects nothing prints an empty SELECTED, and pending updates are drift', () => {
	const { p } = runProbe(
		`${ALLOWED}\npkgs that look like they should be upgraded: \n`,
		'Inst libtdb1 [1] (2 Debian-Security:13/stable-security [amd64])\n'
	);
	assert.deepEqual(p.selected, []);
	assert.match(
		judgeProbe(p)[0],
		/^1 security update\(s\) are pending and the dry run selects none/
	);
});

test('a disabled timer or periodic switch is drift, named', () => {
	const p = parseProbe(
		probe({
			timer: 'masked',
			origins: 'origin=Debian,codename=trixie-security,label=Debian-Security',
			selected: 'curl',
		}).replace('PERIODIC 1 1', 'PERIODIC 1 0')
	);
	assert.deepEqual(judgeProbe(p), [
		'apt-config has APT::Periodic::Update-Package-Lists=1 and Unattended-Upgrade=0; both must be 1',
		'apt-daily.timer is masked, not enabled',
	]);
});

test('could not look: a held apt lock, a cut-off answer, an uncountable apt are never drift and never clean', () => {
	const lock = parseProbe(
		probe({
			exit: 1,
			tail: [
				'Cache lock can not be acquired, exiting',
				'upgrade result: False Lock could not be acquired',
			],
		})
	);
	assert.equal(lock.ok, false);
	assert.match(lock.error, /exited 1: Cache lock can not be acquired/);
	assert.equal(parseProbe('BEGIN apt-security\nDRYRUN-EXIT 0\n').ok, false);
	const noCount = parseProbe(probe({ candidates: 'ERR E: dpkg was interrupted' }));
	assert.equal(noCount.ok, false);
	assert.match(
		noCount.error,
		/could not count pending security updates: ERR E: dpkg was interrupted/
	);
});
