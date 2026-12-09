#!/usr/bin/env node
/**
 * converge-toolchain — check, and optionally REFRESH, what every node can build.
 *
 * WHY THIS EXISTS
 * ---------------
 * The fleet already had a good "is it there" story and no "put it there" story.
 * `check-fleet-toolchain` reports drift against the manifest and installs
 * nothing; `node-profiles.json` declares the package set but only IMAGES a box,
 * at enrollment, once. Everything in between was a human with ssh in a for-loop.
 *
 * That gap is not theoretical. On 2026-09-10 moving brave-quartet and
 * kate-plugin onto the fleet needed rustup, Bevy's -dev libs and the KF6/Qt6
 * headers on seven machines, and every one of those went on by hand. A node
 * enrolled the next day would have had none of it, and nothing would have said
 * so until a job failed on that node and passed on its neighbours — the exact
 * "flaky test" shape that hid the python3-venv drift for as long as anyone had
 * been re-running it.
 *
 * So: one door for both questions. Read-only by default (exit 1 on drift, so a
 * cron can page), `--write` converges.
 *
 * THE VERIFIER MAY NOT READ ITS OWN WRITER'S ARTIFACT
 * ---------------------------------------------------
 * `--write` does not report what it installed. It re-runs the PROBE afterwards
 * and reports what the node can now DO. An installer's exit code is the
 * writer's account of itself; `capability-probe.sh` executes the capability.
 * A convergence that trusted apt's exit status would go green on a package that
 * installed fine and left the binary unreachable — which is precisely the bug
 * that shipped on 2026-09-10 (see REPAIRS.rust below).
 *
 * WHAT IT WILL NOT DO
 * -------------------
 * Nothing here is a substitute for the profile. `node-profiles.json` remains
 * the declaration; this reads it. Adding a package here instead of there would
 * make a freshly imaged node depend on someone remembering to run this.
 *
 * The backstop is converged like any claw: it runs the fleet's jobs when the
 * claws cannot, so it needs the same toolchain. The fleet has no sudo there
 * (`fleetHasSudo`), so a repair that needs root — apt, or a REPAIRS entry with
 * `sudo` in it — is not attempted on it: it is an ADVISORY naming the
 * operator's hand-run, and never fails the run (lib/operator-sudo.mjs).
 */

import { readFileSync, writeFileSync } from 'node:fs';
import {
	loadManifest,
	machineArg,
	repairContext,
	runOnSync,
	separateCiUser,
} from './lib/fleet-exec.mjs';
import { deferralFor, deferralNote, readDrains } from './lib/expected-down.mjs';
import { knownDownNodes, knownDownNote } from './lib/known-down.mjs';
import { runDoctor } from './lib/toolchain-doctor.mjs';
import {
	refreshBackstopDoctorFailed,
	refreshBackstopRecord,
} from './lib/toolchain-refresh-backstop.mjs';
import { probeToolPresence, scanWorkflows } from './lib/tool-inventory-scan.mjs';
import {
	deferralStreakFindings,
	deferralStreakPath,
	nextDeferralStreaks,
	readDeferralStreaks,
	writeDeferralStreaks,
} from './lib/toolchain-deferral-streak.mjs';
import { manifest as manifestFile } from '../dist/lib/fleet-paths.js';
import { hubRepoFull } from '../dist/lib/fleet-config.js';
import { createEmitter } from './lib/emit.mjs';
import {
	REPAIRS,
	applicableRepairs,
	byRole,
	declaredPackages,
	installScript,
	isAdvisory,
	isVersionManaged,
	parseObservation,
	probeRole,
	repairNeedsRoot,
} from './lib/toolchain-floor.mjs';
import { shadowNote } from './lib/tool-shadow.mjs';
import { quietAdvisory } from './lib/toolchain-doctor.mjs';
import { debInstalled } from './lib/deb-installed.mjs';
import { maySudo, rootAdvisory } from './lib/operator-sudo.mjs';
import { runRefreshCycle } from './lib/refresh-cycle.mjs';
import { createLiveDeps } from './lib/refresh-cycle-live.mjs';
import { createReleaseLookup, resolveInstallTarget } from './lib/tool-release.mjs';
import { parseSuperseded, supersededScript } from './lib/superseded-installs.mjs';
import { isSeedFinding, seedNode } from './lib/capability-seeds.mjs';
import { defaultSeedDeps } from './lib/capability-seeds-live.mjs';
import {
	TOKEN_ENV,
	cloudflare,
	convergeTunnels,
	healthStatus,
	readSiteDocs,
} from './lib/service-tunnels.mjs';
import { convergePeerPorts } from './lib/service-peers.mjs';
import { siteRoot } from '../dist/lib/fleet-paths.js';
// THE PROFILE MANIFEST IS OPERATOR CONFIG, SO IT IS RESOLVED THE WAY EVERY
// OTHER MANIFEST IS — see `profilesPath()` below.
import { profileManifestPath } from './lib/node-profiles.mjs';

