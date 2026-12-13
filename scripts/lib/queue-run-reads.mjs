/**
 * check-queue-health's `gh api` reads that run concurrently: one status's
 * runs, a repo's newest runs unfiltered, and one run's jobs. Each is one
 * unretried read; the retry, the budget guard and the diagnosis live in
 * queue-read-guard.mjs and lib/queue-health.mjs.
 *
 * ASYNC, BECAUSE SERIAL WAS THE SWEEP'S WHOLE COST (fleet-manager#215). The
 * sweep made ~130 `gh` calls one after another: three listings per covered
 * repo, then a jobs read per run past the floor. Its wall time was repos x
 * per-call latency, so it grew with hokon's load and GitHub's latency, not
 * with the queue: 174 s for an EMPTY queue at load 35 on 2026-12-07, against
 * the cron's 120 s cap, which killed it and recorded `skipped` 20 times from
 * 12-02 to 12-07. The caller runs these SWEEP_CONCURRENCY at a time.
 */
import { execFile, execFileSync } from 'node:child_process';

/**
 * `gh api <args>`'s stdout. A failure rejects with an error shaped like
 * `execFileSync`'s (`status`, `stderr`, `killed`/`signal`), which is what
 * `describeReadFailure` reads.
 */
export function ghApi(args, timeoutMs) {
	return new Promise((resolve, reject) => {
		execFile(
			'gh',
			['api', ...args],
			{ encoding: 'utf8', timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
			(err, stdout, stderr) => {
				if (!err) return resolve(stdout);
				err.status = typeof err.code === 'number' ? err.code : null;
				err.stderr = stderr;
				reject(err);
			}
		);
	});
}

const lines = (out) =>
	out
		.split('\n')
		.map((s) => s.trim())
		.filter(Boolean);

/** One status's runs: `id created_at workflow_id head_branch` per line. */
export async function readRuns(repo, status, timeoutMs) {
	return lines(
		await ghApi(
			[
				`repos/${repo}/actions/runs?status=${status}&per_page=100`,
				'-q',
				'.workflow_runs[] | "\\(.id) \\(.created_at) \\(.workflow_id) \\(.head_branch)"',
			],
			timeoutMs
		)
	);
}

/** The repo's newest runs, UNFILTERED: `{repo, id, status, createdAt}`. */
export async function readUnfiltered(repo, timeoutMs) {
	const out = await ghApi(
		[
			`repos/${repo}/actions/runs?per_page=30`,
			'-q',
			'.workflow_runs[] | "\\(.id) \\(.status) \\(.created_at)"',
		],
		timeoutMs
	);
	return lines(out).map((line) => {
		const [id, status, createdAt] = line.split(' ');
		return { repo, id, status, createdAt };
	});
}

/**
 * One run's jobs, reduced to what the verdict reads: the total, the queued
 * jobs, how many are running or done, the in-progress ones' runners, and
 * every job's name, labels, status and times (`jobs`).
 * `seen` is how many jobs this one page holds: below `total`, the counts say
 * nothing about the jobs left out, and "no job is queued" is not known.
 */
export async function readRunJobs(repo, id, timeoutMs) {
	return JSON.parse(
		await ghApi(
			[
				`repos/${repo}/actions/runs/${id}/jobs?per_page=100`,
				'-q',
				'{total: .total_count, seen: (.jobs | length), ' +
					'queued: [.jobs[] | select(.status == "queued") | {id, name, labels, created_at}], ' +
					'running: ([.jobs[] | select(.status == "in_progress" or .status == "completed")] | length), ' +
					'inProgress: [.jobs[] | select(.status == "in_progress") | ' +
					'{runner: .runner_name, name, startedAt: .started_at}], ' +
					// Every job, for the matrix cap (queue-matrix-hold.mjs, #268).
					'jobs: [.jobs[] | {id, name, labels, status, started_at, completed_at}]}',
			],
			timeoutMs
		)
	);
}

/**
 * The repo's in-progress jobs and their runners, unretried and SYNC: read only
 * for a saturated run past the stuck ceiling (check-queue-health's
 * `repoRunningJobs`, wedgedClaws), after the concurrent phase.
 */
export function readRunningJobsOnce(repo, timeoutMs) {
	const opts = { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs };
	const runs = lines(
		execFileSync(
			'gh',
			[
				'api',
				`repos/${repo}/actions/runs?status=in_progress&per_page=30`,
				'-q',
				'.workflow_runs[].id',
			],
			opts
		)
	);
	const jobs = [];
	for (const id of runs) {
		const out = execFileSync(
			'gh',
			[
				'api',
				`repos/${repo}/actions/runs/${id}/jobs?per_page=100`,
				'-q',
				'[.jobs[] | select(.status == "in_progress") | ' +
					'{runner: .runner_name, name, startedAt: .started_at}]',
			],
			opts
		);
		jobs.push(...JSON.parse(out));
	}
	return jobs;
}
