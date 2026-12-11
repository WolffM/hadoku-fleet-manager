/**
 * apt-security's point-release dependencies (fleet-manager#258, the operator
 * on hadoku_site#833): a refused security update's non-security dependency
 * set, what the repair may install of it, and the install script itself.
 *
 * CLAW1 is claw-1's real probe answer on 2026-12-10, verbatim: glibc u6
 * refused because libc6-dev u6 Breaks libdpkg-perl << 1.22.22, which only
 * 13.8 `stable` ships.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
	aptSecurityPolicy,
	judgeProbe,
	parseProbe,
	pointReleaseInstallScript,
	pointReleasePlan,
} from './apt-security.mjs';
import { loadNodeProfiles } from './node-profiles.mjs';
import { tempDir } from './test-tmpdir.mjs';

const CLAW1 = `BEGIN apt-security
DRYRUN-EXIT 0
ORIGINS origin=Debian,codename=trixie-security,label=Debian-Security
SELECTED containerd libtdb1
REFUSED pkg build-essential is marked to be deleted
CANDIDATES 8
CANDIDATE-PKGS libc6-dev libc-dev-bin libc6 libc-bin containerd libc-l10n locales libtdb1 
NEEDS Inst dpkg [1.22.21] (1.22.22 Debian:13.8/stable [amd64])
NEEDS Inst dpkg-dev [1.22.21] (1.22.22 Debian:13.8/stable [all]) []
NEEDS Inst libdpkg-perl [1.22.21] (1.22.22 Debian:13.8/stable [all])
NEEDS Inst libc6-dev [2.41-12+deb13u1] (2.41-12+deb13u6 Debian-Security:13/stable-security [amd64]) []
NEEDS Inst libc-dev-bin [2.41-12+deb13u1] (2.41-12+deb13u6 Debian-Security:13/stable-security [amd64]) []
NEEDS Inst libc6 [2.41-12+deb13u1] (2.41-12+deb13u6 Debian-Security:13/stable-security [amd64])
NEEDS Inst libc-bin [2.41-12+deb13u1] (2.41-12+deb13u6 Debian-Security:13/stable-security [amd64])
NEEDS Inst libc-l10n [2.41-12+deb13u1] (2.41-12+deb13u6 Debian-Security:13/stable-security [all])
NEEDS Inst locales [2.41-12+deb13u1] (2.41-12+deb13u6 Debian-Security:13/stable-security [all])
AUTO dpkg-dev libdpkg-perl 
PERIODIC 1 1
TIMER apt-daily.timer enabled
TIMER apt-daily-upgrade.timer enabled
END apt-security
`;

const LIBC6 =
	'Inst libc6 [2.41-12+deb13u1] (2.41-12+deb13u6 Debian-Security:13/stable-security [amd64])';
const withNeeds = (...needs) =>
	CLAW1.replace(/NEEDS [^\n]*\n/g, '').replace(
		'PERIODIC',
		`${needs.map((n) => `NEEDS ${n}`).join('\n')}\nPERIODIC`
	);

test('claw-1 12-10: exactly dpkg, dpkg-dev and libdpkg-perl from 13.8 stable, auto state kept', () => {
	const plan = pointReleasePlan(parseProbe(CLAW1));
	assert.equal(plan.refusal, null);
	assert.deepEqual(plan.install, [
		{ pkg: 'dpkg', version: '1.22.22', from: 'Debian:13.8/stable', fresh: false, auto: false },
		{ pkg: 'dpkg-dev', version: '1.22.22', from: 'Debian:13.8/stable', fresh: false, auto: true },
		{
			pkg: 'libdpkg-perl',
			version: '1.22.22',
			from: 'Debian:13.8/stable',
			fresh: false,
			auto: true,
		},
	]);
	const drift = judgeProbe(parseProbe(CLAW1));
	assert.equal(drift.length, 1);
	assert.match(
		drift[0],
		/^6 of 8 .*refused them \(pkg build-essential is marked to be deleted\); they need dpkg 1\.22\.22, dpkg-dev 1\.22\.22, libdpkg-perl 1\.22\.22 \(Debian:13\.8\/stable\) first$/
	);
});

test('nothing refused, nothing needed: a clean claw plans nothing', () => {
	const clean = CLAW1.replace(/NEEDS [^\n]*\n/g, '').replace(/AUTO [^\n]*\n/, '');
	assert.deepEqual(pointReleasePlan(parseProbe(clean)), { install: [], refusal: null });
});

test('a removal, another origin, or the wrong pocket is NEEDS-OPERATOR, never a pick', () => {
	const remv = pointReleasePlan(parseProbe(withNeeds(LIBC6, 'Remv build-essential [12.12]')));
	assert.match(remv.refusal, /would REMOVE build-essential/);
	const foreign = pointReleasePlan(
		parseProbe(
			withNeeds(
				LIBC6,
				'Inst nodejs [24.1.0-1nodesource1] (24.2.0-1nodesource1 . nodistro:nodistro/nodistro [amd64])'
			)
		)
	);
	assert.match(
		foreign.refusal,
		/nodejs \(from \. nodistro:nodistro\/nodistro\) would come from outside Debian's own stable pocket/
	);
	// Debian's own label, but testing: not the pocket the security update came from.
	const testing = pointReleasePlan(
		parseProbe(withNeeds(LIBC6, 'Inst dpkg [1.22.21] (1.23.1 Debian:14/testing [amd64])'))
	);
	assert.match(testing.refusal, /dpkg \(from Debian:14\/testing\)/);
	const err = parseProbe(
		CLAW1.replace(/NEEDS [^\n]*\n/g, '').replace(
			'PERIODIC',
			'NEEDS-ERR E: Unable to correct problems\nPERIODIC'
		)
	);
	assert.match(pointReleasePlan(err).refusal, /could not resolve.*Unable to correct problems/);
});

test('a dependency apt would install fresh is planned as auto', () => {
	const plan = pointReleasePlan(
		parseProbe(withNeeds(LIBC6, 'Inst libnew1 (2.0 Debian:13.8/stable [amd64])'))
	);
	assert.equal(plan.refusal, null);
	assert.deepEqual(plan.install, [
		{ pkg: 'libnew1', version: '2.0', from: 'Debian:13.8/stable', fresh: true, auto: true },
	]);
});

test('the profiles declare pointReleaseDependencies; absent means no, a non-boolean is refused', () => {
	const PROFILES = join(import.meta.dirname, '..', '..', 'manifests', 'node-profiles.json');
	assert.equal(
		aptSecurityPolicy(loadNodeProfiles({ path: PROFILES }).profiles).pointReleaseDependencies,
		true
	);
	const base = {
		automaticReboot: false,
		removeUnusedKernelPackages: true,
		originsPattern: ['origin=Debian,codename=${distro_codename}-security,label=Debian-Security'],
	};
	const one = (uu) => new Map([['a', { unattendedUpgrades: uu }]]);
	assert.equal(aptSecurityPolicy(one(base)).pointReleaseDependencies, false);
	assert.throws(
		() => aptSecurityPolicy(one({ ...base, pointReleaseDependencies: 'yes' })),
		/pointReleaseDependencies must be a boolean/
	);
});

/**
 * The install script, RUN, against stub apt-get / sudo / apt-mark /
 * unattended-upgrade on PATH that log every call. `simInst` is what the stub
 * apt-get -s prints.
 */
