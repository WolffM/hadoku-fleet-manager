/**
 * Step 7's shadow clock: what fleet-manager's own clock WOULD fire, matched
 * against what cron-worker really dispatched. Quiet: it fires nothing, pages
 * nothing, and only records.
 *
 * Step 7 of the resource plan (hadoku-fleet-manager-private
 * docs/planning/claw-resource-ranks-2026-12-02.md, "Step 7 design") moves the
 * scheduled jobs onto the rail CI jobs use, and the clock with them. Before
 * that clock fires anything, it has to agree with the one firing today. Every
 * minute this reads hadoku_site's `services/cron-worker/profiles.json`,
 * works out which profiles fire (src/lib/cron-clock.ts), and judges each fire
 * once its window has passed against the dispatches mgmt-api really made,
 * which `noteCronStart` already sees (node-reservation.ts):
 *
 *   dispatched   a job of the profile started within a minute before to ten
 *                minutes after the fire;
 *   overlap      none did, and the profile's previous run was still going:
 *                cron-worker's overlap policy is `skip`, so no run is right;
 *   missed       none did, and nothing explains it.
 *
 * And the other way: a profile's FIRST job starting with no fire predicted
 * near it is `unpredicted` (a manual run from the cron page, or a fire this
 * clock got wrong). A profile whose first job was skipped by cron-worker
 * (random skip, the nightly window) reads `missed`; those are rare and named.
 *
 * Rows go to `<stateDir>/schedule-shadow/<UTC day>.jsonl`. State is in memory
 * on purpose: mgmt-api restarts many times a day, and after a restart the
 * clock predicts only from that moment on, so a run started before it is
 * never counted against it. The PSI-triggered profile (`memtriage`) has no
 * clock and is left out.
 */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { logger, stateDir } from './host.js';
import { firesBetween, parseCron, type CronSpec } from './lib/cron-clock.js';
import { siteRoot } from './lib/fleet-paths.js';
import {
	computeFirstDelayMs,
	createOverlapGuard,
	finishTick,
	scheduleRepeating,
} from './lib/job-runner.js';
import { recentCronDispatches, type CronDispatch } from './node-reservation.js';

/** Between passes. Matches the job-registry row's `clockMs`. */
export const SCHEDULE_SHADOW_MS = 60_000;
/** How long after a fire a dispatch still counts for it. */
export const MATCH_AFTER_MS = 10 * 60_000;
/** How long before a fire a dispatch counts for it (the two clocks' skew). */
export const MATCH_BEFORE_MS = 60_000;
const JOB_NAME = 'fleet:schedule-shadow';
export const PROFILES_PATH = join('services', 'cron-worker', 'profiles.json');

/**
 * One file of verdict rows per UTC day, under `<stateDir>/schedule-shadow/`.
 * A reader recognises them by this; step 7 (b) reads them to decide which
 * profile the clock can take over.
 */
export const SHADOW_DAY_FILE = /^shadow-(\d{4}-\d{2}-\d{2})\.jsonl$/;
export const shadowDayFile = (nowMs: number): string =>
	`shadow-${new Date(nowMs).toISOString().slice(0, 10)}.jsonl`;

export interface ShadowProfile {
	name: string;
	spec: CronSpec;
	tz: string;
	/** The names mgmt-api dispatches each job under (its URL's last segment), in run order. */
	jobs: string[];
}

/**
 * The clock-driven profiles in a `profiles.json` text, and the names of those
 * with no clock. Throws on a cron or zone it cannot read: a profile this
 * clock cannot evaluate is not one it may stay quiet about.
 */
export function readProfiles(text: string): { profiles: ShadowProfile[]; unclocked: string[] } {
	const doc = JSON.parse(text) as { profiles?: unknown };
	if (!Array.isArray(doc.profiles)) throw new Error('profiles.json has no profiles array');
	const profiles: ShadowProfile[] = [];
	const unclocked: string[] = [];
	for (const p of doc.profiles as Array<Record<string, unknown>>) {
		const name = String(p.name);
		const schedule = (p.schedule ?? {}) as Record<string, unknown>;
		if (typeof schedule.cron !== 'string') {
			unclocked.push(name);
			continue;
		}
		const tz = typeof schedule.timezone === 'string' ? schedule.timezone : 'Etc/UTC';
		// A zone the runtime does not know throws here, at read time.
		new Intl.DateTimeFormat('en-US', { timeZone: tz });
		const jobs = ((p.jobs ?? []) as Array<Record<string, unknown>>).map((j) => {
			const url = (j.http as { url?: unknown } | undefined)?.url;
			return typeof url === 'string'
				? decodeURIComponent(url.slice(url.lastIndexOf('/') + 1))
				: String(j.name);
		});
		profiles.push({ name, spec: parseCron(schedule.cron), tz, jobs });
	}
	return { profiles, unclocked };
}

