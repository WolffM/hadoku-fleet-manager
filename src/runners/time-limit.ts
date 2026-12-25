/**
 * TIME LIMIT: a placement onto a claw where the job is expected to run past its
 * own `timeout-minutes` (fleet-manager#77). The slow-tier hold trades a wait
 * for a slow run; past the limit there is no run to trade for, only a kill.
 *
 * SHADOW ({@link TIME_LIMIT_ENFORCED}): recorded on the decision and logged,
 * refused by nothing.
 *
 * Both halves are read, not fitted. The limit is the workflow file's
 * (`job-time-limits.ts`); the expected time is the speed model's, with a
 * thin-history claw rated by its benchmark (`speed-benchmark.ts`). Replayed
 * 2026-12-11..25, each day judged on the days before it: of 4,984 claw runs it
 * notes two, claw-5's dataplatform pytest (134% of its limit) and hadoku-task
 * e2e (157%), and those are the only two that were cut off. The nearest run
 * that finished was expected at 94%.
 */
import { stateDir, logger } from '../host.js';
import { subCadence } from '../lib/every.js';
import { readJobTimeLimits, timeLimitSec, type JobTimeLimits } from '../job-time-limits.js';
import type { TimeLimitNote } from './decision-log-types.js';
import type { SpeedModel } from './speed-tier.js';

/** Flipping this needs a week of notes read against how each noted job ended. */
export const TIME_LIMIT_ENFORCED = false;
const REREAD_MS = 10 * 60 * 1000;
const CADENCE = 'time-limit:limits';

let cached: JobTimeLimits | null = null;

/** The recorded limits, re-read every ten minutes. Null: nothing to judge by, and why is logged. */
export function getTimeLimits(nowMs: number): JobTimeLimits | null {
	if (!subCadence(CADENCE, REREAD_MS, nowMs)) return cached;
	const read = readJobTimeLimits(stateDir());
	if (!read.ok) logger.warn(`[time-limit] could not read the job limits: ${read.reason}`);
	cached = read.ok ? read.doc : null;
	return cached;
}

/** PURE. The note for placing this job on `node`, or null when it fits or cannot be judged. */
export function timeLimitNote(
	limits: JobTimeLimits,
	model: SpeedModel,
	node: string,
	repo: string,
	jobName: string
): TimeLimitNote | null {
	const limitSec = timeLimitSec(limits, repo, jobName);
	const expected = limitSec === null ? null : (model.expectedRunSec?.(node, repo, jobName) ?? null);
	if (limitSec === null || expected === null || expected < limitSec) return null;
	const expectedSec = Math.round(expected);
	return {
		enforced: TIME_LIMIT_ENFORCED,
		expectedSec,
		limitSec,
		why: `${repo} ${jobName} on ${node}: expected ~${expectedSec}s, its time limit is ${limitSec}s`,
	};
}
