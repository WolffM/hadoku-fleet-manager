import type { Command } from './cli-types.js';
import { DISK_BLOCKING_FREE_PCT } from './lib/node-resources.js';

export const commandsGates: Record<string, Command> = {
	bootcamp: {
		script: 'bootcamp.mjs',
		kind: 'converger',
		flags: [
			'--json',
			'--write',
			'--site-writer',
			'--no-push',
			'--prove',
			'--check-only',
			'--measure',
			'--operator-sudo',
			'--machine=',
			'--due=',
			'--idle-wait=',
		],
		summary:
			'a node EARNS its labels — INSTALLS missing tools and seeds artifacts, then probes (--check-only: install nothing)',
	},
	qualify: {
		script: 'qualify-node.mjs',
		kind: 'converger',
		flags: [
			'--json',
			'--dry-run',
			'--list',
			'--full',
			'--only=',
			'--next',
			'--machine=',
			'--seed-baselines',
			'--write',
			'--burn-in=',
			'--wipe=',
			'--disk-bench',
			'--node-impact',
			'--confirm',
			'--minutes=',
		],
		summary:
			'run tests from the one catalogue on ONE node, holding it out of service when they need it (--list: every test;' +
			' --full: the first-benchmark batch; --only <tests or groups>: any part of it; --dry-run: drain nothing;' +
			' --wipe <serial> --confirm: clear an old filesystem;' +
			' --disk-bench / --node-impact: the zone bench and the node soak;' +
			' --burn-in <serial> --confirm: burn one disk in)',
	},
	// Not under the --json contract: no cron runs it. It DESTROYS a disk's data
	// with --confirm, so it is an operator act (scripts/lib/storage-format.mjs).
	'storage-format': {
		script: 'storage-format.mjs',
		kind: 'operator',
		help: true,
		summary:
			'format + fstab + mount ONE qualified disk by serial for the storage pool (dry run unless --disk <serial> --confirm)',
	},
	// Not under the --json contract's cron list: an operator declares and applies
	// a layout by hand; the doctor reads the pool on its own clock (readPool).
	'garage-layout': {
		script: 'garage-layout.mjs',
		kind: 'operator',
		help: true,
		summary:
			'the storage pool: declared Garage zones and tenant buckets against the cluster, the capacity rules, ' +
			'and a dry-run plan (--apply carries it out)',
	},
	// ci:storage-pool (#142): the pool's copies, fill and N+1 against F3's
	// numbers, read live through the doctor's own reader. "No pool" is exit 0.
	'storage-pool': {
		script: 'storage-pool.mjs',
		kind: 'gate',
		help: true,
		summary: 'is every block of the storage pool on 3 copies and every disk under its fill line',
	},
	'capability-schema': {
		script: 'check-capability-schema.mjs',
		kind: 'gate',
		summary: 'the manifest may only claim registered capabilities (offline)',
	},
	toolchain: {
		// RENAMED wave gates2 lane F1a (from check-fleet-toolchain.mjs); the probe
		// itself lives in scripts/lib/toolchain-doctor.mjs, which
		// `converge-toolchain --refresh` also calls. UNSCHEDULED wave gates2
		// lane F2: mgmt-api's `ci:fleet-toolchain` cron (its only automated
		// caller) is retired — the same doctor's cache-drift findings (and its
		// backstop-readiness block, hadoku_site#527) are now folded into
		// `converge-toolchain --refresh`'s own nightly report
		// (MANUAL['toolchain'] in src/lib/job-registry.ts). Kept as a real,
		// working subcommand: a read-only per-node diagnostic that touches
		// nothing, unlike --refresh's drain cycle.
		script: 'toolchain.mjs',
		kind: 'gate',
		summary: 'can each node build what its neighbours can',
	},
	// Not under the --json contract: no cron parses it (it spends Actions minutes
	// and mints a runner beside production work, so it is an operator act). See
	// scripts/prove-job.mjs.
	'prove-job': {
		script: 'prove-job.mjs',
		kind: 'operator',
		help: true,
		summary: 'run ONE real workflow job on a named node and read back where it ran',
	},
	// Not under the --json contract: bootcamp --prove runs it for service-host's
	// canary and reads its document itself, as it reads prove-job's. See
	// scripts/prove-service-host.mjs.
	'prove-service-host': {
		script: 'prove-service-host.mjs',
		kind: 'operator',
		help: true,
		summary: 'rehearse a placed pm2 service on a node: declare, serve, restart, remove',
	},
	'tool-inventory': {
		// RENAMED wave gates2 lane F1a (from check-tool-inventory.mjs). The
		// missing-tool scan moved to scripts/lib/tool-inventory-scan.mjs, which
		// `converge-toolchain --refresh` also calls — its own nightly run of
		// that SAME scan is what retired this subcommand's cron (`ci:audit-gates`'s
		// check:tool-inventory row, wave gates2 lane F2; MANUAL['tool-inventory']
		// in src/lib/job-registry.ts). Kept, not deleted, because it is the
		// ONLY writer of demand-ledger.jsonl (`--write`), read by
		// check-label-floor, node-eligibility.ts and bootcamp-proof.ts.
		script: 'tool-inventory.mjs',
		kind: 'gate',
		summary: 'tools a workflow invokes but a node lacks; --write regenerates the demand ledger',
	},
	'floor-probe': {
		script: 'floor-probe.mjs',
		kind: 'operator',
		summary: 'the per-node floor for one (repo, job) — and the probes that manufacture it',
	},
	'queue-health': {
		script: 'check-queue-health.mjs',
		kind: 'gate',
		summary: 'is the fleet actually SERVING work — queue age, nothing else',
	},
	'node-disk': {
		// `doctor` judged from the RECORD, on its disk findings alone (backstop
		// included): the scope, and why it is fixed rather than a category list,
		// are scripts/lib/doctor-scope.mjs. Its own row because the --json
		// contract is keyed by subcommand and `doctor` is ci:health-refresh's.
		script: 'lib/doctor-run.mjs',
		kind: 'gate',
		args: ['--from-record', '--disk'],
		summary: `is any node root or _work under ${DISK_BLOCKING_FREE_PCT}% free, from the $health record`,
	},
	'label-floor': {
		script: 'check-label-floor.mjs',
		kind: 'gate',
		summary: 'every required label has a live runner',
	},
	'warm-canary': {
		script: 'check-warm-canary.mjs',
		kind: 'gate',
		help: true,
		summary: 'at least one warm listener is actually held, on an eligible node',
	},
	'fleet-kills': {
		script: 'check-fleet-kills.mjs',
		kind: 'gate',
		help: true,
		summary: 'jobs the FLEET stopped at a unit TTL, not jobs that failed',
	},
	'history-coverage': {
		script: 'check-history-coverage.mjs',
		kind: 'gate',
		summary: 'is job-history actually recording the runs the fleet served',
	},
	'job-rollups': {
		script: 'job-rollups.mjs',
		kind: 'operator',
		help: true,
		summary: 'daily CI rollups per node/repo/job kind, kept a year (read-only)',
	},
	failures: {
		script: 'failures.mjs',
		kind: 'operator',
		help: true,
		summary:
			"per-node CI failure rate standardized against the fleet's own rate for the same repo+kind (T3, read-only)",
	},
	simulate: {
		script: 'simulate.mjs',
		kind: 'operator',
		help: true,
		summary:
			'replay the whole job history through the real dispatcher in virtual time, no claw touched: oldest-in-queue, work/slot ratio and free capacity, each beside history (--policy, --json)',
	},
	'dev-usage': {
		script: 'dev-usage.mjs',
		kind: 'recorder',
		help: true,
		summary:
			'per-repo use of this box by agent sessions and CI, against the proposed dev-slice ceilings; --sample records one interval (dev-usage.timer)',
	},
	perf: {
		script: 'perf.mjs',
		kind: 'operator',
		help: true,
		summary:
			"every node's measured performance over a window: LAN latency/jitter/loss, link, disk, pressure, temperature (read-only)",
	},
	stats: {
		script: 'stats.mjs',
		kind: 'operator',
		help: true,
		summary:
			'daily jobs/queue/conclusions, per-repo totals, automation health, capacity share and GitHub budget (T6, read-only)',
	},
	'boundary-contracts': {
		script: 'check-boundary-contracts.mjs',
		kind: 'gate',
		summary: 'the REAL shape of every boundary our tests mock (network + ssh)',
	},
	'header-audit': {
		script: 'check-header-fleet.mjs',
		kind: 'gate',
		summary: 'the @wolffm consumer contract across every repo',
	},
	source: {
		script: 'fleet-source.mjs',
		kind: 'operator',
		summary: "another repo's SHIPPED files: list <owner/repo> [prefix] | read <owner/repo> <path>",
	},
	'identity-model': {
		script: 'check-identity-model.mjs',
		kind: 'gate',
		summary: 'per-user storage contract (--fleet for siblings)',
	},
	'tier-fleet': {
		script: 'check-tier-fleet.mjs',
		kind: 'gate',
		summary: 'tier vocabulary drift across the fleet',
	},
	'mf-externals': {
		script: 'check-mf-externals.mjs',
		kind: 'gate',
		summary: 'module-federation externals alignment',
	},
	preflight: {
		script: 'check-fleet-preflight.mjs',
		kind: 'gate',
		summary:
			'nightly: node-key expiry, HADOKU_SITE_TOKEN expiry, runner version drift, reboots, LAN reservations',
	},
	'ci-watch': {
		// `--write` is called directly by hadoku_site's
		// `.github/workflows/reconcile-fleet-coverage.yml` (12:30 UTC), not by
		// an mgmt-api cron this registry tracks. The old `check:ci-watch`
		// audit-gates row (`--check`, a nightly re-check of the SAME
		// regeneration) retired wave gates2 lane F2 — MANUAL['ci-watch'] in
		// src/lib/job-registry.ts.
		script: 'ci-watch.mjs',
		kind: 'gate',
		summary: 'derive the CI alert watch list from the roster (--write|--check)',
	},
	inventory: {
		// Same shape as ci-watch immediately above, same workflow: `--write`
		// is called directly by reconcile-fleet-coverage.yml. The old
		// `ci:fleet-inventory` cron (`--check`) retired wave gates2 lane F2 —
		// MANUAL['inventory'] in src/lib/job-registry.ts.
		script: 'fleet-inventory.mjs',
		kind: 'gate',
		summary: "derive the hub's workflow -> runner blast-radius table (--write|--check)",
	},
};