export interface Fire {
	profile: string;
	fireMs: number;
}
export type FireVerdict = 'dispatched' | 'overlap' | 'missed';
export interface FireJudgement extends Fire {
	verdict: FireVerdict;
	/** For `dispatched`: which job started, and how long after the fire. */
	job?: string;
	lagMs?: number;
}

/** PURE. Judge each fire against the dispatches of its profile's jobs. */
export function judgeFires(
	fires: readonly Fire[],
	profiles: readonly ShadowProfile[],
	dispatches: readonly CronDispatch[]
): FireJudgement[] {
	const byName = new Map(profiles.map((p) => [p.name, new Set(p.jobs)]));
	return fires.map((f) => {
		const jobs = byName.get(f.profile) ?? new Set<string>();
		const mine = dispatches.filter((d) => jobs.has(d.name));
		const hit = mine.find(
			(d) => d.startMs >= f.fireMs - MATCH_BEFORE_MS && d.startMs <= f.fireMs + MATCH_AFTER_MS
		);
		if (hit) return { ...f, verdict: 'dispatched', job: hit.name, lagMs: hit.startMs - f.fireMs };
		const running = mine.some(
			(d) => d.startMs < f.fireMs && (d.endMs === null || d.endMs > f.fireMs)
		);
		return { ...f, verdict: running ? 'overlap' : 'missed' };
	});
}

export interface UnpredictedStart {
	profile: string;
	job: string;
	startMs: number;
}

/**
 * PURE. Each start of a profile's first job in [`fromMs`, `toMs`) with no fire
 * of that profile from {@link MATCH_AFTER_MS} before it to
 * {@link MATCH_BEFORE_MS} after it.
 */
export function unpredictedStarts(
	dispatches: readonly CronDispatch[],
	fires: readonly Fire[],
	profiles: readonly ShadowProfile[],
	fromMs: number,
	toMs: number
): UnpredictedStart[] {
	const firstJob = new Map(profiles.filter((p) => p.jobs.length).map((p) => [p.jobs[0], p.name]));
	const out: UnpredictedStart[] = [];
	for (const d of dispatches) {
		const profile = firstJob.get(d.name);
		if (!profile || d.startMs < fromMs || d.startMs >= toMs) continue;
		const predicted = fires.some(
			(f) =>
				f.profile === profile &&
				d.startMs >= f.fireMs - MATCH_BEFORE_MS &&
				d.startMs <= f.fireMs + MATCH_AFTER_MS
		);
		if (!predicted) out.push({ profile, job: d.name, startMs: d.startMs });
	}
	return out;
}

/** The clock's memory between passes. */
export interface ShadowState {
	/** Fires up to here are predicted; null until the first pass after boot. */
	scannedToMs: number | null;
	/** Unpredicted starts are judged from here on. */
	startsFromMs: number | null;
	/** Fires not yet judged, and fires judged recently (for the reverse check). */
	pending: Fire[];
	recent: Fire[];
}
export const freshState = (): ShadowState => ({
	scannedToMs: null,
	startsFromMs: null,
	pending: [],
	recent: [],
});

export interface ShadowTick {
	judged: FireJudgement[];
	unpredicted: UnpredictedStart[];
}

/**
 * PURE over its inputs. One pass: predict the fires since the last pass, judge
 * the ones whose window has closed, and the first-job starts whose window has.
 * The first pass after boot only sets the marks: nothing before it is judged.
 */
