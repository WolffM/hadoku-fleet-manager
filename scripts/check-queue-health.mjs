#!/usr/bin/env node
/**
 * check-queue-health — is the fleet actually SERVING work?
 *
 * THE ONE QUESTION NO OTHER GATE ASKS
 * -----------------------------------
 * Every gate this fleet owns checks a DECLARATION or a MECHANISM. `slice`
 * checks a ceiling matches the manifest. `label-floor` checks a label has an
 * offerer. `capabilities` checks a node can do what it claims. `reconcile`
 * checks registrations match desired state. All of them can be green while no
 * job is moving — and on 2026-09-01 all of them WERE: thirteen jobs sat queued
 * 11-19 minutes across nine repos while the full sweep passed and the census
 * read `claws_online=4`. Both numbers were true. Neither was the question.
 *
 * So this reads the only thing that cannot be green while CI is broken: the age
 * of what is waiting. It touches no census, no label state, no capacity count
 * and no manifest arithmetic — the manifest is read for one fact, which node is
 * the backstop (see isSaturated). If the fleet is serving work this passes, however
 * wrong every other number is; if it is not, this fails, however right they are.
 *
 * WHY IT GOES RED BEFORE THE ALERTER DOES
 * ---------------------------------------
 * `QUEUED_WARN_MINUTES` is 10, and the external alerter pages there. Ten minutes
 * is the right threshold for waking someone up and the wrong one for a gate: by
 * then the queue has already built. The fleet's MEASURED queue p95 is 161 s
 * (queue-discovery.ts), and the worst legitimate JIT serve is MIN_QUEUED_MS 90 s
 * plus a 60 s fast-loop tick plus a ~9 s mint, so ~160 s. FAIL_SECONDS is 300 — a
 * little under twice the measured p95, comfortably above a legitimate slow
 * serve, and half the alerter's threshold. A run older than that is not waiting
 * for capacity in any normal sense.
 *
 * STUCK IS NOT SLOW, AND COUNTING IT AS SLOW MAKES THIS GATE USELESS
 * -----------------------------------------------------------------
 * Two runs on this fleet have been queued since 2026-08-18 — a deleted branch,
 * a label nothing carries, a cancelled dependency. Nothing will ever pick them
 * up. Folding them into a p95 pins this gate red forever, and a gate that is
 * always red is one nobody reads, which is how the 2026-09-01 outage went ten
 * minutes without anyone looking at a sweep. They are reported SEPARATELY,
 * using the same one-hour boundary `MAX_QUEUED_MS` already draws for the
 * dispatcher, so the two agree on what "stuck" means.
 *
 * IT ALSO LISTS `pending`, WHICH THE DISPATCHER DOES NOT
 * ------------------------------------------------------
 * A run can wait for a runner while GitHub lists it `pending` rather than
 * `queued`, and then nothing mints for it (fleet-manager#6). Only this gate
 * reads that listing. It is one more call per repo per sweep, plus a jobs read
 * for each pending run past the floor; the dispatcher's cadence is untouched.
 * See summarisePending for how a run held by its concurrency group is told
 * apart.
 *
 * IT ALSO READS THE UNFILTERED LISTING, BECAUSE THE FILTERS CAN LIE
 * -----------------------------------------------------------------
 * GitHub's `?status=` listings have left a genuinely queued run out for hours
 * (hadoku-tenhands 42971351168, 11.3 h on 2026-11-11, while this gate said
 * `waiting=0`). One more call per repo reads `/actions/runs` unfiltered and
 * reports what the filters missed as `unlisted` — see summariseUnlisted. It is
 * read LAST, so a rate limit it hits cannot cost the verdict any read.
 *
 * `--json` for the cron; stdout stays parseable and the exit code carries the
 * finding, per scripts/lib/json-contract.mjs.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import process from 'node:process';

import { manifest as manifestFile, stateDir } from '../dist/lib/fleet-paths.js';
import {
	summariseQueue,
	summarisePending,
	summariseUnlisted,
	queueFindings,
	readQueuedWithRetry,
	isSaturated,
	visibleRunningJobs,
	wedgedClaws,
	queuedSinceOf,
	groupHeldJobs,
	FAIL_SECONDS,
} from './lib/queue-health.mjs';
import { MAX_QUEUED_MS } from '../dist/lib/queue-thresholds.js';
import { backstopNodeNames } from '../dist/lib/node-role.js';
import { nodeOf } from '../dist/runners/census.js';
import { readJobQueued } from '../dist/runners/job-queued-log.js';
import { loadManifest } from './lib/fleet-exec.mjs';
import { carryHolds, drainHoldContext, describeDrainHold } from './lib/queue-drain-hold.mjs';
import { createEmitter } from './lib/emit.mjs';
import { readRunsOnce, readUnfilteredOnce } from './lib/queue-run-reads.mjs';
import { describeUnplaceable, markUnplaceable } from './lib/queue-unplaceable.mjs';
import { markAdmissionFull } from './lib/queue-admission-full.mjs';
import { isRateLimitFailure } from './lib/gh-reserve.mjs';

const JSON_OUT = process.argv.includes('--json');
// One stdout discipline, shared — see lib/emit.mjs. `emit` is the ONLY write
// to stdout below, which is what makes "print before the JSON" unreachable
// rather than merely absent.
const emitter = createEmitter({ json: JSON_OUT });
const log = emitter.log;

const READ_TIMEOUT_MS = 20_000;
/** Long enough for a blip to pass, short enough to be invisible at a 0.13% rate. */
const RETRY_DELAY_MS = 1_000;

