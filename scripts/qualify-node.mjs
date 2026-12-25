#!/usr/bin/env node
/**
 * fleet qualify — run tests from THE CATALOGUE (lib/qualify-playlist.mjs) on
 * ONE node: all of it when a machine is first benchmarked, or any part again
 * later (wave bootcamp2, 2026-11-11; one catalogue, operator 2026-12-25).
 *
 *   fleet qualify --list                       every test: its group, what it holds, its budget
 *   fleet qualify --machine claw-5 --full      the first-benchmark batch: every group but disk
 *   fleet qualify --machine claw-5 --only canary,benchmark
 *                                              any tests or groups, comma-separated
 *   fleet qualify --machine claw-5 --dry-run   what would run; drains nothing
 *   fleet qualify --machine claw-5 --json      the `stress` group, results recorded
 *   fleet qualify --next --json                the scheduled form: the most overdue node, or none
 *   fleet qualify --seed-baselines [--write]   learn each node's last ledger window into
 *                                              node-baselines.json (dry run without --write)
 *   fleet qualify --machine claw-9 --only disk the storage disk checks (SMR, SMART, link) on
 *                                              every candidate disk; read-only, drains nothing
 *   fleet qualify --machine claw-9 --burn-in <serial> [--confirm] [--minutes N]
 *                                              burn ONE disk in, by serial: its plan without
 *                                              --confirm; with it, up to N (170) min under the
 *                                              drain, resuming where the last run stopped
 *                                              (lib/qualify-disk-burnin.mjs)
 *   fleet qualify --machine claw-10 --wipe <serial> [--confirm]
 *                                              what an old disk carries; with --confirm, record
 *                                              it and clear it so its burn-in can write (#156)
 *   fleet qualify --machine claw-8 --disk-bench  the zone's disks benched on their mount and judged
 *                                              against the pool's other zones (drains; #156)
 *   fleet qualify --machine claw-8 --node-impact the node soaked under Garage's resync + scrub load
 *                                              on its zone: CI's p75 unit, PSI, heat, root fsync
 *   (every disk form's step is read against the kernel log: a link error REJECTS the
 *   disk, persisted in disk-rejections.json; lib/qualify-disk-forms.mjs)
 *
 * A claw that hosts an app runs the tests that hold nothing or drain only CI;
 * the ones that need the whole machine are SKIPPED there with the reason,
 * except for the disk-onboarding forms
 * (--burn-in, --disk-bench, --node-impact), which may run on a shared-slice
 * host whose every tenant has a fallback host (lib/qualify-prod-guard.mjs
 * onboardingHoldOf). The burn-in's plan says whether --confirm would run.
 *
 * `--machine` (or `--next`) is REQUIRED. A qualification drains a node for up to
 * QUALIFY_WINDOW_MINUTES (`--full`: as long as its tests' budgets add up to,
 * since a new machine carries nothing yet); there is no fleet-wide form, by design (one node at a
 * time for a window that drains, never the backstop — lib/qualify-runner.mjs
 * `refusal`; a read-only `--only disk` run takes no capacity and skips the lock).
 *
 * Results go to `qualify-results.json` in the state directory
 * (lib/qualify-results.mjs). Nothing here writes the manifest; a derived
 * `maxConcurrent` is lane Q6's, in shadow first.
 *
 * `--json` emits `{ ok, node, status, reason, results, findings, unreadable,
 * weakPoints, baseline }`. Since #129 a node is judged against its OWN range
 * (lib/qualify-baseline.mjs): `findings` holds every fail whose bar is absolute
 * and every reading outside the node's learned range (`kind: 'absolute'|'drift'`);
 * a hardware bar the node misses is a `weakPoints` entry, recorded in
 * `node-baselines.json` and never a finding; `baseline` is each reading's
 * verdict against the range. `unreadable` holds every
 * `could-not-look` (and a window that never opened), each with its reason — the
 * shape `classifyEmittedDoc` (src/job-run-store.ts) reads. A refusal is exit 2.
 *
 * EXIT: 0 when every test passed; 1 on any fail or could-not-look; 2 refused.
 */
import process from 'node:process';

