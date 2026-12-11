#!/usr/bin/env node
/**
 * apt-security — will each node actually install Debian security updates, and
 * (with --confirm) make it so.
 *
 *   fleet apt-security                       # check every node
 *   fleet apt-security --machine claw-4      # one claw
 *   fleet apt-security --confirm             # repair the nodes that drifted
 *   fleet apt-security --json                # one document
 *
 * WHY. Until 2026-10-25 every claw's unattended-upgrades origin pattern matched
 * nothing (lib/apt-security.mjs has the measurement), and nothing noticed,
 * because nothing ever RAN the policy. The check here does: it executes
 * `unattended-upgrade --dry-run -d` and judges what that resolves and selects.
 *
 * WHO RUNS IT. The provisioning converger (`fleet converge-provisioning`, on
 * the controller's own timer) runs `--check`, then `--confirm --machine N` on
 * each node that drifted, then `--check --machine N` again, and pages only if
 * the re-check still disagrees. The repair writes two apt conf files and
 * enables two timers; it restarts nothing and touches no runner, so unlike the
 * throttle and slice facets it never waits for a node to go idle.
 *
 * ONE REPAIR INSTALLS PACKAGES, AND IT WAITS FOR IDLE. When the dry run
 * refuses a security update because it needs a package only a Debian point
 * release ships (fleet-manager#258: glibc u6 needs dpkg 1.22.22 from 13.8),
 * `--confirm` installs exactly that dependency set from Debian's own pocket and
 * then runs unattended-upgrades, if the profile's
 * `unattendedUpgrades.pointReleaseDependencies` allows it (lib/apt-security.mjs
 * `pointReleasePlan` decides what is in the set). Only on a node with no CI job
 * and no live session (`busyCount`); a busy node is reported BUSY and the
 * converger defers it to its next pass. A plan that would remove a package or
 * take one from any other origin is NEEDS-OPERATOR and installs nothing.
 * `--check` reports the plan per node as WOULD-INSTALL: that is the dry run.
 *
 * THE BACKSTOP IS READ AND NEVER WRITTEN. The fleet has no sudo there, so its
 * dry run may not even answer, and its repair is the operator's: every finding
 * on it is an ADVISORY naming the hand-run (`--operator-sudo`, see
 * lib/operator-sudo.mjs), and none of them fails the run.
 *
 * EXIT 0 only when every node was read and (in --check) none drifted, or (in
 * --confirm) every repair ran. `--json` is parseable either way.
 */
import process from 'node:process';

import {
	aptSecurityPolicy,
	judgeProbe,
	parseProbe,
	pointReleaseInstallScript,
	pointReleasePlan,
	probeScript,
	repairScript,
	summaryOf,
} from './lib/apt-security.mjs';
import { busyCount } from './lib/drain-wait.mjs';
import { createEmitter } from './lib/emit.mjs';
import { deferralFor, readDrains } from './lib/expected-down.mjs';
import { loadManifest, machineArg, runOn, selectMachines } from './lib/fleet-exec.mjs';
import { loadNodeProfiles } from './lib/node-profiles.mjs';
import { maySudo, rootAdvisory } from './lib/operator-sudo.mjs';

const argv = process.argv.slice(2);
const CONFIRM = argv.includes('--confirm');
const ONLY = machineArg(argv);
const emitter = createEmitter({ argv: process.argv });
const log = (...a) => emitter.log(...a);

/** The dry run is ~5s on an idle claw; under a build it is the CPU that is slow, not apt. */
const PROBE_TIMEOUT_MS = 120_000;
/** dpkg plus a glibc set regenerates locales; minutes, not seconds, on a slow disk. */
const INSTALL_TIMEOUT_MS = 12 * 60_000;

const unreachable = (res) => res.error ?? (res.stderr.trim() || 'unreachable');

/** `pkg=version ... (from)` of a plan, for one note. */
const pins = (plan) =>
	`${plan.install.map((d) => `${d.pkg}=${d.version}`).join(' ')} (${[
		...new Set(plan.install.map((d) => d.from)),
	].join('; ')})`;

/**
 * The point-release half of a node's state: what `--confirm` would install,
 * as notes. `null` when no refused security update needs anything.
 */
function pointReleaseNotes(parsed, policy) {
	const plan = pointReleasePlan(parsed);
	if (!plan.install.length && !plan.refusal) return { plan, notes: [] };
	if (plan.refusal) return { plan, notes: [`NEEDS-OPERATOR ${plan.refusal}`] };
	if (!policy.pointReleaseDependencies) {
		return {
			plan,
			notes: [
				`NOT-ALLOWED ${pins(plan)}: the profile's unattendedUpgrades.pointReleaseDependencies is false`,
			],
		};
	}
	return { plan, notes: [`WOULD-INSTALL ${pins(plan)}`] };
}

async function checkNode(node, drains, policy) {
	const res = await runOn(node, probeScript(), {
		as: 'admin',
		timeoutMs: PROBE_TIMEOUT_MS,
		connectTimeout: 8,
	});
	const parsed = res.ok ? parseProbe(res.stdout) : { ok: false, error: unreachable(res) };
	if (!parsed.ok) {
		const defer = deferralFor(node, drains);
		return { machine: node, ok: false, error: parsed.error, expectedDown: defer.deferred };
	}
	const drift = judgeProbe(parsed);
	const point = pointReleaseNotes(parsed, policy);
	return {
		machine: node,
		ok: true,
		summary: summaryOf(parsed, drift, { pointdeps: point.plan.install.length }),
		notes: [...drift.map((d) => `DRIFT ${d}`), ...point.notes],
		drift,
		pointRelease: point.plan,
		probe: parsed,
	};
}