/** Synchronous sleep. The sweep is serial and sync; a promise cannot help here. */
function sleepSync(ms) {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Once ANY read this sweep is confirmed to be GitHub's PRIMARY rate limit,
 * every further read is skipped rather than retried or re-attempted.
 *
 * The PRIMARY run/pending listing path was already reporting this correctly
 * as could-not-look, with the reason (see `isRateLimitFailure`'s doc for the
 * 11 real 2026-11-01..11-08 examples) — this is an EFFICIENCY fix, not a
 * correctness one for that path. A spent hourly budget is one fact about the
 * TOKEN, not a fault in the next repo or run — `src/lib/github-client-blackout.ts`
 * already suppresses runner-health's fetch-based calls on exactly this basis.
 * This sweep shells out to `gh` directly and does not share that module's
 * in-memory state (it is a fresh process every run), so it keeps its own
 * sweep-scoped flag: cheap, and it only needs to last one sweep. Without it,
 * every OTHER repo's listings this sweep, plus one jobs/runners read per old
 * run, would retry into the same wall for the rest of the sweep — burning
 * wall clock and the budget's own recovery window on calls that cannot come
 * out differently before the reset. The 2026-11-01 incident alone would have
 * cost up to 33 repos x 2 attempts of wasted retries past the first.
 */
let budgetSpentReason = null;

/**
 * Run one retried read, honouring (and arming) the sweep-wide budget guard
 * above. `label` names what was skipped, so a repo or run that never got a
 * real attempt still says why in its own reason text.
 */
function guardedRead(repo, label, readOnce) {
	if (budgetSpentReason) {
		return {
			ok: false,
			reason:
				`GitHub's primary rate limit was already spent this sweep (${budgetSpentReason}) — ` +
				`${label} not attempted`,
		};
	}
	const read = readQueuedWithRetry(repo, readOnce, {
		sleep: () => sleepSync(RETRY_DELAY_MS),
		timeoutMs: READ_TIMEOUT_MS,
	});
	if (!read.ok && isRateLimitFailure(read.reason)) budgetSpentReason = read.reason;
	return read;
}

/**
 * One repo's runs in one status, `queued` or `pending`.
 *
 * `{ ok: false, reason }` = COULD NOT LOOK, which is never a pass.
 */
function runsIn(repo, status) {
	return guardedRead(repo, `${status} listing`, (r) => readRunsOnce(r, status, READ_TIMEOUT_MS));
}

let roster = [];
try {
	roster = JSON.parse(readFileSync(manifestFile('fleet-runner-coverage.json'), 'utf8')).repos ?? [];
} catch (err) {
	// A roster we cannot read is not an empty fleet. Reported as a failure rather
	// than scanned as zero repos — "I could not look" must never render as
	// "nothing is wrong".
	const msg = `cannot read the coverage roster: ${err.message}`;
	if (JSON_OUT) emitter.emit({ ok: false, error: msg });
	else console.error(`✗ ${msg}`);
	process.exit(1);
}
if (!roster.length) {
	const msg = 'the coverage roster is EMPTY. A fleet of zero repos is not a pass.';
	if (JSON_OUT) emitter.emit({ ok: false, error: msg });
	else console.error(`✗ ${msg}`);
	process.exit(1);
}

/**
 * One jobs read, unretried — `readJobs` below is the retried, classified
 * caller. Throws on any `gh`/parse failure; `guardedRead` turns that into a
 * reason via the same `describeReadFailure` every other read in this gate
 * uses, rather than the bare `err.message.split('\n')[0]` this used to log,
 * which for `execFileSync` is literally the string `"Command failed: gh api
 * ..."` — the actual reason (`err.stderr`) is the NEXT line of `message`, and
 * that single `.split('\n')[0]` threw it away before anything could ever see
 * "rate limit" in it. LATENT, not observed: nothing in the logs shows this
 * read ever actually hit a rate limit (see `isRateLimitFailure`'s doc) — this
 * closes the gap before the day it does (wave gates1, 2026-11-08).
 */
// WHEN EACH JOB WAS QUEUED, by its webhook delivery (queuedSinceOf in
// lib/queue-health.mjs). Read once per sweep. A missing directory, torn line or
// unreadable day file only removes credit, never adds it, so each is logged and
// the sweep goes on measuring from `created_at`.
const queuedLog = readJobQueued(Date.now(), stateDir());
if (!queuedLog.present)
	log('  no queued-delivery record yet — every job is aged from its creation');
if (queuedLog.torn) log(`  queued-delivery record: ${queuedLog.torn} unparseable line(s) skipped`);
for (const u of queuedLog.unreadable) log(`  queued-delivery record unreadable: ${u}`);
/** Job id → {repo, heldSec}: jobs aged from their delivery, not their creation. */
const heldJobs = new Map();

function readJobsOnce(repo, id) {
	const out = execFileSync(
		'gh',
		[
			'api',
			`repos/${repo}/actions/runs/${id}/jobs?per_page=100`,
			'-q',
			'{total: .total_count, ' +
				'queued: [.jobs[] | select(.status == "queued") | {id, name, labels, created_at}], ' +
				'running: ([.jobs[] | select(.status == "in_progress" or .status == "completed")] | length), ' +
				'inProgress: [.jobs[] | select(.status == "in_progress") | ' +
				'{runner: .runner_name, name, startedAt: .started_at}]}',
		],
		{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: READ_TIMEOUT_MS }
	);
	const doc = JSON.parse(out);
	const n = Number(doc.total);
	const queued = Array.isArray(doc.queued) ? doc.queued : undefined;
	const { since: firstQueued, held } = queuedSinceOf(queued, queuedLog.queuedAt);
	for (const h of held) heldJobs.set(h.id, { repo, run: id, heldSec: h.heldSec });
	return {
		jobless: Number.isFinite(n) ? n === 0 : undefined,
		queuedJobs: queued,
		started: queued !== undefined && queued.length === 0 && Number(doc.running) > 0,
		queuedSince: firstQueued,
		runningJobs: Array.isArray(doc.inProgress) ? doc.inProgress : undefined,
	};
}

/**
 * One jobs read per old run, for both questions asked of it: did GitHub ever
 * expand it into jobs (`jobless` — `true` only when the endpoint ANSWERED zero,
 * see summariseQueue's `unscheduled`), and what do its QUEUED jobs want
 * (`queuedJobs`, for isSaturated). `undefined` for either is "could not read",
 * and both callers treat that in the strict direction — fleet work, not
 * saturated. The same read answers `started` (no job queued, one past it) and
 * `queuedSince` (the earliest queued job's creation) — see summariseQueue.
 *
 * A RATE-LIMITED READ IS COULD-NOT-LOOK, not that strict default. Without this
 * run's jobs we do not know whether it is stuck, already started, or never
 * scheduled — defaulting it into `stranded` would state a certainty ("the
 * fleet stopped serving work") the read never earned. Any OTHER failure (a
 * blip, a one-off timeout) keeps the original soft default: it is low-risk for
 * a single run and does not warrant failing the whole sweep over it.
 */
function readJobs(repo, id) {
	const read = guardedRead(repo, `jobs for run ${id}`, () => readJobsOnce(repo, id));
	if (read.ok) return read.created;
	if (isRateLimitFailure(read.reason)) {
		unreadable.push({ repo, reason: `jobs for run ${id}: ${read.reason}` });
	} else {
		log(`  could not read jobs for ${repo} run ${id}: ${read.reason} — counted as fleet work`);
	}
	return {
		jobless: undefined,
		queuedJobs: undefined,
		started: false,
		queuedSince: undefined,
		runningJobs: undefined,
		unreadWhy: read.reason,
	};
}

/** One runners read, unretried — see readJobsOnce for why this is split out
 *  (the same `describeReadFailure` reason quality, via `guardedRead`). */
function readRunnersOnce(repo) {
	const out = execFileSync(
		'gh',
		[
			'api',
			`repos/${repo}/actions/runners?per_page=100`,
			'-q',
			'[.runners[] | {name, status, busy, labels: [.labels[].name]}]',
		],
		{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: READ_TIMEOUT_MS }
	);
	return JSON.parse(out);
}

/** The repo's runner listing as GitHub reports it, once per repo per sweep;
 *  `undefined` when unreadable, which isSaturated reads as "not saturated".
 *  A RATE-LIMITED read is could-not-look instead (see readJobs) — isSaturated
 *  only ever EXCLUDES a run from the percentile, so "not saturated" by itself
 *  is harmless, but it is the same strict-direction question as readJobs and
 *  gets the same answer for the same reason. */
const runnersByRepo = new Map();
function repoRunners(repo) {
	if (runnersByRepo.has(repo)) return runnersByRepo.get(repo);
	const read = guardedRead(repo, 'runners listing', () => readRunnersOnce(repo));
	let runners;
	if (read.ok) {
		runners = read.created;
	} else if (isRateLimitFailure(read.reason)) {
		unreadable.push({ repo, reason: `runners: ${read.reason}` });
		runners = undefined;
	} else {
		log(`  could not read runners for ${repo}: ${read.reason} — not called saturated`);
		runners = undefined;
	}
	runnersByRepo.set(repo, runners);
	return runners;
}

/** The repo's in-progress runs, ids only, unretried. */
function readRunningJobsOnce(repo) {
	const runs = execFileSync(
		'gh',
		[
			'api',
			`repos/${repo}/actions/runs?status=in_progress&per_page=30`,
			'-q',
			'.workflow_runs[].id',
		],
		{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: READ_TIMEOUT_MS }
	)
		.split('\n')
		.map((x) => x.trim())
		.filter(Boolean);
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
			{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: READ_TIMEOUT_MS }
		);
		jobs.push(...JSON.parse(out));
	}
	return jobs;
}

