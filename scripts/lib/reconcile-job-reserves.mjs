/**
 * reconcile-job-reserves — `jobP95Mb` per covered repo, read off the nodes'
 * job-metrics files.
 *
 * Moved out of `reconcile-fleet-runners.mjs` (wave shrink-1 lane D), body
 * unchanged.
 *
 * WAVE 3g J2. Admission reserved one hand-set number per NODE; the axis is
 * the REPO (see `deriveJobReserves`), so the figure lives beside the other
 * per-repo facets and `ephemeral-tick.ts` reads it for the queued run's repo.
 *
 * Every node is read, the backstop included: its jobs run in minted units,
 * whose rows are per-job costs like a claw's.
 *
 * "I COULD NOT LOOK" FAILS. A claw whose file cannot be read would leave its
 * jobs out of every repo's p95 — a partial fleet written as the whole one —
 * so any unreadable node returns `unreadable` with its class and reason, and
 * the caller refuses. A node with NO file is a node that has run no hooked
 * job — `readOutcome` calls that `ok` with zero rows, an empty contribution.
 *
 * `previousByRepo` is the COMMITTED roster's own `jobP95Mb` map, read by the
 * caller before this derivation runs — it is what lets a repo under the
 * min-runs floor keep its last measured reserve instead of the fleet p95
 * (#88). See `deriveJobReserves` for the carry-forward rule.
 *
 * EACH ROW IS GIVEN ITS DISPLAY NAME (#190). A job-metrics row names the job
 * by `GITHUB_JOB`; placement is asked about GitHub's display name. The pair
 * is joined here on the RUNNER that ran the job: a JIT runner serves exactly
 * one job, and both records carry its name. Not on the row's `jobId`, which
 * is the job the runner was MINTED for: GitHub gives a runner any job its
 * labels cover, so that id names another job whenever a runner is stolen
 * (claw-6, 2026-12-02: `unit (1/2)` joined to `publish` 93 times by jobId,
 * and to `unit` 106 of 106 times by runner). A runner name job history holds
 * twice (a standing runner) names no single job and is left unjoined.
 */

import { runOnSync, selectMachines } from './fleet-exec.mjs';
import { deriveJobReserves } from './demand-derive.mjs';
import { metricsReadScript, metricsSince, readOutcome } from './job-metrics-read.mjs';
import { perJobCosts } from './job-metrics-cost.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { RETENTION_DAYS } from '../../dist/job-history-store.js';
import { stateDir } from '../../dist/lib/fleet-paths.js';

/**
 * Runner name -> the display name of the one job it ran, from job history.
 * `reason` says why there are none, so the caller can say it rather than
 * write a roster that quietly lost its display names.
 *
 * @param {string} text  job-history.jsonl
 * @returns {Map<string, string>}
 */
export function displayNamesByRunner(text) {
	const byRunner = new Map();
	const twice = new Set();
	for (const line of text.split('\n')) {
		if (!line.trim()) continue;
		let r;
		try {
			r = JSON.parse(line);
		} catch {
			continue; // a partial final line costs one record, as `loadHistory` has it
		}
		if (typeof r?.runner !== 'string' || typeof r?.name !== 'string' || !r.name) continue;
		if (byRunner.has(r.runner) && byRunner.get(r.runner) !== r.name) twice.add(r.runner);
		byRunner.set(r.runner, r.name);
	}
	for (const runner of twice) byRunner.delete(runner);
	return byRunner;
}

function readDisplayNames() {
	const path = join(stateDir(), 'job-history.jsonl');
	try {
		return { byRunner: displayNamesByRunner(readFileSync(path, 'utf8')), reason: null };
	} catch (err) {
		return { byRunner: new Map(), reason: `${path}: ${err.code ?? err.message}` };
	}
}

/**
 * @param {object} manifest
 * @param {string[]} repos
 * @param {object} [previousByRepo]
 */
export function readJobReserves(manifest, repos, previousByRepo = {}) {
	const nodes = selectMachines(manifest);
	const nowMs = Date.now();
	// The SAME read `fleet job-metrics` makes: the window filtered node-side,
	// the rotated `.1` included, and a read that did not finish classed as a
	// read-error rather than returned as a short file. A second spelling of the
	// read here would miss the next rotation change the first one gets.
	const readScript = metricsReadScript(metricsSince(nowMs, RETENTION_DAYS));
	const rows = [];
	const unreadable = [];
	for (const [node] of nodes) {
		const read = readOutcome(node, runOnSync(node, readScript, { as: 'ci', timeoutMs: 60_000 }));
		if (read.read !== 'ok') {
			unreadable.push({
				node,
				why: `${read.read}${read.errno ? ` ${read.errno}` : ''}: ${read.why}`,
			});
			continue;
		}
		// The loop's node, not the row's own hostname — same rule as
		// `collect-job-metrics.mjs`: a row cannot be attributed to a box it did
		// not come from.
		for (const r of read.rows) rows.push({ ...r, node });
	}
	const names = readDisplayNames();
	let named = 0;
	for (const r of rows) {
		const name = typeof r.runner === 'string' ? names.byRunner.get(r.runner) : undefined;
		if (name === undefined) continue;
		r.name = name;
		named += 1;
	}
	const derived = deriveJobReserves(perJobCosts(rows).rows, {
		repos,
		nowMs,
		windowDays: RETENTION_DAYS,
		previousByRepo,
	});
	return {
		...derived,
		nodesRead: nodes.length - unreadable.length,
		unreadable,
		displayNames: { rows: rows.length, named, unreadable: names.reason },
	};
}