const JSON_OUT = process.argv.includes('--json');
const WRITE = process.argv.includes('--write');
const ONLY = machineArg(process.argv.slice(2), { valueFlags: ['--out', '--budget-min'] });
/**
 * `--refresh`: the CADENCE (issue #69). Instead of converging the floor, move
 * each node's version-managed tools to the newest release that has cleared the
 * debounce — drain, wait until DRAINED, update, re-probe, undrain, one node at a
 * time. See `scripts/lib/refresh-cycle.mjs`. `--plan` detects and prints the
 * work without draining anything. `--out <file>` also writes the JSON document.
 *
 * The same nightly pass also seeds earned capabilities' caches (`seeds`),
 * removes JDK/Maven installs left in admin's home once the opt root holds
 * the tool (`superseded`, lib/superseded-installs.mjs), and converges each
 * service host's tunnel and peer port (`tunnels`, `peers`).
 */
const REFRESH = process.argv.includes('--refresh');
const PLAN = process.argv.includes('--plan');
/** Minutes after which `--refresh` starts no NEW node. Default 90. */
const BUDGET_MIN = (() => {
	const i = process.argv.indexOf('--budget-min');
	const n = i === -1 ? 90 : Number(process.argv[i + 1]);
	return Number.isFinite(n) && n > 0 ? n : 90;
})();
const OUT = (() => {
	const i = process.argv.indexOf('--out');
	return i === -1 ? null : (process.argv[i + 1] ?? null);
})();

const emitter = createEmitter({ json: JSON_OUT });
const log = emitter.log;

// The `REPAIRS` table's documentation left with the table: it is
// `scripts/lib/toolchain-floor.mjs`'s, verbatim, and the copy that stayed here
// after the extraction sat above `onNode` describing something this file no
// longer holds. A comment that names code that is not there is the shape this
// repo has paid for four times; it is deleted rather than moved.

/**
 * Where `node-profiles.json` is, and why it is NOT beside this file.
 *
 * This read `join(__dirname, '..', 'manifests', 'node-profiles.json')` until
 * 2026-09-24, and that path exists in a SOURCE CHECKOUT and nowhere else:
 * `manifests/` is deliberately absent from package.json `files` (it is operator
 * config, not package content — `manifests/README.md` and CLAUDE.md both say
 * so). So from the CLI as it is actually installed —
 * `node_modules/@wolffm/fleet-manager/` — the arithmetic pointed at a directory
 * the package does not ship, and `fleet provision`'s converge step died with
 * `node-profiles.json not found` on every node. Measured against the published
 * 0.24.14 on 2026-09-24: exit 1, before a single node was contacted. Issue #58.
 *
 * `profileManifestPath()` is `scripts/lib/node-profiles.mjs`'s resolver — the
 * SAME one `fleet usb-prep` and `fleet enroll` already use — and it goes
 * through `FLEET_MANIFEST_DIR`, like the fleet manifest, the coverage file and
 * every other operator artifact. It THROWS when the directory is wrong, which
 * is the point: a floor that resolves to nothing reports a perfectly converged
 * fleet of zero requirements.
 *
 * `FLEET_NODE_PROFILES` still wins. It is the one-file override for pointing a
 * run at a profile set that is not the operator's (a stick's copy, a fixture) —
 * it is NOT the way a deployed CLI is expected to find its profiles, and
 * needing it to run the chain at all was the bug.
 */