/**
 * The repo's in-progress jobs and the runner each is on, once per repo per
 * sweep and only for a repo with a SATURATED run past the stuck ceiling — the
 * one case where it decides between capacity and a wedged pool (wedgedClaws).
 * `undefined` when unreadable, which wedgedClaws reads as wedged: the run
 * stays `stranded`, the strict direction.
 */
const runningByRepo = new Map();
function repoRunningJobs(repo) {
	if (runningByRepo.has(repo)) return runningByRepo.get(repo);
	const read = guardedRead(repo, 'in-progress jobs', () => readRunningJobsOnce(repo));
	let jobs;
	if (read.ok) {
		jobs = read.created;
	} else {
		if (isRateLimitFailure(read.reason)) {
			unreadable.push({ repo, reason: `in-progress jobs: ${read.reason}` });
		} else {
			log(`  could not read in-progress jobs for ${repo}: ${read.reason} — counted as wedged`);
		}
		jobs = undefined;
	}
	runningByRepo.set(repo, jobs);
	return jobs;
}

/**
 * Which registrations belong to a BACKSTOP node — see isSaturated for why an
 * idle one does not break saturation. Read from the manifest's roles, the one
 * answer to "is this node the backstop". A manifest that cannot be read exempts
 * NOTHING: the strict direction, in which an idle hokon still reads as a stall.
 */