import { stateDir } from '../dist/lib/fleet-paths.js';
import { createEmitter } from './lib/emit.mjs';
import { runAbortHooks } from './lib/qualify-abort.mjs';
import { createRunStop } from './lib/run-stop.mjs';
import { readDrainDoc, readDrains } from './lib/expected-down.mjs';
import { DRAIN_TIMEOUT_MS, undrain } from './lib/drain-wait.mjs';
import { hostingsOn, readHostingDoc } from '../dist/runners/hosting-record.js';
import {
	HOSTING_PROBE_SCRIPT,
	judgeHostingProbe,
	judgeOnboardingProbe,
	onboardingHoldOf,
	prodHoldOf,
} from './lib/qualify-prod-guard.mjs';
import { loadManifest, machineArg } from './lib/fleet-exec.mjs';
import { liveDeps } from './lib/qualify-live.mjs';
import { catalogue, inFullBatch, QUALIFY_TESTS, selectTests } from './lib/qualify-playlist.mjs';
import { readDiskRejections, recordDiskRejections } from './lib/disk-rejections.mjs';
import { DISK_VALUE_FLAGS, selectDiskForm } from './lib/qualify-disk-forms.mjs';
import { readDeclared } from './lib/garage-layout-declared.mjs';
import { mountPointFor } from './lib/storage-format.mjs';
import { ROOT_ZONE_DIR } from '../dist/lib/capability-registry-storage.js';
import { GROUPS, QUALIFY_WINDOW_MINUTES } from './lib/qualify-registry.mjs';
import { readQualifyResults, recordQualifyResults } from './lib/qualify-results.mjs';
import { judgeWindow, seedFromLedger } from './lib/qualify-baseline.mjs';
import { nodeQuantities, readNodeBaselines, recordNodeBaselines } from './lib/node-baselines.mjs';
import { nextNode, runQualification } from './lib/qualify-runner.mjs';

const emitter = createEmitter({ argv: process.argv });
const log = (m) => emitter.log(m);
const DRY_RUN = process.argv.includes('--dry-run');

const finish = (doc, code) => {
	if (emitter.json) emitter.emit(doc);
	process.exit(code);
};
if (process.argv.includes('--list')) {
	const tests = catalogue().map((t) => ({
		id: t.id,
		group: t.group,
		hold: t.hold,
		minutes: t.minutes,
		ttlDays: t.ttlDays,
		full: inFullBatch(t),
	}));
	for (const t of tests)
		log(
			`${t.group.padEnd(7)} ${t.id.padEnd(24)} hold=${t.hold.padEnd(5)} up to ${String(t.minutes).padStart(3)} min` +
				(t.full ? '' : '   (not in --full)')
		);
	finish({ ok: true, tests }, 0);
}
if (process.argv.includes('--seed-baselines')) {
	// One-off: learn each node's last ledger window into a store that never saw
	// it (#129). Dry run unless --write; a node the store already knows is skipped.
	const write = process.argv.includes('--write');
	const ledger = readQualifyResults(stateDir());
	const store = readNodeBaselines(stateDir());
	if (!ledger.ok || !store.ok) {
		const reason = ledger.ok ? store.reason : ledger.reason;
		log(`fleet qualify --seed-baselines: could not read: ${reason}`);
		finish({ ok: false, error: reason }, 1);
	}
	const seeds = seedFromLedger(ledger.results, store.store);
	const failed = [];
	for (const s of seeds) {
		log(
			`${write ? 'seed' : 'would seed'} ${s.node} (${s.at}): ${s.window.readings.length} reading(s); ` +
				`weak points: ${s.window.weak.map((w) => w.test).join(', ') || 'none'}; ` +
				`absolute findings: ${s.window.findings.length}`
		);
		if (!write) continue;
		const r = recordNodeBaselines(stateDir(), s.node, s.window, s.at);
		if (!r.ok) failed.push({ node: s.node, reason: r.reason });
	}
	if (!seeds.length)
		log('fleet qualify --seed-baselines: every node in the ledger is already known');
	finish(
		{
			ok: !failed.length,
			written: write,
			seeds: seeds.map((s) => ({
				node: s.node,
				at: s.at,
				readings: s.window.readings.length,
				weakPoints: s.window.weak.map((w) => w.test),
			})),
			failed,
		},
		failed.length ? 1 : 0
	);
}

const manifest = loadManifest();
const NEXT = process.argv.includes('--next');

/**
 * Prod work on `n` by the fleet's own data, through the longest this run can
 * hold it: the wait for quiet plus the window (qualify-prod-guard.mjs).
 */
const holdMs = (minutes) => DRAIN_TIMEOUT_MS + minutes * 60_000;
const drainDoc = readDrainDoc();
const hostingDoc = readHostingDoc(stateDir());
const prodOf = (n, minutes = QUALIFY_WINDOW_MINUTES) =>
	prodHoldOf({
		node: n,
		hostings: hostingsOn(n, drainDoc, hostingDoc, Date.now()),
		planned: drainDoc.planned,
		nowMs: Date.now(),
		windowMs: holdMs(minutes),
	});