function profilesPath() {
	return process.env.FLEET_NODE_PROFILES || profileManifestPath();
}

/**
 * Run a snippet on a node as ROLE. Local host runs directly — hokon refuses ssh
 * to itself. The READ is as ci, the user every job runs as, and the INSTALL is
 * as admin, who has sudo: on a cut-over node admin cannot reach ci's tools and
 * has a daemon ci does not, so an admin read was wrong both ways (claw-5,
 * 2026-10-28: jdk21/maven "broken", docker "fine").
 */
function onNode(node, script, { role, timeoutMs = 600_000 }) {
	return runOnSync(node, script, { as: role, timeoutMs, connectTimeout: 8 });
}

/**
 * One read of a node's observed state. Never reports what was WRITTEN. Each
 * capability is read as the role it belongs to (`byRole`): ci for what a job
 * uses, admin for the pm2 services admin keeps. Either read failing is
 * unreadable.
 */
function observe(node, packages, repairs) {
	const pkgCheck = `
		for p in ${packages.join(' ')}; do
			${debInstalled('"$p"')} || printf 'PKG-MISSING %s\\n' "$p"
		done`;
	const groups = byRole(repairs);
	if (!groups.some(([role]) => role === 'ci')) groups.unshift(['ci', []]);
	let out = '';
	for (const [role, tools] of groups) {
		const detects = tools
			.map(([id, r]) => `printf 'REPAIR %s %s\\n' '${id}' "$(${r.detect} || echo MISSING)"`)
			.join('\n');
		const res = onNode(node, `${role === 'ci' ? pkgCheck : ''}\n${detects}\n`, { role });
		if (!res.ok) {
			// "I could not look" is a FAILURE, and it says which kind. A node that is
			// unreachable, one whose dpkg is broken and one that timed out are three
			// different jobs, and a bare "drift" would make all three the same ticket.
			return {
				readable: false,
				reason: `as ${role}: ${(res.stderr || res.error || 'unreadable').trim().slice(0, 200)}`,
			};
		}
		out += res.out ?? '';
	}
	const { missingPackages, brokenCapabilities, shadowed } = parseObservation(out);
	// A quiet check (`advisory`) is reported beside the node and is never drift.
	const isQuiet = (id) => isAdvisory(REPAIRS[id]);
	const quiet = brokenCapabilities.filter(isQuiet).map((id) => ({
		id,
		shadowed: shadowed[id],
		reason: shadowed[id]
			? shadowNote(shadowed[id], probeRole(REPAIRS[id]), REPAIRS[id].shadowOver)
			: 'its detect did not pass',
	}));
	return {
		readable: true,
		missingPkgs: missingPackages,
		brokenCaps: brokenCapabilities.filter((id) => !isQuiet(id)),
		shadowed: Object.fromEntries(Object.entries(shadowed).filter(([id]) => !isQuiet(id))),
		quiet,
	};
}

/**
 * Install what the read found missing, as admin. A capability goes through
 * `installScript`, as bootcamp and the refresh cycle do: a version-managed tool
 * (jdk21, maven, claude) installs the debounced release `resolveInstallTarget`
 * names, and a repair that installs FOR the ci user (docker) is told who that
 * is. The raw repair text has neither and died on `TARGET_VERSION: unbound`.
 */
// Upstream is asked once per run, however many nodes need the same release.
const releaseLookup = createReleaseLookup();