let isBackstop = () => false;
try {
	const manifest = loadManifest();
	const machines = Object.keys(manifest.machines ?? {});
	const backstops = backstopNodeNames(manifest);
	isBackstop = (name) => backstops.has(nodeOf(String(name ?? ''), machines));
} catch (err) {
	log(`  could not read the fleet manifest: ${err.message} — no runner is treated as a backstop`);
}

const runs = [];
const pendingRuns = [];
const unreadable = [];

for (const repo of roster) {
	const read = runsIn(repo, 'queued');
	if (!read.ok) {
		unreadable.push({ repo, reason: read.reason });
		continue;
	}
	for (const line of read.created) {
		const [id, createdAt] = line.split(' ');
		runs.push({ repo, id, createdAt });
	}
	const pending = runsIn(repo, 'pending');
	if (!pending.ok) {
		unreadable.push({ repo, reason: `pending listing: ${pending.reason}` });
	} else {
		for (const line of pending.created) {
			const [id, createdAt, workflowId, branch] = line.split(' ');
			pendingRuns.push({ repo, id, createdAt, workflowId, branch });
		}
	}
}

// Only a run old enough to move the verdict costs a jobs read: one call per
// run past the floor, none on a healthy fleet.
const sweptAt = Date.now();
// A run every carrier of which is under a dated drain is HELD, not stranded (#186).
const drainHold = drainHoldContext(log, sweptAt);
for (const r of runs) {
	const ageSec = (sweptAt - Date.parse(r.createdAt)) / 1000;
	if (ageSec > FAIL_SECONDS) {
		const jobs = readJobs(r.repo, r.id);
		r.jobless = jobs.jobless;
		r.started = jobs.started;
		r.queuedSince = jobs.queuedSince;
		r.queuedJobs = jobs.queuedJobs;
		r.runningJobs = jobs.runningJobs;
		r.jobsUnread = jobs.unreadWhy;
		r.saturated = isSaturated(jobs.queuedJobs, repoRunners(r.repo), { isBackstop });
		r.drainHeld = drainHold.holdOf(r.repo, jobs.queuedJobs);
	}
}
// A run once held is aged from the hold's end, not its creation (#188).
carryHolds(runs, { unread: unreadable, log, nowMs: sweptAt });
// Under the ceiling, a run the dispatcher refused on a full fleet is saturated
// too (#214): on the JIT fleet no registration exists for isSaturated to read.
markAdmissionFull(
	runs.filter(
		(r) =>
			r.queuedJobs &&
			!r.saturated &&
			!r.drainHeld &&
			sweptAt - Date.parse(r.createdAt) <= MAX_QUEUED_MS
	),
	{ stateDir: stateDir(), log, nowMs: sweptAt }
);
// WHY A RUN PAST THE FLOOR STAYS IN THE P95 (#214). On 2026-12-06 the gate
// paged for runs a replay called saturated, and nothing it kept said which
// condition the live sweep saw fail. Each such run now carries the reason into
// `--json` and into the p95 finding, which is what the alert record keeps.
for (const r of runs) {
	if (r.saturated || r.admissionFull || r.drainHeld || r.started || r.jobless) continue;
	if (sweptAt - Date.parse(r.createdAt) <= FAIL_SECONDS * 1000) continue;
	if (r.jobsUnread) r.why = `its jobs could not be read: ${r.jobsUnread}`;
	else if (!r.queuedJobs?.length) r.why = "GitHub's jobs read lists no queued job in it";
	else r.why = r.notFullWhy ?? 'not judged against the decision log';
}
// Past the stuck ceiling, busy is capacity only if the pool is turning over
// (fleet-manager#75); that costs one more read per such repo. A separate pass
// so every queued run's own running jobs are in hand first: GitHub lists a
// part-running run as `queued`, and the in-progress listing never shows it.
for (const r of runs) {
	const ageSec = (sweptAt - Date.parse(r.createdAt)) / 1000;
	if (r.saturated && !r.started && ageSec * 1000 > MAX_QUEUED_MS) {
		const ownRuns = runs.filter((o) => o.repo === r.repo).map((o) => o.runningJobs);
		r.wedged = wedgedClaws(
			r.queuedJobs,
			repoRunners(r.repo),
			visibleRunningJobs(repoRunningJobs(r.repo), ownRuns),
			{ isBackstop, nowMs: sweptAt }
		);
	}
}
// A past-ceiling run the dispatcher refused on every node while placing
// others is unplaceable, not stranded (#197): the decision log says which.
markUnplaceable(
	runs.filter((r) => !r.started && !r.jobless && sweptAt - Date.parse(r.createdAt) > MAX_QUEUED_MS),
	{ stateDir: stateDir(), log, nowMs: sweptAt }
);
// THE HOLDER OF A JOB-LEVEL GROUP (groupHeldJobs in lib/queue-health.mjs):
// per workflow + branch, the names of jobs running, or queued with a delivery,
// in its live runs. One runs listing plus one jobs read per live run, cached
// for the sweep; reached only for a pending run past the floor with queued
// jobs that have no delivery. Unreadable is `undefined`: not held.
const holders = new Map();
const groupHeldLog = [];
function readHoldersOnce(repo, workflowId, branch) {
	const ids = execFileSync(
		'gh',
		[
			'api',
			`repos/${repo}/actions/workflows/${workflowId}/runs?branch=${encodeURIComponent(branch)}&status=in_progress&per_page=20`,
			'-q',
			'.workflow_runs[].id',
		],
		{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: READ_TIMEOUT_MS }
	)
		.split('\n')
		.map((x) => x.trim())
		.filter(Boolean);
	const byRun = new Map();
	for (const id of ids) {
		const jobs = JSON.parse(
			execFileSync(
				'gh',
				[
					'api',
					`repos/${repo}/actions/runs/${id}/jobs?per_page=100`,
					'-q',
					'[.jobs[] | select(.status == "in_progress" or .status == "queued") | {id, name, status}]',
				],
				{ encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: READ_TIMEOUT_MS }
			)
		);
		const names = new Set(
			jobs
				.filter((j) => j.status === 'in_progress' || queuedLog.queuedAt?.get(j.id) !== undefined)
				.map((j) => j.name)
		);
		byRun.set(id, names);
	}
	return byRun;
}
function holderLive(r, name) {
	const key = `${r.repo}|${r.workflowId}|${r.branch}`;
	if (!holders.has(key)) {
		const read = guardedRead(r.repo, `live runs of workflow ${r.workflowId} on ${r.branch}`, () =>
			readHoldersOnce(r.repo, r.workflowId, r.branch)
		);
		if (!read.ok)
			log(`  could not read the group holder for ${r.repo} run ${r.id}: ${read.reason}`);
		holders.set(key, read.ok ? read.created : null);
	}
	const byRun = holders.get(key);
	if (!byRun) return undefined;
	for (const [id, names] of byRun) if (id !== String(r.id) && names.has(name)) return true;
	return false;
}

