#!/usr/bin/env node
/**
 * lan-pin — will each node keep its LAN address through a gateway reset and a
 * rogue bridge DHCP server, and come back onto the tailnet after one; with
 * --confirm, make it so (the DHCP config, and the tailscale watchdog of
 * lib/tailscale-watchdog.mjs).
 *
 *   fleet lan-pin                       # check every node (nothing is written)
 *   fleet lan-pin --machine claw-6      # one node
 *   fleet lan-pin --confirm             # write the drifted nodes' DHCP config
 *   fleet lan-pin --json                # one document
 *
 * WHY: the 2026-11-30 outage, in lib/lan-pin.mjs's header, with what is
 * observed and what is only read.
 *
 * WHO RUNS IT. The operator, for now (job-registry MANUAL). It rewrites the
 * DHCP config of the one link most claws have, so it earns a timer only after
 * a hand-run rollout has shown what it does on every node. Its observed
 * findings (no client running, a lease from a denied server) are the ones a
 * scheduled run should page on.
 *
 * THE BACKSTOP IS READ AND NEVER WRITTEN, as in apt-security: no sudo there,
 * so its findings are advisories naming the hand-run.
 *
 * EXIT 0 only when every node was read, nothing needs a hand step, and (in
 * check mode) nothing drifted. `--json` is parseable either way.
 */
import process from 'node:process';

import { createEmitter } from './lib/emit.mjs';
import { deferralFor, readDrains } from './lib/expected-down.mjs';
import { loadManifest, machineArg, runOn, selectMachines } from './lib/fleet-exec.mjs';
import { denyList, judgeProbe, lanTarget, parseProbe, probeScript } from './lib/lan-pin-judge.mjs';
import { repairScript } from './lib/lan-pin.mjs';
import { maySudo, rootAdvisory } from './lib/operator-sudo.mjs';

const argv = process.argv.slice(2);
const CONFIRM = argv.includes('--confirm');
const ONLY = machineArg(argv);
const emitter = createEmitter({ argv: process.argv });
const log = (...a) => emitter.log(...a);

const why = (res) =>
	res.error ?? (res.stderr.trim() || res.stdout.trim().split('\n').pop() || 'unreachable');

async function checkNode(name, machine, deny, drains) {
	const target = lanTarget(name, machine);
	if (target.error)
		return { machine: name, ok: false, error: target.error, unrecorded: !!target.unrecorded };
	const res = await runOn(name, probeScript(target.iface), {
		as: 'admin',
		timeoutMs: 30_000,
		connectTimeout: 8,
	});
	const p = res.ok ? parseProbe(res.stdout) : { ok: false, error: why(res) };
	if (!p.ok)
		return {
			machine: name,
			ok: false,
			error: p.error,
			expectedDown: deferralFor(name, drains).deferred,
		};
	const { drift, findings, repair: repairs } = judgeProbe(p, target, deny);
	return { machine: name, ok: true, target, probe: p, drift, findings, repairs };
}

async function repair(r, deny) {
	const res = await runOn(r.machine, repairScript(r.probe, r.target, deny, r.repairs), {
		as: 'admin',
		timeoutMs: 60_000,
		connectTimeout: 8,
	});
	if (!res.ok || !res.stdout.includes('REPAIRED'))
		return { ok: false, error: `repair failed: ${why(res)}` };
	const dhcp = ['RELOADED', 'RELOAD-FAILED', 'NO-CLIENT'].find((t) => res.stdout.includes(t));
	const notes = [];
	if (r.repairs.dhcp) notes.push(dhcp ?? 'DHCP setting takes effect at the next activation');
	if (r.repairs.watchdog) {
		if (!res.stdout.includes('WATCHDOG-INSTALLED'))
			return { ok: false, error: `watchdog install did not finish: ${why(res)}` };
		notes.push('tailscale watchdog installed, timer running');
	}
	return { ok: dhcp !== 'RELOAD-FAILED', note: notes.join('; ') };
}

async function main() {
	const manifest = loadManifest();
	let deny;
	try {
		deny = denyList(manifest);
	} catch (err) {
		log(`lan-pin: ${err.message}`);
		if (emitter.json) emitter.emit({ ok: false, error: err.message, results: [] });
		process.exitCode = 1;
		return;
	}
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
	const drains = readDrains();
	const results = await Promise.all(nodes.map(([n, m]) => checkNode(n, m, deny, drains)));

	for (const r of results) {
		if (maySudo(manifest.machines?.[r.machine]) || r.expectedDown) continue;
		r.advisory = true;
		const what = r.ok
			? [...r.drift, ...r.findings].join('; ')
			: `reading its DHCP client (${r.error})`;
		if (what)
			r.advisories = [
				rootAdvisory(
					r.machine,
					`pinning its LAN address (${what})`,
					`fleet lan-pin --machine ${r.machine} --confirm`
				),
			];
	}

	if (CONFIRM) {
		for (const r of results) {
			if (!r.ok || r.advisory || !r.drift.length) continue;
			r.repair = await repair(r, deny);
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
		const state = r.findings.length
			? 'NEEDS HAND'
			: r.drift.length
				? CONFIRM
					? 'repaired'
					: 'DRIFT'
				: 'ok';
		log(
			`── ${r.machine}  [${state}] ${r.probe.client} on ${r.target.iface}, ${r.probe.addr ?? 'no address'} from ${r.probe.server ?? 'no server'}`
		);
		for (const d of r.drift) log(`   ${CONFIRM ? 'wrote' : 'would write'}: ${d}`);
		if (r.repair) log(`   ${r.repair.ok ? r.repair.note : (r.repair.error ?? r.repair.note)}`);
		for (const f of r.findings) log(`   FINDING ${f}`);
	}

	const counted = results.filter((r) => !r.advisory && !r.expectedDown);
	const unread = counted.filter((r) => !r.ok);
	const hand = counted.filter((r) => r.ok && r.findings.length);
	const drifted = counted.filter((r) => r.ok && r.drift.length);
	const failedRepair = counted.filter((r) => r.repair && !r.repair.ok);
	const ok = !unread.length && !hand.length && !failedRepair.length && (CONFIRM || !drifted.length);
	if (ok && !drifted.length)
		log(
			`✓ every node rejects DHCP from ${deny.join(', ')}, runs a live DHCP client and the tailscale watchdog.`
		);
	if (emitter.json) emitter.emit({ ok, mode: CONFIRM ? 'confirm' : 'check', deny, results });
	process.exitCode = ok ? 0 : 1;
}

main().catch((err) => {
	console.error(`lan-pin: ${err instanceof Error ? err.stack : String(err)}`);
	process.exit(1);
});