function runInstall(plan, simInst) {
	const dir = tempDir('apt-point-');
	const log = join(dir, 'calls.log');
	const stub = (name, body) => {
		writeFileSync(join(dir, name), `#!/bin/sh\necho "${name} $*" >> "${log}"\n${body}\n`);
		chmodSync(join(dir, name), 0o755);
	};
	stub(
		'apt-get',
		`case "$*" in *" -s "*|"-s "*) printf '%s\\n' ${simInst.map((l) => `'${l}'`).join(' ')} ;; esac`
	);
	stub('apt-mark', ':');
	stub('unattended-upgrade', ':');
	stub(
		'sudo',
		'[ "$1" = -n ] && shift; [ "$1" = env ] && { shift; while case "$1" in *=*) true;; *) false;; esac; do shift; done; }; exec "$@"'
	);
	writeFileSync(log, '');
	const out = execFileSync('bash', ['-c', pointReleaseInstallScript(plan)], {
		encoding: 'utf8',
		env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
	});
	return { out, calls: readFileSync(log, 'utf8').trim().split('\n') };
}

test('install: exactly the planned set, pinned; auto restored; then unattended-upgrade', () => {
	const plan = pointReleasePlan(parseProbe(CLAW1));
	const { out, calls } = runInstall(plan, [
		'Inst dpkg [1.22.21] (1.22.22 Debian:13.8/stable [amd64])',
		'Inst libdpkg-perl [1.22.21] (1.22.22 Debian:13.8/stable [all])',
		'Inst dpkg-dev [1.22.21] (1.22.22 Debian:13.8/stable [all]) []',
	]);
	assert.match(
		out,
		/^POINTDEPS-INSTALLED dpkg=1\.22\.22 dpkg-dev=1\.22\.22 libdpkg-perl=1\.22\.22$/m
	);
	assert.match(out, /^SECURITY-UPGRADE-RAN$/m);
	const real = calls.filter((c) => c.startsWith('apt-get') && !c.includes(' -s '));
	assert.equal(real.length, 1, calls.join('\n'));
	assert.match(
		real[0],
		/ install -y .*--no-install-recommends .*dpkg=1\.22\.22 dpkg-dev=1\.22\.22 libdpkg-perl=1\.22\.22$/
	);
	assert.ok(calls.includes('apt-mark auto dpkg-dev libdpkg-perl'), calls.join('\n'));
	assert.equal(calls.at(-1).trim(), 'unattended-upgrade');
});

test('install: apt would now take more, or remove one, so it installs NOTHING', () => {
	const plan = pointReleasePlan(parseProbe(CLAW1));
	for (const extra of [
		'Inst openssh-server [1:10.0p1-7] (1:10.0p1-7+deb13u1 Debian:13.8/stable [amd64])',
		'Remv build-essential [12.12]',
	]) {
		const { out, calls } = runInstall(plan, [
			'Inst dpkg [1.22.21] (1.22.22 Debian:13.8/stable [amd64])',
			'Inst dpkg-dev [1.22.21] (1.22.22 Debian:13.8/stable [all]) []',
			'Inst libdpkg-perl [1.22.21] (1.22.22 Debian:13.8/stable [all])',
			extra,
		]);
		assert.match(out, /^POINTDEPS-CHANGED /m);
		assert.ok(!/POINTDEPS-INSTALLED|SECURITY-UPGRADE/.test(out), out);
		assert.deepEqual(
			calls.filter((c) => !c.includes(' -s ')),
			[],
			`only the simulation ran:\n${calls.join('\n')}`
		);
	}
});