async function converge(node, missingPkgs, brokenCaps, manifest) {
	const steps = [];
	const failed = [];
	if (missingPkgs.length) {
		steps.push(
			`sudo -n apt-get update -qq && sudo -n apt-get install -y -qq --no-install-recommends ${missingPkgs.join(' ')}`
		);
	}
	const context = repairContext(node, manifest);
	for (const id of brokenCaps) {
		let version;
		if (isVersionManaged(REPAIRS[id])) {
			const resolved = await resolveInstallTarget(REPAIRS[id], { lookup: releaseLookup });
			if (resolved.status !== 'known') {
				failed.push(
					`${id}: could not determine the debounced release to install: ${resolved.reason}`
				);
				continue;
			}
			version = resolved.version;
		}
		steps.push(installScript(id, version, context));
	}
	if (!steps.length) return { ok: !failed.length, reason: failed.join('; ') || null };
	const res = onNode(node, `set -u\nexport DEBIAN_FRONTEND=noninteractive\n${steps.join('\n')}`, {
		role: 'admin',
	});
	const reasons = [...failed];
	if (!res.ok) reasons.push((res.stderr || res.error || 'repair failed').trim().slice(0, 300));
	return { ok: res.ok && !failed.length, reason: reasons.join('; ') || null };
}

/**
 * `--refresh`: the cadence. Exits 1 on ANY finding; `--json` is a contract, so
 * the document is emitted whatever the exit code is.
 */
