/**
 * job-metrics-join — attaches a measured job-metrics row to its job-history
 * record: by the runner that ran it, or for a standing runner by (repo,
 * runId, runner).
 *
 * NOT BY THE ROW'S jobId (fleet-manager#190). A JIT row's `jobId` and `runId`
 * are read off its unit name, which names the job the runner was MINTED for.
 * GitHub gives a runner any job its labels cover, so on claw-6 (2026-12-02)
 * 454 of 969 JIT rows named a job other than the one that ran, and this join
 * filed their peak under that other job's name and duration. A JIT runner
 * runs exactly one job, and job history records which, so for a JIT row the
 * runner name is the exact key. A JIT row whose runner history does not hold
 * is left unjoined rather than guessed. A standing row joins on (repo, runId,
 * runner), as before. Only a row carrying no runner at all (written before
 * the hook recorded RUNNER_NAME) still joins on `jobId`.
 */

/**
 * Index job-history for the join keys in one pass. `byRunner` holds only a
 * runner name that served exactly one job; a standing runner's name names
 * many and is reached through `byTriple`.
 *
 * @param {Array<object>} history records with {repo, runId, jobId, name, runner}
 */
function indexHistory(history) {
	const byJobId = new Map();
	const byTriple = new Map();
	const byRunner = new Map();
	const twice = new Set();
	for (const h of history) {
		if (typeof h.jobId === 'number') byJobId.set(h.jobId, h);
		byTriple.set(`${h.repo} ${h.runId} ${h.runner}`, h);
		if (typeof h.runner === 'string' && h.runner) {
			if (byRunner.has(h.runner)) twice.add(h.runner);
			byRunner.set(h.runner, h);
		}
	}
	for (const r of twice) byRunner.delete(r);
	return { byJobId, byTriple, byRunner };
}

/**
 * Attach each metric row to its job-history record.
 *
 * Returns `{ joined, unjoined }`. A row that cannot be placed keeps its own
 * fields and is counted — never silently dropped.
 */
export function joinMetrics(metrics, history) {
	const { byJobId, byTriple, byRunner } = indexHistory(history);
	const joined = [];
	const unjoined = [];
	for (const m of metrics) {
		let h;
		let via = null;
		if (m.runner && m.kind === 'jit') {
			h = byRunner.get(m.runner);
			if (h) via = 'runner';
		} else if (m.runner) {
			if (m.repo && typeof m.runId === 'number') {
				h = byTriple.get(`${m.repo} ${m.runId} ${m.runner}`);
				if (h) via = 'repo+run+runner';
			}
		} else if (typeof m.jobId === 'number') {
			h = byJobId.get(m.jobId);
			if (h) via = 'jobId';
		}
		if (!h) {
			unjoined.push(m);
			continue;
		}
		joined.push({
			...m,
			via,
			unit: `${h.repo}/${h.name}`,
			jobName: h.name,
			durationSec: h.durationSec,
			conclusion: h.conclusion,
		});
	}
	return { joined, unjoined };
}

/**
 * The unit a row describes, WITHOUT job-history.
 *
 * `job-history` ingests on mgmt-api's tick, so a job that finished a minute ago
 * is not in it yet — measured on the first live run, where all 6 rows were
 * unjoined purely because they were new. A tool that reports nothing until the
 * history catches up looks broken for its first hour and gets abandoned.
 *
 * The row already carries `repo` and `GITHUB_JOB`, so it can name its own unit.
 * That key is the workflow's job ID rather than job-history's display `name`, so
 * it is labelled as the weaker source wherever it is used.
 */
export function selfUnit(m) {
	return m?.repo && m?.job ? `${m.repo}/${m.job}` : null;
}

/** Rows with a unit from either source — the join where it exists, else the row. */
export function withUnits(joined, unjoined) {
	return [
		...joined.map((r) => ({ ...r, unitSource: 'history' })),
		...unjoined.map((r) => ({ ...r, unit: selfUnit(r), unitSource: 'row' })).filter((r) => r.unit),
	];
}