// The same floor for pending runs: a run held by its concurrency group is
// usually well under it, so a healthy fleet pays nothing here either.
for (const r of pendingRuns) {
	if ((sweptAt - Date.parse(r.createdAt)) / 1000 > FAIL_SECONDS) {
		const jobs = readJobs(r.repo, r.id);
		r.jobless = jobs.jobless;
		r.started = jobs.started;
		r.queuedSince = jobs.queuedSince;
		const queued = jobs.queuedJobs ?? [];
		if (!queued.length || !r.workflowId || !r.branch || r.branch === 'null') continue;
		const groupHeld = groupHeldJobs(queued, {
			present: queuedLog.present,
			queuedAt: queuedLog.queuedAt,
			holderOf: (name) => holderLive(r, name),
		});
		if (!groupHeld.size) continue;
		for (const id of groupHeld) groupHeldLog.push({ repo: r.repo, run: r.id, job: id });
		const rest = queued.filter((j) => !groupHeld.has(j.id));
		if (!rest.length) r.groupHeld = true;
		else r.queuedSince = queuedSinceOf(rest, queuedLog.queuedAt).since ?? r.queuedSince;
	}
}

// THE UNFILTERED READ, LAST (see the header). A repo it cannot read is logged,
// never `unreadable`: while `unlisted` is advisory, its own read failing must
// not move the verdict either.
const unfiltered = [];
for (const repo of roster) {
	const read = guardedRead(repo, 'unfiltered listing', () =>
		readUnfilteredOnce(repo, READ_TIMEOUT_MS)
	);
	if (read.ok) unfiltered.push(...read.created);
	else
		log(
			`  could not read the unfiltered listing for ${repo}: ${read.reason} — unlisted not checked`
		);
}