async function refresh() {
	const manifest = loadManifest();
	const machines = Object.entries(manifest.machines ?? {}).filter(
		([name]) => !name.startsWith('$') && (!ONLY || name === ONLY)
	);
	if (!machines.length) {
		log(`no machines selected${ONLY ? ` (--machine ${ONLY} matched nothing)` : ''}`);
		process.exit(1);
	}
	log(
		PLAN ? 'MODE: --refresh --plan (detect only; nothing is drained or written)' : 'MODE: --refresh'
	);
	log('');
	const deps = createLiveDeps();
	const state = { held: null };
	// A cycle killed mid-node must not leave an outage behind: put back the node
	// WE hold. (A node held on purpose after a failed re-probe clears `held`.)
	for (const sig of ['SIGTERM', 'SIGINT']) {
		process.on(sig, () => {
			if (state.held) {
				const r = deps.undrain(state.held);
				log(`${sig}: ${state.held} ${r.ok ? 'undrained' : `STILL DRAINED (${r.reason})`}`);
			}
			process.exit(1);
		});
	}
	const report = await runRefreshCycle({
		machines,
		deps,
		plan: PLAN,
		log,
		state,
		deadline: Date.now() + BUDGET_MIN * 60_000,
		sudo: (_name, entry) => maySudo(entry),
	});

	// A node the cycle's own detect pass could not read gets no per-node pass
	// below (seeds, superseded installs): it is already accounted for there
	// (expected down, known down, or an `unreadable` finding), and a second
	// ssh would page it a second time.
	// On 12-09 that second ssh was ci:toolchain-refresh's ONLY finding, for a
	// claw runner-health had paged nine hours before (fleet-manager#256).
	const notRead = new Set(
		report.nodes
			.filter((n) => ['expected-down', 'known-down', 'unreadable'].includes(n.status))
			.map((n) => n.node)
	);

	// THE TOOL-CACHE DRIFT `ci:fleet-toolchain` USED TO RE-READ AN HOUR LATER
	// (wave gates2 lane F1a, item 1): hostedtoolcache python/node versions,
	// `ensurepip`, and pnpm's store agreement. The REPAIRS-tool half of what
	// that doctor checked (behind/absent/unknown) is NOT re-added here — the
	// cycle's own PASS 1 above (`planNode`/`judgeTool`) already judges every
	// REPAIRS tool, and re-adding `toolFindings` would double-report the same
	// drift as two findings. Reachability is not re-added either: the cycle's
	// own detect pass above already decided expected-down/known-down/
	// unreadable for every node; a second, independent ssh here would either
	// agree (redundant) or disagree (a flake neither side can resolve), and
	// either way paging on it a second time is not more informative.
	try {
		const doctor = await runDoctor({ manifest, only: ONLY, drains: readDrains() });
		for (const m of doctor.report) {
			if (m.unreachable) continue;
			const bits = [];
			if (m.missingCache?.length) bits.push(`missing tool cache: ${m.missingCache.join(', ')}`);
			if (m.ensurepip === false) bits.push('cannot build a venv (python3-venv)');
			if (m.pnpmStoreAgrees === false) bits.push("pnpm's store path does not exist");
			if (bits.length) {
				report.findings.push({
					node: m.machine,
					kind: 'tool-cache-drift',
					reason: bits.join('; '),
				});
			}
		}
		// BACKSTOP READINESS (hadoku_site#527): advisory, never a finding — see
		// lib/toolchain-refresh-backstop.mjs's own doc for why this is the only
		// reader left once lane S1 retires ci:fleet-toolchain.
		report.backstop = refreshBackstopRecord(doctor.report, manifest);
	} catch (err) {
		report.findings.push({
			node: null,
			kind: 'tool-cache-probe-failed',
			reason: `the tool-cache doctor could not run: ${err instanceof Error ? err.message : String(err)}`,
		});
		report.backstop = refreshBackstopDoctorFailed(err);
	}
	report.ok = report.findings.length === 0;

	// THE WORKFLOW/TOOL MISMATCH `check-tool-inventory` (now `fleet
	// tool-inventory`) USED TO CHECK SEPARATELY (wave gates2 lane F1a, item 1):
	// a workflow invoking a tool its runs-on nodes lack, neither guarded nor
	// installed. `node: null` because the finding is about a WORKFLOW, never
	// one machine's health.
	try {
		const nodeNames = machines.map(([name]) => name);
		const { present } = await probeToolPresence(nodeNames);
		const coverage = JSON.parse(readFileSync(manifestFile('fleet-runner-coverage.json'), 'utf8'));
		const repos = [...new Set([hubRepoFull(), ...(coverage.repos ?? [])])];
		const scan = scanWorkflows({ repos, clawSet: nodeNames, present });
		for (const reason of scan.findings) {
			report.findings.push({ node: null, kind: 'workflow-tool-missing', reason });
		}
		if (!scan.examined) {
			report.findings.push({
				node: null,
				kind: 'workflow-tool-missing',
				reason:
					'no self-hosted workflow was inspected at all — the roster, the checkouts or the ' +
					'`runs-on` match is broken. A gate that looked at nothing cannot report nothing wrong.',
			});
		}
	} catch (err) {
		report.findings.push({
			node: null,
			kind: 'tool-inventory-scan-failed',
			reason: `the workflow/tool scan could not run: ${err instanceof Error ? err.message : String(err)}`,
		});
	}
	report.ok = report.findings.length === 0;

	// A NODE DEFERRED MORE THAN 3 NIGHTS IN A ROW PAGES (wave gates2 lane F1a,
	// item 1): the cadence never reaching a node is a real fact on its own,
	// ahead of whatever eventually makes its toolchain drift far enough for
	// `TOLERANCE_MINUTES` to catch it. Persisted so the streak survives this
	// process exiting between nightly runs; skipped (read-only) under `--plan`,
	// matching the "nothing is drained OR WRITTEN" rule the flag's own doc
	// gives every other write below it.
	const streakPath = deferralStreakPath();
	const previousStreaks = readDeferralStreaks(streakPath);
	const nextStreaks = nextDeferralStreaks(
		previousStreaks,
		report.nodes.map((n) => ({ node: n.node, status: n.status, reason: n.reason }))
	);
	if (!PLAN) writeDeferralStreaks(nextStreaks, streakPath);
	report.findings.push(...deferralStreakFindings(nextStreaks));
	report.ok = report.findings.length === 0;

	// EARNED CAPABILITIES COME WITH THEIR ARTIFACTS (#102, wave 4c lane E), run
	// on the SAME nightly cadence this subcommand already carries
	// (`ci:toolchain-refresh`, 12:00Z) — additive to `report`, never replacing
	// a field the JSON contract already promises. `--plan` detects and prints
	// without draining OR writing anything (see the flag's own doc above this
	// function); seeding a cache is itself a write, so it is skipped under
	// `--plan` for the same reason nothing is drained under it.
	if (!PLAN) {
		const seedDeps = defaultSeedDeps();
		const seedResults = [];
		for (const [name, entry] of machines) {
			if (notRead.has(name)) continue;
			for (const r of await seedNode(name, entry, manifest, seedDeps)) {
				seedResults.push({ node: name, ...r });
			}
		}
		for (const r of seedResults) {
			if (isSeedFinding(r.status)) {
				report.findings.push({ node: r.node, kind: `seed-${r.status}`, reason: r.reason });
			}
		}
		report.seeds = seedResults;
		report.ok = report.findings.length === 0;
	}

	// SUPERSEDED TOOL INSTALLS (lib/superseded-installs.mjs), on the same
	// nightly cadence: a JDK or Maven left in admin's home after the
	// fleet's copy moved under the opt root. `--plan` lists without removing.
	// A node the sweep could not finish on is a finding, never "nothing to remove".
	// It reads other users' homes and /proc and removes as root, so on a node the
	// fleet has no sudo on it is the operator's, and an advisory.
	report.superseded = [];
	for (const [name, entry] of machines) {
		if (notRead.has(name)) continue;
		if (!maySudo(entry)) {
			report.advisories.push(
				rootAdvisory(
					name,
					'sweeping superseded tool installs',
					`fleet converge-toolchain --refresh --machine ${name}`
				)
			);
			continue;
		}
		const res = onNode(
			name,
			supersededScript({ ciUser: separateCiUser(name, manifest), apply: !PLAN }),
			{
				role: 'admin',
				timeoutMs: 120_000,
			}
		);
		const parsed = parseSuperseded(res.out);
		if (!res.ok || !parsed.complete) {
			report.findings.push({
				node: name,
				kind: 'superseded-unread',
				reason: (res.stderr || res.error || 'the sweep did not finish').trim().slice(0, 300),
			});
			continue;
		}
		for (const e of parsed.entries) {
			report.superseded.push({ node: name, ...e });
			if (e.status === 'failed') {
				report.findings.push({
					node: name,
					kind: 'superseded-failed',
					reason: `could not remove ${e.dir}`,
				});
			}
		}
	}
	report.ok = report.findings.length === 0;

	// EACH SERVICE HOST'S OWN TUNNEL (service-hosts plan P1), on the same
	// nightly cadence. Additive to `report`, like `seeds`. `--plan` checks
	// without creating or writing anything. See scripts/lib/service-tunnels.mjs.
	const tunnelRun = await serviceTunnels(manifest);
	report.tunnels = tunnelRun.tunnels;
	report.peers = tunnelRun.peers;
	report.findings.push(...tunnelRun.findings);
	report.ok = report.findings.length === 0;

	log('');
	for (const f of report.findings) log(`FINDING ${f.node ?? '-'} [${f.kind}] ${f.reason}`);
	for (const a of report.advisories) log(`ADVISORY ${a.node} ${a.message}\n  ${a.fix}`);
	for (const r of report.superseded) {
		if (r.status !== 'keep')
			log(`SUPERSEDED ${r.node} ${r.status} ${r.dir}${r.detail ? ` (${r.detail})` : ''}`);
	}
	for (const r of report.seeds ?? []) {
		if (r.status === 'seeded') {
			log(
				`SEED ${r.node} ${r.id}: ${r.proof} (pin ${r.pin}, ${r.freeMb} MiB free on the cache filesystem)`
			);
		} else if (r.status === 'busy') {
			log(`SEED ${r.node} ${r.id}: skipped — a Runner.Worker is live`);
		}
	}
	log(
		report.ok
			? `Refresh ${PLAN ? 'plan' : 'cycle'} clean (${report.deferred} deferred).`
			: `${report.findings.length} finding(s).`
	);
	if (OUT) writeFileSync(OUT, `${JSON.stringify(report, null, 2)}\n`);
	if (JSON_OUT) emitter.emit(report);
	process.exit(report.ok ? 0 : 1);
}