export function shadowTick(
	state: ShadowState,
	profiles: readonly ShadowProfile[],
	dispatches: readonly CronDispatch[],
	nowMs: number
): ShadowTick {
	if (state.scannedToMs === null) {
		state.scannedToMs = nowMs;
		state.startsFromMs = nowMs + MATCH_AFTER_MS;
		return { judged: [], unpredicted: [] };
	}
	for (const p of profiles) {
		for (const fireMs of firesBetween(p.spec, p.tz, state.scannedToMs, nowMs))
			state.pending.push({ profile: p.name, fireMs });
	}
	state.scannedToMs = nowMs;
	const closed = state.pending.filter((f) => f.fireMs + MATCH_AFTER_MS <= nowMs);
	state.pending = state.pending.filter((f) => f.fireMs + MATCH_AFTER_MS > nowMs);
	const judged = judgeFires(closed, profiles, dispatches);
	state.recent.push(...closed);
	const startsTo = nowMs - MATCH_BEFORE_MS;
	const from = state.startsFromMs ?? startsTo;
	const unpredicted =
		startsTo > from
			? unpredictedStarts(dispatches, [...state.recent, ...state.pending], profiles, from, startsTo)
			: [];
	if (startsTo > from) state.startsFromMs = startsTo;
	const keepFrom = nowMs - 2 * (MATCH_AFTER_MS + MATCH_BEFORE_MS);
	state.recent = state.recent.filter((f) => f.fireMs >= keepFrom);
	return { judged, unpredicted };
}

let state = freshState();

function record(nowMs: number, t: ShadowTick): void {
	const rows = [
		...t.judged.map((j) => ({ kind: 'fire', ...j, fire: new Date(j.fireMs).toISOString() })),
		...t.unpredicted.map((u) => ({
			kind: 'unpredicted',
			...u,
			start: new Date(u.startMs).toISOString(),
		})),
	];
	if (!rows.length) return;
	const dir = join(stateDir(), 'schedule-shadow');
	mkdirSync(dir, { recursive: true });
	appendFileSync(
		join(dir, shadowDayFile(nowMs)),
		rows.map((r) => JSON.stringify(r)).join('\n') + '\n'
	);
}

export async function scheduleShadowPass(nowMs: number = Date.now()): Promise<void> {
	let verdict: 'ok' | 'unavailable' | 'broke' = 'ok';
	let why: string | undefined;
	let data: Record<string, number> = {};
	try {
		const { profiles } = readProfiles(readFileSync(join(siteRoot(), PROFILES_PATH), 'utf8'));
		const t = shadowTick(state, profiles, recentCronDispatches(), nowMs);
		const count = (v: FireVerdict) => t.judged.filter((j) => j.verdict === v).length;
		data = {
			dispatched: count('dispatched'),
			overlap: count('overlap'),
			missed: count('missed'),
			unpredicted: t.unpredicted.length,
		};
		for (const j of t.judged.filter((x) => x.verdict === 'missed'))
			logger.info(
				`[schedule-shadow] ${j.profile} was due at ${new Date(j.fireMs).toISOString()} and nothing of it started`
			);
		for (const u of t.unpredicted)
			logger.info(
				`[schedule-shadow] ${u.job} (${u.profile}) started at ${new Date(u.startMs).toISOString()} with no fire predicted near it`
			);
		try {
			record(nowMs, t);
		} catch (err) {
			verdict = 'broke';
			why = `could not record: ${err instanceof Error ? err.message : String(err)}`;
		}
	} catch (err) {
		verdict = 'unavailable';
		why = `could not read ${PROFILES_PATH}: ${err instanceof Error ? err.message : String(err)}`;
		logger.warn(`[schedule-shadow] ${why}`);
	}
	await finishTick({
		jobName: JOB_NAME,
		intervalMs: SCHEDULE_SHADOW_MS,
		now: nowMs,
		verdict,
		durationMs: Date.now() - nowMs,
		why,
		data,
		kind: 'recorder',
	});
}

let started = false;
let guard = createOverlapGuard();
let scheduled: ReturnType<typeof scheduleRepeating> | null = null;

/** Test seam: clear the timer, the `started` guard and the clock's memory. */
export function __stopScheduleShadowForTesting(): void {
	scheduled?.stop();
	scheduled = null;
	started = false;
	guard = createOverlapGuard();
	state = freshState();
}

/** Start the clock. Controller-only: `createFleetManager().start()` gates it. */
export function startScheduleShadow(): void {
	if (started) return;
	started = true;
	const pass = () => guard.run(() => scheduleShadowPass());
	const firstIn = computeFirstDelayMs(
		{ intervalMs: SCHEDULE_SHADOW_MS, firstPassMinMs: SCHEDULE_SHADOW_MS },
		null
	);
	scheduled = scheduleRepeating(firstIn, SCHEDULE_SHADOW_MS, pass, JOB_NAME);
}
