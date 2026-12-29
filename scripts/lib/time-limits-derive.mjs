/**
 * Each job's own `timeout-minutes`, read out of workflow text. PURE: `fleet
 * reconcile` hands it the bodies it already holds and records the answer
 * (src/job-time-limits.ts) for the dispatcher's time-limit check.
 */
import { splitJobs } from './demand-derive.mjs';
import { stripYamlComments } from './yaml-comments.mjs';

const TIME_LIMIT = /^ {4}timeout-minutes:[ \t]*['"]?(\d+(?:\.\d+)?)['"]?[ \t]*$/m;
const LOCAL_WORKFLOW = /^ {4}uses:[ \t]*['"]?\.\/\.github\/workflows\/([\w.-]+)/m;
/** A step posting the job's tests to the fleet test store (hadoku-actions report-tests). */
const REPORTS_TESTS = /^ +(?:- )?uses:[ \t]*['"]?WolffM\/hadoku-actions\/report-tests@/m;

/** A regular expression source for every name GitHub may display for this job. */
function namePattern(jobId, jobText) {
	const m = /^ {4}name:[ \t]*(.*)$/m.exec(jobText);
	const name = (m?.[1].trim() || jobId).replace(/^(['"])([\s\S]*)\1$/, '$2');
	const source = name
		.split(/\$\{\{.*?\}\}/)
		.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
		.join('.+');
	// A matrix job whose name has no expression gets ` (values)` added.
	return /^ {4}strategy:/m.test(jobText) && !name.includes('${{')
		? `${source}(?: \\(.+\\))?`
		: source;
}

/**
 * Every job's own `timeout-minutes` in one repo's workflow files:
 * `[{ name, minutes, reportsTests? }]`, `name` a pattern for the displayed job
 * name. `reportsTests` marks a job that posts its tests to the fleet test
 * store, the only kind whose burn-in run on the slow tier earns anything
 * (src/runners/burn-in-slow.ts). A job
 * without one, or with an expression, is left out. A job that calls a workflow
 * in the same repo is displayed as `caller / callee` and has the callee's.
 *
 * @param {{ name: string, text: string | null }[]} files
 */
export function deriveTimeLimits(files) {
	const byFile = new Map(
		files
			.filter((f) => typeof f.text === 'string')
			.map((f) => [f.name, splitJobs(stripYamlComments(f.text))])
	);
	const limitsOf = (jobs) =>
		jobs.flatMap((j) => {
			const m = TIME_LIMIT.exec(j.text);
			if (!m) return [];
			const limit = { name: namePattern(j.id, j.text), minutes: Number(m[1]) };
			return [REPORTS_TESTS.test(j.text) ? { ...limit, reportsTests: true } : limit];
		});
	return [...byFile.values()].flatMap((jobs) => [
		...limitsOf(jobs),
		...jobs.flatMap((j) => {
			const callee = byFile.get(LOCAL_WORKFLOW.exec(j.text)?.[1]);
			const caller = namePattern(j.id, j.text);
			return callee ? limitsOf(callee).map((l) => ({ ...l, name: `${caller} / ${l.name}` })) : [];
		}),
	]);
}