/** Every read of a node here goes through the runner's own live deps. */
const stop = createRunStop({ log });
const live = liveDeps({ stop });
/** The node's hosting.slice, read from the kernel (qualify-prod-guard.mjs). */
const probeHosting = (n) =>
	live.runOn(n, HOSTING_PROBE_SCRIPT, { as: 'admin', timeoutMs: 30_000 }).catch((e) => ({
		ok: false,
		stderr: e instanceof Error ? e.message : String(e),
	}));
/** Prod work on `n` by the node itself: live processes under its hosting.slice. */
const observeHosting = async (n) => judgeHostingProbe(n, await probeHosting(n));
let node = machineArg(process.argv.slice(2), { valueFlags: [...DISK_VALUE_FLAGS, '--only'] });
const FULL = process.argv.includes('--full');
const onlyAt = process.argv.indexOf('--only');
/** `--only a,b`: the ids and groups asked for, or null. */
const ONLY =
	onlyAt < 0
		? null
		: (process.argv[onlyAt + 1] ?? '')
				.split(',')
				.map((x) => x.trim())
				.filter(Boolean);
if ((NEXT ? 1 : 0) + (FULL ? 1 : 0) + (ONLY ? 1 : 0) > 1) {
	log('fleet qualify: --next, --full and --only each choose the tests; give one');
	finish({ ok: false, error: '--next, --full and --only are exclusive' }, 2);
}
if (NEXT && node) {
	log('fleet qualify: --next and --machine are exclusive; --next picks the node');
	finish({ ok: false, error: '--next and --machine are exclusive' }, 2);
}
if (NEXT) {
	// The scheduled form (ci:qualify): the one node most overdue, or none.
	const read = readQualifyResults(stateDir());
	if (!read.ok) {
		log(`fleet qualify --next: the qualification ledger is unreadable: ${read.reason}`);
		finish(
			{
				ok: false,
				status: 'could-not-look',
				reason: read.reason,
				findings: [],
				unreadable: [{ reason: `the qualification ledger is unreadable: ${read.reason}` }],
			},
			1
		);
	}
	const pick = nextNode({
		manifest,
		results: read.results,
		drains: readDrains(),
		tests: [...QUALIFY_TESTS],
		nowMs: Date.now(),
		prod: Object.fromEntries(Object.keys(manifest.machines ?? {}).map((n) => [n, prodOf(n)])),
	});
	// The fleet's data cleared the due nodes; the node itself has the last word.
	// A skip is not a finding: the scheduled form ships quiet (2026-11-29).
	const skipped = [...pick.skipped];
	let chosen = null;
	for (const cand of pick.node ? pick.due : []) {
		const seen = await observeHosting(cand);
		if (seen.prod === false) {
			chosen = cand;
			break;
		}
		skipped.push({ node: cand, why: seen.why });
	}
	for (const s of skipped) log(`fleet qualify --next: skipped ${s.node} — ${s.why}`);
	if (!chosen) {
		const why = pick.node ? 'every due node carries prod work or could not be read' : pick.why;
		log(`fleet qualify --next: nothing to do — ${why}`);
		finish(
			{
				ok: true,
				status: 'none-due',
				node: null,
				reason: why,
				skipped,
				results: [],
				findings: [],
				unreadable: [],
			},
			0
		);
	}
	log(
		`fleet qualify --next: ${chosen} (${chosen === pick.node ? pick.why : 'next clear due node'}; due: ${pick.due.join(', ')})`
	);
	node = chosen;
}
if (!node) {
	log(
		'fleet qualify: --machine <node> (or --next) is required; a qualification holds ONE node out of service'
	);
	finish({ ok: false, error: '--machine is required' }, 2);
}

const machine = manifest.machines?.[node];
if (!machine) {
	log(`fleet qualify: ${node} is not in the manifest`);
	finish({ ok: false, error: `${node} is not in the manifest` }, 2);
}