async function serviceTunnels(manifest) {
	let docs;
	try {
		docs = readSiteDocs(siteRoot());
	} catch (err) {
		return {
			tunnels: [],
			findings: [
				{ node: null, kind: 'tunnel-unverified', reason: `the site's placements: ${err.message}` },
			],
			peers: [],
		};
	}
	const hosts = Object.fromEntries(
		Object.entries(docs.hostsDoc.hosts ?? {}).filter(([n]) => !ONLY || n === ONLY)
	);
	const token = process.env[TOKEN_ENV];
	const run = (node, script) => onNode(node, script, { role: 'admin', timeoutMs: 120_000 });
	const tunnelRun = await convergeTunnels({
		manifest,
		hostsDoc: { ...docs.hostsDoc, hosts },
		childApps: docs.childApps,
		deployConfig: docs.deployConfig,
		token,
		write: !PLAN,
		deps: { cf: cloudflare(token), onNode: run, health: healthStatus },
		log,
	});
	// A hot standby's peer port, closed to all but its pair-mate (lib/service-peers.mjs).
	// Needs no Cloudflare token, so it runs whether or not one was passed.
	const peerRun = await convergePeerPorts({
		childApps: docs.childApps,
		hostsDoc: docs.hostsDoc,
		nodes: Object.keys(hosts).filter((n) => n !== docs.hostsDoc.hub),
		write: !PLAN,
		deps: { onNode: run },
	});
	return {
		tunnels: tunnelRun.tunnels,
		peers: peerRun.peers,
		findings: [...tunnelRun.findings, ...peerRun.findings],
	};
}