/**
 * Install the point-release dependency set on one node, if it is idle. Nodes
 * are taken one at a time by the caller's loop. Writes the outcome into `r`:
 * `installed=N` and an INSTALLED note, a BUSY note, or an error.
 */
async function installPointDeps(r) {
	const busy = busyCount(r.machine);
	if (busy !== 0) {
		r.summary = `${r.summary} busy=1`;
		r.notes.push(
			`BUSY ${r.machine} ${busy === null ? 'could not be read for live jobs and sessions' : `has ${busy} live job(s)/session(s)`}; the point-release install waits for an idle pass`
		);
		return;
	}
	const res = await runOn(r.machine, pointReleaseInstallScript(r.pointRelease), {
		as: 'admin',
		timeoutMs: INSTALL_TIMEOUT_MS,
		connectTimeout: 8,
	});
	const out = res.stdout ?? '';
	const line = (tag) =>
		out
			.split('\n')
			.find((l) => l.startsWith(`${tag} `) || l === tag)
			?.slice(tag.length + 1);
	if (!res.ok || !/^POINTDEPS-/m.test(out)) {
		r.ok = false;
		r.error = `point-release install failed: ${unreachable(res)}`;
		return;
	}
	const changedOrFailed = line('POINTDEPS-CHANGED') ?? line('POINTDEPS-FAILED');
	if (changedOrFailed !== undefined) {
		r.notes.push(`NEEDS-OPERATOR point-release install did not run: ${changedOrFailed}`);
		return;
	}
	r.summary = `${r.summary} installed=${r.pointRelease.install.length}`;
	r.notes = r.notes.filter((n) => !n.startsWith('WOULD-INSTALL '));
	r.notes.push(`INSTALLED ${line('POINTDEPS-INSTALLED')}`);
	const uu = line('SECURITY-UPGRADE-FAILED');
	r.notes.push(
		uu === undefined
			? 'SECURITY-UPGRADE ran unattended-upgrade, which installs the updates that needed them'
			: `SECURITY-UPGRADE-FAILED ${uu}`
	);
}

async function main() {
	const manifest = loadManifest();
	const nodes = selectMachines(manifest, { only: ONLY });
	if (!nodes.length) {
		const error = ONLY
			? `--machine ${ONLY} selected no node`
			: 'the manifest selects no node; zero nodes checked is not a pass';
		log(error);
		if (emitter.json) emitter.emit({ ok: false, error, results: [] });
		process.exitCode = 1;
		return;
	}
	// The policy is read before anything is written, and a profile set with no
	// single answer refuses the whole run rather than one node at a time.
	// --check reads it too: what the repair would install depends on it.
	const policy = aptSecurityPolicy(loadNodeProfiles().profiles);
	const drains = readDrains();
	const results = await Promise.all(nodes.map(([node]) => checkNode(node, drains, policy)));
	// Root work on a node the fleet has no sudo on: read, judged, never written.
	for (const r of results) {
		if (maySudo(manifest.machines?.[r.machine]) || r.expectedDown) continue;
		r.advisory = true;
		if (!r.ok || r.drift.length) {
			r.advisories = [
				rootAdvisory(
					r.machine,
					r.ok
						? `the security-update policy (${r.drift.join('; ')})`
						: `reading the security-update policy (${r.error})`,
					`fleet apt-security --machine ${r.machine} --confirm`
				),
			];
		}
	}

	if (CONFIRM) {
		for (const r of results) {
			if (!r.ok || !r.drift.length || r.advisory) continue;
			const res = await runOn(r.machine, repairScript(policy), {
				as: 'admin',
				timeoutMs: 60_000,
				connectTimeout: 8,
			});
			if (res.ok && res.stdout.includes('REPAIRED')) {
				r.summary = `${r.summary} changed=1`;
				r.notes.push(
					'REPAIRED wrote 20auto-upgrades and 50unattended-upgrades, enabled the apt timers'
				);
			} else {
				r.ok = false;
				r.error = `repair failed: ${unreachable(res)}`;
				continue;
			}
			if (r.notes.some((n) => n.startsWith('WOULD-INSTALL '))) await installPointDeps(r);
		}
	}

	for (const r of results) {
		if (r.advisories) {
			for (const a of r.advisories) log(`── ${r.machine}  [advisory] ${a.message}\n   ${a.fix}`);
			continue;
		}
		if (!r.ok) {
			log(`── ${r.machine}  [${r.expectedDown ? 'expected down' : 'UNREADABLE'}] ${r.error}`);
			continue;
		}
		log(
			`── ${r.machine}  [${r.drift.length ? (CONFIRM ? 'repaired' : 'DRIFT') : 'ok'}] ${r.summary}`
		);
		for (const n of r.notes) log(`   ${n}`);
	}

	const unread = results.filter((r) => !r.ok && !r.expectedDown && !r.advisory);
	const drifted = results.filter((r) => r.ok && r.drift.length && !r.advisory);
	const ok = unread.length === 0 && (CONFIRM || drifted.length === 0);
	if (!drifted.length && !unread.length) log('✓ every node will install Debian security updates.');
	if (emitter.json) emitter.emit({ ok, mode: CONFIRM ? 'confirm' : 'check', results });
	process.exitCode = ok ? 0 : 1;
}

main().catch((err) => {
	console.error(`apt-security: ${err instanceof Error ? err.stack : String(err)}`);
	process.exit(1);
});
