/**
 * Each job's own `timeout-minutes`, as the workflow file states it
 * (`<stateDir>/job-time-limits.json`). One writer, `fleet reconcile`, which
 * already holds every repo's workflow files; one reader, the dispatcher's
 * time-limit check (`runners/time-limit.ts`).
 *
 * READ FROM THE FILE, NEVER LEARNED. The check this replaces learned a job's
 * limit from runs already cut off, so it could not catch the first one and
 * recorded nothing in its week (248f77d, fleet-manager#77).
 *
 * A repo whose workflows could not be read keeps its last recorded limits. A
 * job with no `timeout-minutes` has no entry and is never judged.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { writeFileAtomic } from './lib/atomic-json.js';

export const JOB_TIME_LIMITS_FILE = 'job-time-limits.json';

export interface JobTimeLimit {
	/** Regular expression source matching the job name GitHub displays, whole. */
	name: string;
	minutes: number;
	/** The job posts its tests to the fleet test store (hadoku-actions report-tests). */
	reportsTests?: boolean;
}

export interface JobTimeLimits {
	at: string;
	repos: Record<string, JobTimeLimit[]>;
}

export type JobTimeLimitsRead =
	{ ok: true; doc: JobTimeLimits | null } | { ok: false; reason: string };

/** `doc: null` when nothing has been recorded yet, which is not a failed read. */
export function readJobTimeLimits(dir: string): JobTimeLimitsRead {
	const path = join(dir, JOB_TIME_LIMITS_FILE);
	if (!existsSync(path)) return { ok: true, doc: null };
	try {
		const doc = JSON.parse(readFileSync(path, 'utf8')) as Partial<JobTimeLimits> | null;
		if (!doc || typeof doc.at !== 'string' || !doc.repos || typeof doc.repos !== 'object')
			return { ok: false, reason: `${path} is not a time-limit record` };
		return { ok: true, doc: { at: doc.at, repos: doc.repos } };
	} catch (err) {
		return { ok: false, reason: `${path}: ${err instanceof Error ? err.message : String(err)}` };
	}
}

/**
 * Record what this read found. A repo in `unread` keeps its previous entry; a
 * repo in neither (deleted, renamed) is dropped.
 */
export async function writeJobTimeLimits(
	dir: string,
	read: Readonly<Record<string, JobTimeLimit[]>>,
	unread: readonly string[],
	at: string
): Promise<{ ok: true } | { ok: false; reason: string }> {
	if (!Object.keys(read).length)
		return { ok: false, reason: 'no repo was read, so the last record is kept' };
	const prev = readJobTimeLimits(dir);
	const kept = prev.ok ? (prev.doc?.repos ?? {}) : {};
	const repos: Record<string, JobTimeLimit[]> = {};
	for (const repo of unread) if (kept[repo]) repos[repo] = kept[repo];
	for (const [repo, limits] of Object.entries(read)) if (limits.length) repos[repo] = limits;
	try {
		await writeFileAtomic(
			join(dir, JOB_TIME_LIMITS_FILE),
			`${JSON.stringify({ at, repos }, null, 2)}\n`
		);
		return { ok: true };
	} catch (err) {
		return { ok: false, reason: err instanceof Error ? err.message : String(err) };
	}
}

/** Does `repo`'s job named `jobName` post its tests to the fleet test store? */
export function reportsTests(doc: JobTimeLimits, repo: string, jobName: string): boolean {
	return (doc.repos[repo] ?? []).some(
		(l) => l.reportsTests === true && new RegExp(`^(?:${l.name})$`).test(jobName)
	);
}

/**
 * The limit on `repo`'s job named `jobName`, in seconds, or null when no
 * workflow states one. Two workflows may name a job alike; the LONGER limit
 * answers, so a job is never judged against a limit it does not have.
 */
export function timeLimitSec(doc: JobTimeLimits, repo: string, jobName: string): number | null {
	const minutes = (doc.repos[repo] ?? [])
		.filter((l) => new RegExp(`^(?:${l.name})$`).test(jobName))
		.map((l) => l.minutes);
	return minutes.length ? Math.max(...minutes) * 60 : null;
}
