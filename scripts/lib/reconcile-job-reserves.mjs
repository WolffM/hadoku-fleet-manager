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
 * so any unreadable node returns `unreadable` with its class (`read`) and
 * reason, and the caller refuses, unless the class is `unreachable` and the
 * node is already accounted for (a dated maintenance drain, or runner-health's
 * page; see `buildCoverageDoc`, fleet-manager#262). A node with NO file is a node that has run no hooked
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
 *
 * EACH JIT ROW IS GIVEN ITS HARVEST WINDOW (2026-12-04): the sampled
 * unreclaimable peak `runner-mem-harvest.py` wrote for the same unit, which is
 * what `isClippedRow` judges a cap by and a floor is built from (see
 * `job-metrics-harvest.mjs`). A node whose harvest cannot be read is named in
 * `harvest.unreadable`, and its rows keep the cache-inclusive rule. A job the
 * harvest saw KILLED wrote no metrics row at all, so it is added as a capped
 * row of its own, named from job history by its runner (`killedRows`).
 */

import { runOnSync, selectMachines } from './fleet-exec.mjs';
import { deriveJobReserves } from './demand-derive.mjs';
import { harvestReadScript, joinHarvest, killedRows } from './job-metrics-harvest.mjs';
import { metricsReadScript, metricsSince, readOutcome } from './job-metrics-read.mjs';
import { perJobCosts } from './job-metrics-cost.mjs';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { RETENTION_DAYS } from '../../dist/job-history-store.js';
import { stateDir } from '../../dist/lib/fleet-paths.js';
import { jobKind } from '../../dist/lib/job-kind.js';

/**
 * Runner name -> the repo and display name of the one job it ran, from job
 * history. A runner job history holds under two different jobs (a standing
 * runner) names no single job and is left out.
 *
 * @param {string} text  job-history.jsonl
 * @returns {Map<string, {repo: string, name: string}>}
 */
export function jobsByRunner(text) {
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
		const seen = byRunner.get(r.runner);
		if (seen && (seen.name !== r.name || seen.repo !== r.repo)) twice.add(r.runner);
		byRunner.set(r.runner, { repo: r.repo, name: r.name });
	}
	for (const runner of twice) byRunner.delete(runner);
	return byRunner;
}

/**
 * Job history by runner. `reason` says why there is none, so the caller can
 * say it rather than write a roster that quietly lost its display names.
 */
function readJobHistory() {
	const path = join(stateDir(), 'job-history.jsonl');
	try {
		return { byRunner: jobsByRunner(readFileSync(path, 'utf8')), reason: null };
	} catch (err) {
		return { byRunner: new Map(), reason: `${path}: ${err.code ?? err.message}` };
	}
}

/**
 * The `GITHUB_JOB` a display name ran as, for a row job-metrics never wrote:
 * the one job id the window's own rows paired with that name, else the name's
 * {@link jobKind} (`forge-e2e (1)` -> `forge-e2e`), which is how placement
 * looks up a name it has no pair for.
 *
 * @param {Array<{repo?: string, name?: string, job?: string}>} rows
 * @returns {(repo: string, name: string) => string}
 */
export function jobIdResolver(rows) {
	const ranAs = new Map();
	for (const r of rows) {
		if (typeof r.name !== 'string' || typeof r.job !== 'string' || !r.job) continue;
		const key = `${r.repo}\t${r.name}`;
		if (!ranAs.has(key)) ranAs.set(key, new Set());
		ranAs.get(key).add(r.job);
	}
	return (repo, name) => {
		const jobs = ranAs.get(`${repo}\t${name}`);
		return jobs?.size === 1 ? [...jobs][0] : jobKind(name);
	};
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
	// A window is dated by when its job STARTED and a metrics row by when it
	// ended, so the harvest read reaches one day further back: a job that
	// began before the window and ended inside it still finds its window.
	const harvestScript = harvestReadScript(
		Math.floor((nowMs - RETENTION_DAYS * 86_400_000) / 1000) - 86_400
	);
	const windowsByNode = new Map();
	const harvestUnreadable = [];
	for (const [node] of nodes) {
		const read = readOutcome(node, runOnSync(node, readScript, { as: 'ci', timeoutMs: 60_000 }));
		if (read.read !== 'ok') {
			unreadable.push({
				node,
				read: read.read,
				why: `${read.read}${read.errno ? ` ${read.errno}` : ''}: ${read.why}`,
			});
			continue;
		}
		// The loop's node, not the row's own hostname — same rule as
		// `collect-job-metrics.mjs`: a row cannot be attributed to a box it did
		// not come from.
		for (const r of read.rows) rows.push({ ...r, node });
		const harvest = readOutcome(
			node,
			runOnSync(node, harvestScript, { as: 'ci', timeoutMs: 60_000 })
		);
		if (harvest.read === 'ok') windowsByNode.set(node, harvest.rows);
		else
			harvestUnreadable.push({
				node,
				why: `${harvest.read}${harvest.errno ? ` ${harvest.errno}` : ''}: ${harvest.why}`,
			});
	}
	const history = readJobHistory();
	let named = 0;
	for (const r of rows) {
		const job = typeof r.runner === 'string' ? history.byRunner.get(r.runner) : undefined;
		if (job === undefined) continue;
		r.name = job.name;
		named += 1;
	}
	const metricsRows = rows.length;
	const joinedHarvest = joinHarvest(rows, windowsByNode);
	const killed = killedRows(rows, windowsByNode, history.byRunner, jobIdResolver(rows));
	rows.push(...killed.rows);
	const harvest = {
		...joinedHarvest,
		killed: killed.rows.length,
		killedUnnamed: killed.unnamed,
		unreadable: harvestUnreadable,
	};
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
		displayNames: { rows: metricsRows, named, unreadable: history.reason },
		harvest,
	};
}
