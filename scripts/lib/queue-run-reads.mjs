/**
 * check-queue-health's two `gh api` run listings, unretried: one status's
 * runs, and a repo's newest runs unfiltered. Moved out of
 * check-queue-health.mjs (800-line ceiling, #197); the retry, the budget
 * guard and the diagnosis stay there and in lib/queue-health.mjs.
 */
import { execFileSync } from 'node:child_process';

/** One read, unretried. The retry and the diagnosis live in lib/queue-health. */
export function readRunsOnce(repo, status, timeoutMs) {
	const out = execFileSync(
		'gh',
		[
			'api',
			`repos/${repo}/actions/runs?status=${status}&per_page=100`,
			'-q',
			'.workflow_runs[] | "\\(.id) \\(.created_at) \\(.workflow_id) \\(.head_branch)"',
		],
		{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs }
	);
	return out
		.split('\n')
		.map((s) => s.trim())
		.filter(Boolean);
}

/** The repo's newest runs, UNFILTERED, unretried — `id status created_at`. */
export function readUnfilteredOnce(repo, timeoutMs) {
	const out = execFileSync(
		'gh',
		[
			'api',
			`repos/${repo}/actions/runs?per_page=30`,
			'-q',
			'.workflow_runs[] | "\\(.id) \\(.status) \\(.created_at)"',
		],
		{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs }
	);
	return out
		.split('\n')
		.map((s) => s.trim())
		.filter(Boolean)
		.map((line) => {
			const [id, status, createdAt] = line.split(' ');
			return { repo, id, status, createdAt };
		});
}