// ONE CLOCK FOR THE VERDICT: `sweptAt`, read the moment the filtered listings
// finished, which is when the queue was last observed.
//
// It used to be a clock read HERE, after the jobs reads and the unfiltered
// listing, 20 to 60 s later. That made two clocks disagree. Which runs got a
// jobs read (and with it every exemption: saturated, admission-full, drain
// hold, started, jobless) was decided at `sweptAt`; the p95 aged them at the
// later clock. A run that crossed the floor in between was never examined and
// still counted: measured on 2026-12-06, the listings ended 23.4 s into a
// 58.5 s sweep, and 7 of that day's 8 p95 pages (312-352 s, sweeps of 54-107
// s) were runs inside that window, refused on a full fleet (fleet-manager#214).
//
// It still cannot be negative. Every listed run was created before the listing
// that returned it, and that listing ended before `sweptAt`. (A clock read
// before the listings could: `p50=-9s` against `oldest=15s` on 2026-09-07.)
// Ages are as of the last look, not inflated by the reads after it.
const now = sweptAt;

// The verdict is lib/queue-health.mjs's, so the rule that decides an outage is
// the one the tests beside it exercise — not a second copy living here.
const q = summariseQueue(runs, { stuckMs: MAX_QUEUED_MS, nowMs: now });
const { waiting, stuck, stranded, zombie, unscheduled, saturated, started, busyPool } = q;
const { drainHeld, unplaceable } = q;
const { held, invisible } = summarisePending(pendingRuns, { nowMs: now });
// The unfiltered listing was read after `sweptAt`, so its runs are aged on
// their own clock: after that read, which no run it returned can postdate.
const unlisted = summariseUnlisted(
	unfiltered,
	[...runs, ...pendingRuns].map((r) => r.id),
	{ nowMs: Date.now() }
);
const summary = {
	queued: q.queued,
	p50: q.p50,
	p95: q.p95,
	oldest: q.oldest,
	// `stuck` stays WHOLE and keeps its name: mgmt-api's queue-health-check reads
	// it, and renaming a field under the --json contract is a cross-repo change.
	// The split is additive beside it.
	stuck: stuck.length,
	stranded: stranded.length,
	unplaceable: unplaceable.length,
	zombie: zombie.length,
	unscheduled: unscheduled.length,
	saturated: saturated.length,
	busyPool: busyPool.length,
	drainHeld: drainHeld.length,
	started: started.length,
	held: held.length,
	groupHeld: groupHeldLog.length,
	invisible: invisible.length,
	unlisted: unlisted.length,
	unreadable: unreadable.length,
	failSeconds: FAIL_SECONDS,
};