// THE DISK FORMS (storage bootcamp F2 #137, admission #156): one node, never --next.
let tests = [...QUALIFY_TESTS];
if (FULL || ONLY) {
	// A disk already rejected stays rejected in the scan (#156); an unreadable
	// record is refused, never read as "nothing rejected".
	const rej = readDiskRejections(stateDir());
	const picked = selectTests(
		catalogue({ rejected: rej.ok ? rej.rejected : {} }),
		ONLY ?? GROUPS.filter((g) => inFullBatch({ group: g }))
	);
	if (!picked.ok) {
		log(`fleet qualify: ${picked.reason}`);
		finish({ ok: false, node, error: picked.reason }, 2);
	}
	tests = picked.tests;
	if (!rej.ok && tests.some((t) => t.group === 'disk')) {
		log(`fleet qualify: the disk rejections are unreadable: ${rej.reason}`);
		finish({ ok: false, node, error: `the disk rejections are unreadable: ${rej.reason}` }, 1);
	}
}
/** A new machine carries nothing yet, so its batch gets the time its budgets add up to. */
const windowMinutes = FULL
	? Math.max(
			QUALIFY_WINDOW_MINUTES,
			tests.reduce((n, t) => n + t.minutes, 0)
		)
	: QUALIFY_WINDOW_MINUTES;
const form = await selectDiskForm({
	argv: process.argv,
	node,
	next: NEXT,
	pool: () => {
		const d = readDeclared();
		const l = readQualifyResults(stateDir());
		if (d.error || !l.ok) return { ok: false, reason: d.error ?? l.reason };
		return { ok: true, declared: d.declared, results: l.results };
	},
	zonePaths: { rootZoneDir: ROOT_ZONE_DIR, mountPointFor },
	planExec: (script, o = {}) => live.runOn(node, script, { timeoutMs: 120_000, ...o, as: 'admin' }),
	log,
});
if (form && (FULL || ONLY)) {
	log('fleet qualify: a disk form runs one step; not with --full or --only');
	finish({ ok: false, node, error: 'a disk form cannot be combined with --full or --only' }, 2);
}
if (form?.done && !form.wouldRun) finish(form.done.doc, form.done.code);
if (form?.tests) tests = form.tests;
// A plan (the burn-in without --confirm) is judged as the real run would be.
const planOnly = Boolean(form?.wouldRun);
if (planOnly) tests = form.wouldRun;

// A DISK-ONBOARDING window (burn-in, bench, node-impact) drains CI and loads one
// disk; it never touches hosting.slice and never reboots. So it may run on a
// shared-slice host whose every tenant is served elsewhere through the window
// (claw-resource-ranks step 6, qualify-prod-guard.mjs onboardingHoldOf), and
// the node's own read then allows only those tenants. Every other window keeps
// the rule that a hosting node is never qualified.
let prod = prodOf(node, windowMinutes);
let observe = observeHosting;
if (form?.onboarding) {
	const now = Date.now();
	const on = (n) => hostingsOn(n, drainDoc, hostingDoc, now);
	const hostings = on(node);
	const tenants = [...new Set(hostings.map((h) => h.tenant))];
	const { hold, fallbacks } = onboardingHoldOf({
		node,
		hostings,
		hostsOf: (t) =>
			Object.keys(manifest.machines ?? {}).filter((n) => on(n).some((h) => h.tenant === t)),
		drains: readDrains(),
		planned: drainDoc.planned,
		nowMs: now,
		windowMs: holdMs(windowMinutes),
	});
	prod = hold;
	if (tenants.length) {
		observe = async (n) => judgeOnboardingProbe(n, await probeHosting(n), tenants);
		if (!hold)
			log(
				`fleet qualify: ${node} hosts ${tenants.map((t) => `${t} (fallback ${fallbacks[t].join(', ')})`).join(', ')}; ` +
					'a disk-onboarding window drains CI only, so it may run here'
			);
	}
}

/** The node while it is drained. */
const state = { held: null };
// Stop what a step left running on the node first (the node-impact load), then
// put the node back: a process killed mid-window must not leave the node out of
// service, nor back in service under a test load.
stop.onStop(async () => {
	for (const w of await runAbortHooks()) log(`   ✗ on the way out: ${w}`);
	if (!state.held) return;
	const r = undrain(state.held);
	log(`   ${state.held} ${r.ok ? 'undrained' : `STILL DRAINED (${r.reason})`}`);
});

const out = await runQualification({
	node,
	machine,
	manifest,
	tests,
	windowMinutes,
	dryRun: DRY_RUN || planOnly,
	prod,
	log,
	state,
	deps: { ...live, observeHosting: observe },
});

if (out.status === 'refused') {
	if (planOnly) {
		log(`fleet qualify: --confirm would be REFUSED — ${out.reason}`);
		finish({ ...form.done.doc, ok: false, status: 'refused', reason: out.reason }, 2);
	}
	log(`fleet qualify: REFUSED — ${out.reason}`);
	finish({ ok: false, node, status: out.status, reason: out.reason, results: [] }, 2);
}
if (planOnly) {
	log('   --confirm would run: no refusal holds for this node now');
	finish(form.done.doc, form.done.code);
}

