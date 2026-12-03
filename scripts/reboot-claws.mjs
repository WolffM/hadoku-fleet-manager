#!/usr/bin/env node
/**
 * reboot-claws — reboot at most ONE claw that needs it: drain, wait until it
 * is idle, reboot, verify it came back on the new kernel with its runners and
 * services, undrain. lib/reboot-cycle.mjs is the whole policy; this is its
 * live dependencies.
 *
 *   fleet reboot-claws --plan              # what would be rebooted, and why; touches nothing
 *   fleet reboot-claws                     # one pass
 *   fleet reboot-claws --machine claw-3    # one pass, only that claw
 *   fleet reboot-claws --json              # the pass as one document
 *
 * WHO RUNS IT. The controller, on its own timer (src/claw-reboot.ts), which
 * pages on a node that failed verification. A pass that finds nothing to do
 * costs one ssh per claw.
 *
 * STATE ON DISK: `<stateDir>/claw-reboot.json` — the reboot in flight, if any,
 * and when each claw was last rebooted. A pass killed between the reboot and
 * its verification leaves the record, and the next pass finishes the job.
 * Killed while still waiting for the node to go idle, it puts the node back.
 *
 * EXIT 0 when the pass raised no finding. `--json` is parseable either way.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

import { writeFileAtomicSync } from '../dist/lib/atomic-json.js';
import { isLocalNode } from '../dist/lib/node-identity.js';
import { isBackstopNode } from '../dist/lib/node-role.js';
import { ARGV_SPECS } from './lib/argv-specs.mjs';
import { parseStrict } from './lib/argv.mjs';
import { createEmitter } from './lib/emit.mjs';
import { deferralFor, readDrainDoc, readDrains } from './lib/expected-down.mjs';
import { loadManifest, machineArg, runOnSync } from './lib/fleet-exec.mjs';
import { deploySiteRoot, stateDir } from '../dist/lib/fleet-paths.js';
import { HOSTING_NOTICE_MS } from '../dist/runners/drain.js';
import { hostingsOn, readHostingDoc } from '../dist/runners/hosting-record.js';
import {
	REBOOT_PROBE,
	oursOn,
	parseRebootProbe,
	judgeReprove,
	rebootDrainArgs,
	rebootMessage,
	rebootNoticeArgs,
	runRebootCycle,
} from './lib/reboot-cycle.mjs';
import {
	busyCount,
	drainCli,
	jobCount,
	sessionCount,
	waitUntilDrained,
} from './lib/drain-wait.mjs';
import { liveQueuePressure } from './lib/refresh-cycle-live.mjs';
import {
	fencedServices,
	handOffLeases,
	leaseRoleScript,
	liveSwitchover,
	parseLeaseRoles,
} from './lib/reboot-lease-handoff.mjs';

const argv = process.argv.slice(2);

// THIS COMMAND'S DEFAULT IS A REAL REBOOT, so a flag it does not know must never
// fall through to one. fleet-exec allows unknown flags fleet-wide on purpose;
// that is safe for a read and not for this. On 2026-10-25 `fleet reboot-claws
// --help` ran a live pass and rebooted claw-4, taking pygmalion down with it.
// F8 (plan §4.1): `parseStrict` checks this BEFORE anything is read or probed,
// from the one spec `argv-specs.mjs` declares and the door reads too.
const parsed = parseStrict(ARGV_SPECS['reboot-claws.mjs'], argv);

const PLAN = parsed.has('--plan');
const FORCE = parsed.has('--force');
const ONLY = machineArg(argv);
const emitter = createEmitter({ argv: process.argv });
const log = (...a) => emitter.log(...a);

const STATE = () => join(stateDir(), 'claw-reboot.json');
function readState() {
	if (!existsSync(STATE())) return null;
	// Unparseable THROWS: a lost in-flight record is a node left drained or
	// unverified, and starting fresh over it would hide that.
	return JSON.parse(readFileSync(STATE(), 'utf8'));
}
function writeState(s) {
	writeFileAtomicSync(STATE(), `${JSON.stringify(s, null, 2)}\n`);
}

const clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };

const deps = {
	isBackstop: (entry) => isBackstopNode(entry),
	isLocal: (node) => isLocalNode(node),
	probe: (node) => {
		const res = runOnSync(node, REBOOT_PROBE, {
			as: 'admin',
			timeoutMs: 30_000,
			connectTimeout: 6,
		});
		if (!res.ok) return { ok: false, reason: res.error || 'unreachable' };
		const p = parseRebootProbe(res.stdout);
		// The job count is a SEPARATE read, as ci: admin cannot see ci's
		// processes on a hidepid node and counted 0 there with jobs live
		// (fleet-manager#68). null (could not look) never reboots.
		if (!p.ok) return p;
		// Sessions too: a live one is active work. One past the 24 h cap is
		// not counted, and is carried so the reboot line says it went ahead.
		const jobs = jobCount(node);
		const sessions = jobs === null ? null : sessionCount(node);
		return {
			...p,
			busy: sessions === null ? null : jobs + sessions.live,
			sessionsLive: sessions?.live ?? null,
			sessionsPastCap: sessions?.pastCap ?? 0,
		};
	},
	expectedDown: (node) => deferralFor(node, readDrains()).deferred,
	drainDoc: () => readDrainDoc(),
	drain: (node, reason, { force = false } = {}) =>
		drainCli([...rebootDrainArgs(node, reason), ...(force ? ['--force'] : [])]),
	// A tenant on the node: the reboot drain is PLANNED, `noticeMin` out, so
	// `fleet drain` (and node-status) carry it as a notice from now.
	announce: (node, reason, noticeMin) => drainCli(rebootNoticeArgs(node, reason, noticeMin)),
	noticeMs: HOSTING_NOTICE_MS,
	// Every tenant on the node, as one answer: the cycle asks whether anyone is
	// owed notice, in which mode, and names them.
	hostingOn: (node) => {
		const hs = hostingsOn(node, readDrainDoc(), readHostingDoc(stateDir()), Date.now());
		return hs.length ? { mode: hs[0].mode, tenant: hs.map((h) => h.tenant).join(' and ') } : null;
	},
	// --force: the node has ALREADY rebooted and failed, so a hosting node's
	// notice cannot apply to holding it, and a broken box is held regardless.
	hold: (node, reason) => drainCli([node, '--kind', 'maintenance', '--reason', reason, '--force']),
	undrain: (node) => drainCli([node, '--undo']),
	waitDrained: (node) => waitUntilDrained({ node, busy: busyCount, clock }),
	queuePressure: () => liveQueuePressure(),
	// Every fenced lease the node holds moves to its standby first (#204). The
	// services come from the DEPLOYED deploy-config, the file the site's lease
	// follower reads; an unreadable one defers the reboot.
	handOffLeases: (node) => {
		let config;
		try {
			config = JSON.parse(
				readFileSync(join(deploySiteRoot(), 'services', 'mgmt-api', 'deploy-config.json'), 'utf8')
			);
		} catch (err) {
			return { ok: false, reason: `deploy-config.json unreadable (${err.message})` };
		}
		return handOffLeases(node, {
			services: fencedServices(config),
			readRoles: (n, services) => {
				const res = runOnSync(n, leaseRoleScript(services), {
					as: 'admin',
					timeoutMs: 60_000,
					connectTimeout: 10,
				});
				return res.ok
					? parseLeaseRoles(res.stdout, services)
					: { error: res.error || 'ssh failed' };
			},
			switchover: liveSwitchover(),
			log,
		});
	},
	// Detached on the node, so the ssh returns before the box goes down.
	// THE SENDER IS IN THE NODE'S JOURNAL. `--message` is logged with systemd's
	// own shutdown line, so a reboot read off `journalctl -b -1` names who sent
	// it and why. On 10-30/31 seven jobs died to reboots and unit stops that left
	// no such trace, and finding their senders took a fleet-wide journal crawl
	// (fleet-manager#68).
	reboot: (node, why = 'reboot required') => {
		const msg = rebootMessage(why, hostname(), process.pid);
		const res = runOnSync(
			node,
			`nohup sh -c "sleep 2; sudo -n systemctl reboot --message='${msg}'" >/dev/null 2>&1 &\necho SCHEDULED\n`,
			{ as: 'admin', timeoutMs: 20_000, connectTimeout: 6 }
		);
		return res.ok && res.stdout.includes('SCHEDULED')
			? { ok: true }
			: { ok: false, reason: res.error || 'reboot was not scheduled' };
	},
	// The capability check, EXECUTING each declared capability on the node,
	// against this node only. Before undrain; see the cycle's re-prove step.
	//
	// RENAMED wave gates2 lane F1a: `check-capabilities.mjs` is deleted
	// (operator-approved, redundant with bootcamp's probe registry +
	// revocation for mgmt-api's fleet-wide nightly case). `capabilities.mjs`
	// is kept as a real re-prove for exactly THIS caller — `--machine <node>`
	// spawns `fleet bootcamp --check-only --machine <node> --json` and
	// reshapes its document back to the `{results, unreachable, findings}`
	// contract `judgeReprove` (lib/reboot-cycle.mjs) already reads. See that
	// file's own header.
	reprove: (node) => {
		const r = spawnSync(
			process.execPath,
			[
				join(dirname(fileURLToPath(import.meta.url)), 'capabilities.mjs'),
				'--machine',
				node,
				'--json',
			],
			{ encoding: 'utf8', timeout: 10 * 60_000, env: { ...process.env, FLEET_NO_BANNER: '1' } }
		);
		if (r.error)
			return { ok: false, reason: `could not run the capability check: ${r.error.message}` };
		return judgeReprove(node, r.status, r.stdout);
	},
	sleep: clock.sleep,
	now: clock.now,
	readState,
	writeState,
};

// A pass killed while it holds a node it has NOT rebooted puts it back. One
// killed after the reboot leaves the record for the next pass to verify.
for (const sig of ['SIGTERM', 'SIGINT']) {
	process.on(sig, () => {
		const f = readState()?.inFlight;
		if (f?.phase === 'draining' || f?.phase === 'notice') {
			if (oursOn(readDrainDoc(), f.node)) {
				const r = deps.undrain(f.node);
				log(`${sig}: ${f.node} ${r.ok ? 'undrained' : `STILL DRAINED (${r.reason})`}`);
			}
			writeState({ ...readState(), inFlight: null });
		}
		process.exit(1);
	});
}

async function main() {
	const manifest = loadManifest();
	const machines = Object.entries(manifest.machines ?? {}).filter(([n]) => !n.startsWith('$'));
	if (ONLY && !machines.some(([n]) => n === ONLY)) {
		const error = `--machine ${ONLY} is not in the manifest`;
		log(error);
		if (emitter.json) emitter.emit({ ok: false, error, nodes: [], findings: [] });
		process.exitCode = 1;
		return;
	}
	log(
		PLAN ? 'MODE: --plan (probe and pick only; nothing is drained or rebooted)' : 'MODE: one pass'
	);
	const report = await runRebootCycle({
		machines,
		deps,
		plan: PLAN,
		only: ONLY,
		force: FORCE,
		log,
	});
	for (const f of report.findings) log(`FINDING ${f.node ?? '-'} [${f.kind}] ${f.reason}`);
	if (!report.rebooted.length && !report.findings.length) {
		log(PLAN ? 'Plan clean.' : 'Nothing rebooted this pass.');
	}
	if (emitter.json) emitter.emit(report);
	process.exitCode = report.ok ? 0 : 1;
}

main().catch((err) => {
	console.error(`reboot-claws: ${err instanceof Error ? err.stack : String(err)}`);
	if (emitter.json) emitter.emit({ ok: false, error: errorText(err), nodes: [], findings: [] });
	process.exit(1);
});

function errorText(err) {
	return err instanceof Error ? err.message : String(err);
}