log(`Queue health across ${roster.length} covered repo(s)`);
log(
	`  waiting=${summary.queued}  p50=${summary.p50}s  p95=${summary.p95}s  ` +
		`oldest=${summary.oldest}s  (fail above ${FAIL_SECONDS}s)`
);
if (stranded.length) {
	log(
		`  stranded=${stranded.length} (past the stuck ceiling but far too new to be zombies — ` +
			`the fleet stopped serving)`
	);
	for (const s of stranded.slice(0, 5)) {
		log(
			`    ${s.repo}  ${Math.round(s.ageSec / 60)}m` +
				(s.wedged?.length ? `  wedged: ${s.wedged.join('; ')}` : '')
		);
	}
}
describeUnplaceable(unplaceable, log);
if (busyPool.length) {
	log(
		`  busyPool=${busyPool.length} (past the stuck ceiling, but every claw they wait on is busy ` +
			'running a job younger than its timeout — capacity, not an outage; not a finding)'
	);
	for (const s of busyPool.slice(0, 5)) log(`    ${s.repo}  ${Math.round(s.ageSec / 60)}m`);
}
if (drainHeld.length) {
	log(
		`  drainHeld=${drainHeld.length} (every node that could take them is under a drain that ` +
			'ends by itself — waiting on that drain, not on the fleet; not a finding until it ends)'
	);
	for (const h of drainHeld.slice(0, 5)) log(`    ${describeDrainHold(h)}`);
}
if (zombie.length) {
	log(`  zombie=${zombie.length} (queued over a day — cannot be cancelled, cleared by hand)`);
	for (const s of zombie.slice(0, 5)) {
		log(`    ${s.repo}  ${Math.round(s.ageSec / 3600)}h`);
	}
	// SAY WHAT IS NOT SHOWN. The count above is honest, which is exactly what
	// makes a truncated list convincing: on 2026-09-07 the outage debris was
	// sized off these five lines and reported as four stranded runs when there
	// were six — the two that mattered were the ones past the cut. An
	// incompleteness that is invisible at the point of reading is the same defect
	// as an unreported failure.
	if (stuck.length > 5) {
		log(`    … and ${stuck.length - 5} more not shown — use --json for the full list`);
	}
}

if (unscheduled.length) {
	log(
		`  unscheduled=${unscheduled.length} (queued with ZERO jobs — GitHub never scheduled them; ` +
			`not fleet work, paged by runner-health)`
	);
	for (const s of unscheduled.slice(0, 5)) log(`    ${s.repo}  ${Math.round(s.ageSec / 60)}m`);
}

if (started.length) {
	log(
		`  started=${started.length} (listed queued, but every job is past queued and one has ` +
			'started — the run status lags its jobs; not waiting, not counted)'
	);
	for (const s of started.slice(0, 5)) log(`    ${s.repo}  ${s.ageSec}s`);
}
if (saturated.length) {
	log(
		`  saturated=${saturated.length} (every runner that could take them is busy — capacity, ` +
			`not a stall; out of the p95, and busyPool past the stuck ceiling unless a claw is wedged)`
	);
	for (const s of saturated.slice(0, 5))
		log(`    ${s.repo}  ${s.ageSec}s` + (s.via ? `  dispatcher: ${s.refusals}` : ''));
}