const at = new Date().toISOString();
/** What was judged; a test that does not apply to this node is no result of it. */
const judgedResults = (out.results ?? []).filter((r) => r.status !== 'skipped');
for (const r of out.results ?? [])
	if (r.status === 'skipped' && out.status !== 'dry-run') log(`   skipped ${r.id}: ${r.reason}`);
// A window that never opened is recorded too: it is a fact about the node, and
// `--next` reads `last.at` to put a node that was too busy behind the others.
const recorded =
	out.status === 'ran' || out.status === 'could-not-look'
		? recordQualifyResults(stateDir(), node, judgedResults, at)
		: { ok: true };
if (!recorded.ok) log(`✗ results not recorded: ${recorded.reason}`);
// A disk an onboarding step rejected is persisted by serial (#156), so the next
// scan lists it as rejected even after a reboot clears the kernel log.
const rejectedNow = recordDiskRejections(stateDir(), node, out.results ?? [], at);
if (!rejectedNow.ok) log(`✗ disk rejections not recorded: ${rejectedNow.reason}`);
for (const s of rejectedNow.added ?? []) log(`   REJECTED ${s}: persisted in disk-rejections.json`);

// Judge the window against this node's own range (#129): a hardware bar it
// misses is a weak point, a reading outside its range is a drift finding. An
// unreadable store judges nothing relative, so every fail stays a finding: the
// gate never gets easier because the baseline could not be read.
const judging = out.status === 'ran' || out.status === 'could-not-look';
const baselines = judging ? readNodeBaselines(stateDir()) : { ok: true, store: null };
const judged = baselines.ok
	? judgeWindow({
			node,
			results: judging ? judgedResults : [],
			quantities: baselines.store ? nodeQuantities(baselines.store, node) : {},
		})
	: null;
const learned =
	judged && judging ? recordNodeBaselines(stateDir(), node, judged, at) : { ok: true };
if (!learned.ok) log(`✗ baselines not recorded: ${learned.reason}`);
for (const j of judged?.judged ?? [])
	log(
		`   baseline ${j.quantity} = ${j.value}: ${j.verdict}${j.direction ? ` (${j.direction})` : ''}` +
			(j.n ? ` vs ${j.mean} ± ${j.band} (n=${j.n})` : '')
	);
for (const w of judged?.weak ?? []) log(`   weak point ${w.test}: ${w.reason}`);

const findings = judged
	? judged.findings
	: out.results
			.filter((r) => r.status === 'fail')
			.map((r) => ({ node, test: r.id, kind: 'absolute', reason: `${r.id}: ${r.reason}` }));
const unreadable = [
	...(out.status === 'could-not-look' && !out.results.length ? [{ node, reason: out.reason }] : []),
	...(out.status === 'dry-run'
		? []
		: out.results
				.filter((r) => r.status === 'could-not-look')
				.map((r) => ({ node, test: r.id, reason: `${r.id}: ${r.reason}` }))),
	...(recorded.ok ? [] : [{ node, reason: `results not recorded: ${recorded.reason}` }]),
	...(baselines.ok
		? []
		: [
				{
					node,
					reason: `the node baselines are unreadable, so every fail is a finding: ${baselines.reason}`,
				},
			]),
	...(learned.ok ? [] : [{ node, reason: `baselines not recorded: ${learned.reason}` }]),
	...(rejectedNow.ok
		? []
		: [{ node, reason: `disk rejections not recorded: ${rejectedNow.reason}` }]),
	...(out.undrainFailed
		? [{ node, reason: `STILL DRAINED: the window could not lift its drain: ${out.undrainFailed}` }]
		: []),
];

if (out.status === 'dry-run') {
	log(`fleet qualify ${node} — DRY RUN, nothing drained: ${out.reason}`);
	for (const r of out.results) log(`   ${r.id}: ${r.reason}`);
} else if (out.reason) log(`fleet qualify ${node}: ${out.status} — ${out.reason}`);

const ok = out.status !== 'dry-run' && !findings.length && !unreadable.length;
finish(
	{
		ok: out.status === 'dry-run' ? true : ok,
		node,
		status: out.status,
		reason: out.reason,
		results: out.results,
		findings,
		unreadable,
		weakPoints: judged?.weak ?? [],
		baseline: judged?.judged ?? [],
	},
	out.status === 'dry-run' ? 0 : ok ? 0 : 1
);