async function main() {
	const manifest = loadManifest();
	const machines = Object.keys(manifest.machines ?? {}).filter((m) => !m.startsWith('$'));
	const nodes = ONLY ? machines.filter((m) => m === ONLY) : machines;
	if (!nodes.length) {
		log(`no machines selected${ONLY ? ` (--only ${ONLY} matched nothing)` : ''}`);
		process.exit(1);
	}

	const { common, divergent, profileIds } = declaredPackages(profilesPath());
	const drains = readDrains();
	// Already paged as down by runner-health's own offline alert (observed,
	// never a declaration — see lib/known-down.mjs).
	const knownDownNow = knownDownNodes();
	log(
		`Toolchain floor: ${common.length} packages common to ${profileIds.length} profile(s) ` +
			`(${profileIds.join(', ')})${divergent.length ? `; ${divergent.length} chassis-specific, not converged here` : ''}`
	);
	log(
		`Capabilities beyond apt: ${Object.keys(REPAIRS).join(', ')} ` +
			'(scoped ones apply only to nodes that offer their capability)'
	);
	log(WRITE ? 'MODE: --write (converge, then RE-PROBE)' : 'MODE: check only (--write to converge)');
	log('');

	const results = [];
	let drifted = 0;
	let unreadable = 0;

	for (const node of nodes) {
		// Read ONCE outside the loop above: a drain landing mid-sweep would judge
		// two nodes in the same run against different state.
		const defer = deferralFor(node, drains);

		const entry = manifest.machines?.[node];
		const sudo = maySudo(entry);
		const repairs = applicableRepairs(manifest.machines?.[node], node);
		let state = observe(node, common, repairs);
		if (!state.readable) {
			// A node a human deliberately powered off is EXPECTED down, not a
			// finding — but it stays in the report, stays visible, and the
			// deferral expires. Everything else is a failure that names its kind:
			// unreachable, broken dpkg and timed out are three different tickets.
			if (defer.deferred) {
				log(`── ${node}  [expected down]`);
				log(`   ${deferralNote(node, defer)}`);
				results.push({ node, status: 'expected-down', reason: state.reason });
				continue;
			}
			const down = knownDownNow.get(node);
			if (down) {
				log(`── ${node}  [known down]`);
				log(`   ${knownDownNote(down)}`);
				results.push({ node, status: 'known-down', reason: state.reason, knownDown: down });
				continue;
			}
			unreadable++;
			log(`── ${node}  [UNREADABLE]`);
			log(`   ${state.reason}`);
			log('   Not a pass. A node that cannot be read has not been shown to be converged.');
			results.push({ node, status: 'unreadable', reason: state.reason });
			continue;
		}

		let { missingPkgs, brokenCaps, shadowed } = state;
		// What the fleet may repair here: everything on a node with sudo; on the
		// backstop, only what needs no root. Never a SHADOWED tool: its install is
		// fine and a repair only rewrites the link the shadow already beats.
		const fixable = (pkgs, caps) => ({
			pkgs: sudo ? pkgs : [],
			caps: caps.filter(
				(id) => !(id in shadowed) && (sudo || !repairNeedsRoot(id, 'install', entry))
			),
		});
		let repair = null;
		const todo = fixable(missingPkgs, brokenCaps);
		if (WRITE && (todo.pkgs.length || todo.caps.length)) {
			repair = await converge(node, todo.pkgs, todo.caps, manifest);
			// RE-PROBE. The install's exit code is the writer describing itself.
			state = observe(node, common, repairs);
			if (!state.readable) {
				unreadable++;
				log(`── ${node}  [UNREADABLE AFTER REPAIR]`);
				log(`   ${state.reason}`);
				results.push({ node, status: 'unreadable', reason: state.reason });
				continue;
			}
			({ missingPkgs, brokenCaps, shadowed } = state);
		}

		const left = fixable(missingPkgs, brokenCaps);
		const clean = !left.pkgs.length && !left.caps.length && !Object.keys(shadowed).length;
		const advisories = [
			...(missingPkgs.length > left.pkgs.length
				? [
						rootAdvisory(
							node,
							`installing ${missingPkgs.join(' ')}`,
							`fleet converge-toolchain --machine ${node} --write`
						),
					]
				: []),
			...brokenCaps
				.filter((id) => !left.caps.includes(id) && !(id in shadowed))
				.map((id) =>
					rootAdvisory(
						node,
						`repairing "${id}"`,
						`fleet converge-toolchain --machine ${node} --write`
					)
				),
			...state.quiet.map((q) => quietAdvisory(node, q)),
		];
		if (clean) {
			log(`── ${node}  [${advisories.length ? 'advisory' : 'ok'}]${repair ? '  (converged)' : ''}`);
			for (const a of advisories) log(`   ${a.message}\n     ${a.fix}`);
		} else {
			drifted++;
			log(`── ${node}  [${WRITE ? 'STILL DRIFTED' : 'drift'}]`);
			if (missingPkgs.length) log(`   packages missing: ${missingPkgs.join(' ')}`);
			for (const id of brokenCaps) {
				if (id in shadowed)
					log(
						`   capability "${id}": ${shadowNote(shadowed[id], probeRole(REPAIRS[id]), REPAIRS[id].shadowOver)}`
					);
				else log(`   capability "${id}": ${REPAIRS[id].why}`);
			}
			if (repair && !repair.ok) log(`   repair failed: ${repair.reason}`);
			if (!WRITE && (left.pkgs.length || left.caps.length))
				log('   fix: fleet converge-toolchain --write');
		}
		results.push({
			node,
			status: clean ? (advisories.length ? 'advisory' : 'ok') : 'drift',
			missingPackages: missingPkgs,
			brokenCapabilities: brokenCaps,
			converged: Boolean(repair?.ok),
			...(Object.keys(shadowed).length ? { shadowed } : {}),
			...(advisories.length ? { advisories } : {}),
		});
	}

	log('');
	const bad = drifted + unreadable;
	const knownDownNodesSeen = results.filter((r) => r.status === 'known-down');
	log(
		bad === 0
			? `Every node carries the declared toolchain. (${results.filter((r) => r.status === 'expected-down').length} expected down${knownDownNodesSeen.length ? `, ${knownDownNodesSeen.length} known down` : ''})`
			: `${drifted} node(s) drifted, ${unreadable} unreadable.`
	);
	// Only in --json mode: `emit` is the single stdout write and its payload is a
	// machine's document. Emitting it unasked would put a JSON blob under the
	// human report, which is the same unparseable stream one layer down.
	if (JSON_OUT) {
		emitter.emit({
			ok: bad === 0,
			write: WRITE,
			nodes: results,
			// ADDITIVE (wave gates1 lane A): already paged down by runner-health's
			// own per-node offline alert, not a fresh finding here — see
			// lib/known-down.mjs.
			knownDown: knownDownNodesSeen.map((r) => ({ node: r.node, ...r.knownDown })),
		});
	}
	process.exit(bad === 0 ? 0 : 1);
}

if (REFRESH) await refresh();
else await main();