if (invisible.length) {
	log(
		`  invisible=${invisible.length} (listed pending with jobs waiting for a runner past ` +
			"the dispatcher's pending pass, so minting did not help these)"
	);
	for (const s of invisible.slice(0, 5)) log(`    ${s.repo}  run ${s.id}  ${s.ageSec}s`);
}
if (unlisted.length) {
	log(
		`  unlisted=${unlisted.length} (queued or pending in the unfiltered listing, missing from ` +
			"GitHub's ?status= listings — advisory until its false-positive rate is known)"
	);
	for (const s of unlisted.slice(0, 5))
		log(`    ${s.repo}  run ${s.id}  ${s.status}  ${s.ageSec}s`);
}
if (held.length) {
	log(
		`  held=${held.length} (pending with no jobs — waiting on their own concurrency group, ` +
			'not on the fleet; not counted)'
	);
	for (const s of held.slice(0, 5))
		log(`    ${s.repo}  ${s.ageSec}s${s.why ? `  (${s.why})` : ''}`);
}
if (groupHeldLog.length) {
	log(
		`  groupHeld=${groupHeldLog.length} queued job(s) with no queued delivery while a same-name ` +
			'job of another run of their workflow and branch holds the group; not counted'
	);
	for (const g of groupHeldLog.slice(0, 5)) log(`    ${g.repo}  run ${g.run}  job ${g.job}`);
}

const heldFirst = [...heldJobs].map(([job, h]) => ({ job, ...h }));
heldFirst.sort((a, b) => b.heldSec - a.heldSec);
if (heldFirst.length) {
	log(
		`  heldFirst=${heldFirst.length} (job(s) a concurrency group held before GitHub queued ` +
			'them; aged from the queued delivery, not from creation)'
	);
	for (const h of heldFirst.slice(0, 5))
		log(`    ${h.repo}  run ${h.run}  job ${h.job}  held ${h.heldSec}s`);
}

const findings = queueFindings({ ...q, invisible }, unreadable, FAIL_SECONDS);

if (JSON_OUT) {
	emitter.emit({
		ok: findings.length === 0,
		...summary,
		findings,
		waiting: waiting.slice(0, 20),
		// The stuck LIST, not just `summary.stuck`'s count. The human output
		// truncates at five and now says so, and it points here for the rest — a
		// pointer to a field that did not exist would be the same defect one
		// level down. Additive, so every existing consumer of this contract is
		// unaffected.
		// `saturated` (#75): the run waits behind claws all busy running live jobs.
		stuckRuns: stuck.map((r) => ({
			repo: r.repo,
			ageSec: r.ageSec,
			saturated: busyPool.includes(r),
		})),
		busyPoolRuns: busyPool,
		// Additive (#197): refused on every node while the dispatcher placed others.
		unplaceableRuns: unplaceable,
		// Additive (#186): held by a dated drain on every node that could take them.
		drainHeldRuns: drainHeld,
		// Additive: runs GitHub never expanded into jobs. Reported, never a finding.
		unscheduledRuns: unscheduled,
		saturatedRuns: saturated,
		startedRuns: started,
		// Additive (#6): pending runs past the floor, split by whether they have jobs.
		invisibleRuns: invisible,
		heldRuns: held,
		// Additive: runs the ?status= filters missed. Advisory — never a finding yet.
		unlistedRuns: unlisted,
		// Additive: jobs aged from their queued delivery because a concurrency
		// group held them first. Reported, never a finding.
		heldFirstJobs: heldFirst,
		// NAMES ONLY, exactly as before. This field has been a string[] for every
		// consumer that has ever parsed it, and widening it to objects under the
		// --json contract would be a cross-repo change for a diagnostic. The
		// reasons go in `unreadableDetail` beside it, and into the findings text,
		// which is what actually reaches an operator.
		unreadable: unreadable.map((u) => u.repo),
		unreadableDetail: unreadable,
	});
} else if (findings.length) {
	console.error('');
	for (const f of findings) console.error(`✗ ${f}`);
	if (waiting.length) {
		console.error('\n  oldest waiting:');
		for (const w of waiting.slice(0, 8)) console.error(`    ${w.repo}  ${w.ageSec}s`);
	}
	console.error(
		'\n  This gate reads ONLY the age of queued work. Every capacity count, label\n' +
			'  and census can be green while it fails — on 2026-09-01 they all were.'
	);
} else {
	log(`\n✓ the fleet is serving work`);
}

process.exit(findings.length ? 1 : 0);
