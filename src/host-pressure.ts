/**
 * EARLY WARNING: the production host is about to stall.
 *
 * Every 2 s, the host's PSI and the PSI of the cgroup this process runs in
 * (mgmt-api's: the PM2 unit on the production host, which also holds prod cardtable and
 * cloudflared). When a line is crossed on two samples in a row, the state
 * file (read by other readers, such as cardtable's own host-stall tripwire)
 * and the log go to `warn` at once.
 *
 * DISCORD HEARS ONLY A SUSTAINED EPISODE (fleet-manager#195). A PSI line posts
 * once its episode has held `warn` for {@link PRESSURE_SUSTAIN_MS} (5 min).
 * Its first week (11-28 to 12-02) posted on every 2-sample crossing: 59 to 72
 * posts from 79 to 113 episodes with a median length of ~40 s, and the one
 * episode that mattered (11-29 12:04Z, 5h44m, #183) was the only one on this
 * host to pass 5 minutes. A crossing that short is the host's normal CI load.
 * The throttle line still posts at once: it is actionable, and its one
 * occurrence was that outage. An episode that posted says when it cleared;
 * one that never posted stays silent.
 *
 * WHY THESE LINES. Measured on hokon (2026-11-28, cardtable's four all-claw
 * heartbeat losses and this session's write storms):
 *   - 2026-11-27 04:09Z: prod cgroup io some 39-53%, host io full 54-62%.
 *   - 2026-11-27 05:32Z / 06:39Z: host io full 51-87% for minutes.
 *   - 2026-11-28 09:33Z: prod cgroup memory some 84-98%, host memory 44-98%.
 *   - an app.slice write storm under its io.max cap (harmless to prod): prod
 *     io some at most 22.9%, host io full at most 44.5%, memory under 3%.
 *   - quiet: host io some 2-6%, everything else ~0.
 * So each line sits above the worst harmless storm and below the start of
 * every real event. avg10 lags onset by ~10 s; every event above built over
 * minutes, so the post lands ahead of the claws fencing.
 *
 * PLUS A THROTTLE LINE, which needs no PSI at all. A `memory.high` on any
 * cgroup above this process puts every task under it to sleep in
 * mem_cgroup_handle_over_high once it is crossed. On 2026-11-29 12:06-17:50Z a
 * 26G one on the PM2 unit stalled production for 5h44m (77.5M high events,
 * PSI full 99%; hadoku-fleet-manager#183), and the heartbeat outage was the
 * first page. Prod carries no `memory.high` since, so ANY rise in one of its
 * ancestors' own breach counts (memory.events.local `high`, not the
 * hierarchical count, which also carries ppe/'s own throttle) means a cap is
 * back and biting. The first sample only records the counts: a cap that bit
 * yesterday is history, not a throttle now.
 *
 * "I COULD NOT LOOK" IS NOT CALM: an unreadable PSI file is reported in the
 * state file as `unreadable`, never as level `ok`.
 *
 * The state file lives on tmpfs (XDG_RUNTIME_DIR), never the root disk: the
 * one write this loop makes must not block on the disk it is warning about.
 * Every write is async, for the same reason.
 *
 * A MEMORY ENTRY TRACES COMPACTIONS (hadoku_site#704, #807 there): an `enter`
 * with a memory line starts a bounded root capture of which tasks start
 * memory compactions, never awaited here. Bounds, output and readers:
 * `compaction-trace.ts`.
 */
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';

import { traceCompaction, wantsCompactionTrace } from './compaction-trace.js';
import { logger, postDiscord } from './host.js';
import { every, type EveryHandle } from './lib/every.js';

export const PRESSURE_SAMPLE_MS = 2_000;
/** Consecutive samples over a line before it warns. */
export const PRESSURE_ENTER_SAMPLES = 2;
/** Consecutive calm samples before it clears (30 s). */
export const PRESSURE_CLEAR_SAMPLES = 15;
/** At most one post per this long while it stays (or re-enters) warn. */
export const PRESSURE_REPOST_MS = 10 * 60_000;
/** How long a PSI episode must hold `warn` before Discord hears of it (#195). */
export const PRESSURE_SUSTAIN_MS = 5 * 60_000;

/** avg10 percentages. See the module header for where each comes from. */
export const PRESSURE_LINES = {
	prodIoSome: 30,
	prodMemSome: 10,
	hostIoFull: 50,
	hostMemSome: 20,
	/** memory.high breaches of a cgroup above prod, per sample. */
	prodHighEvents: 1,
} as const;

export interface Psi {
	some10: number;
	full10: number;
}

/** One cgroup on this process's path: its memory.high and its OWN breach count. */
export interface Throttle {
	cgroup: string;
	/** memory.high as the kernel reads it: bytes or `max`. */
	high: string;
	/** memory.events.local `high`: cumulative breaches of this cgroup's own memory.high. */
	events: number;
}

export interface PressureSample {
	host: { io: Psi | null; mem: Psi | null };
	/**
	 * This process's own cgroup; null when it could not be read. `throttles`
	 * runs from it up to (not including) the root; null when any of it could
	 * not be read.
	 */
	prod: { cgroup: string | null; io: Psi | null; mem: Psi | null; throttles: Throttle[] | null };
}

export interface PressureState {
	level: 'ok' | 'warn';
	over: number;
	calm: number;
	since: string | null;
	lastPostMs: number;
	/** The last sample's `Throttle.events`, by cgroup. */
	highEvents: Record<string, number>;
	/** This episode has posted, so its clearing posts too (#195). */
	posted: boolean;
}

export const initialPressureState = (): PressureState => ({
	level: 'ok',
	over: 0,
	calm: 0,
	since: null,
	lastPostMs: 0,
	highEvents: {},
	posted: false,
});

/** `some avg10=1.76 avg60=… total=…\nfull avg10=…` → avg10 of each line. */
export function parsePsi(text: string): Psi | null {
	const avg = (kind: string): number | null => {
		const m = new RegExp(`^${kind} avg10=([0-9.]+)`, 'm').exec(text);
		return m ? Number(m[1]) : null;
	};
	const some10 = avg('some');
	const full10 = avg('full');
	if (some10 === null) return null;
	return { some10, full10: full10 ?? 0 };
}

/** `27917287424` → `26.0G`; `max` stays `max`. */
const gib = (high: string): string =>
	/^\d+$/.test(high) ? `${(Number(high) / 1024 ** 3).toFixed(1)}G` : high;

/** One line this sample crosses. `pct` is the avg10 for a PSI line. */
export type PressureFinding =
	| { line: 'prodIoSome' | 'prodMemSome' | 'hostIoFull' | 'hostMemSome'; pct: number }
	| { line: 'throttle'; cgroup: string; high: string; rise: number };

/** Which lines this sample crosses; [] when calm. */
export function pressureFindings(
	s: PressureSample,
	prevHighEvents: Record<string, number> = {}
): PressureFinding[] {
	const out: PressureFinding[] = [];
	const L = PRESSURE_LINES;
	for (const t of s.prod.throttles ?? []) {
		const prev = prevHighEvents[t.cgroup];
		if (prev !== undefined && t.events - prev >= L.prodHighEvents)
			out.push({ line: 'throttle', cgroup: t.cgroup, high: t.high, rise: t.events - prev });
	}
	if (s.prod.io && s.prod.io.some10 >= L.prodIoSome)
		out.push({ line: 'prodIoSome', pct: s.prod.io.some10 });
	if (s.prod.mem && s.prod.mem.some10 >= L.prodMemSome)
		out.push({ line: 'prodMemSome', pct: s.prod.mem.some10 });
	if (s.host.io && s.host.io.full10 >= L.hostIoFull)
		out.push({ line: 'hostIoFull', pct: s.host.io.full10 });
	if (s.host.mem && s.host.mem.some10 >= L.hostMemSome)
		out.push({ line: 'hostMemSome', pct: s.host.mem.some10 });
	return out;
}

const REASON_LABEL = {
	prodIoSome: 'prod io some',
	prodMemSome: 'prod memory some',
	hostIoFull: 'host io full',
	hostMemSome: 'host memory some',
} as const;

/** A finding as the log line and the state file name it. */
export function reasonText(f: PressureFinding): string {
	if (f.line === 'throttle')
		return `prod throttled by memory.high=${gib(f.high)} on ${f.cgroup} (+${f.rise} high events)`;
	return `${REASON_LABEL[f.line]} ${f.pct}% (line ${PRESSURE_LINES[f.line]})`;
}

/** Which lines this sample crosses, as phrases; [] when calm. */
export function pressureReasons(
	s: PressureSample,
	prevHighEvents: Record<string, number> = {}
): string[] {
	return pressureFindings(s, prevHighEvents).map(reasonText);
}

/** The parts of the sample that could not be read. */
export function unreadableParts(s: PressureSample): string[] {
	const out: string[] = [];
	if (!s.host.io) out.push('host io');
	if (!s.host.mem) out.push('host memory');
	if (!s.prod.io) out.push('prod io');
	if (!s.prod.mem) out.push('prod memory');
	if (!s.prod.throttles) out.push('prod throttle');
	return out;
}

export interface PressureStep {
	next: PressureState;
	reasons: string[];
	findings: PressureFinding[];
	/** The state transitions, which the log and the state file follow at once. */
	event: 'enter' | 'clear' | null;
	/**
	 * What Discord hears now (#195): `warn` for a throttle at once or a PSI
	 * episode held {@link PRESSURE_SUSTAIN_MS}; `clear` when an episode that
	 * posted ends. An episode that never posted stays silent.
	 */
	post: 'warn' | 'clear' | null;
}

/** PURE: one sample through the enter/clear hysteresis. */
export function stepPressure(
	s: PressureState,
	sample: PressureSample,
	nowMs: number
): PressureStep {
	const findings = pressureFindings(sample, s.highEvents);
	const reasons = findings.map(reasonText);
	const over = findings.length > 0 ? s.over + 1 : 0;
	const calm = findings.length > 0 ? 0 : s.calm + 1;
	// An unreadable sample keeps the last counts, so the next readable one
	// still sees a rise across the gap.
	const highEvents = sample.prod.throttles
		? Object.fromEntries(sample.prod.throttles.map((t) => [t.cgroup, t.events]))
		: s.highEvents;
	const throttled = findings.some((f) => f.line === 'throttle');
	const mayPost = nowMs - s.lastPostMs >= PRESSURE_REPOST_MS;
	if (s.level === 'ok' && over >= PRESSURE_ENTER_SAMPLES) {
		const post = throttled && mayPost;
		return {
			next: {
				level: 'warn',
				over,
				calm,
				since: new Date(nowMs).toISOString(),
				lastPostMs: post ? nowMs : s.lastPostMs,
				highEvents,
				posted: post,
			},
			reasons,
			findings,
			event: 'enter',
			post: post ? 'warn' : null,
		};
	}
	if (s.level === 'warn' && calm >= PRESSURE_CLEAR_SAMPLES) {
		return {
			next: { ...initialPressureState(), over, calm, lastPostMs: s.lastPostMs, highEvents },
			reasons,
			findings,
			event: 'clear',
			post: s.posted ? 'clear' : null,
		};
	}
	// Mid-episode: a throttle that appears now, or a PSI episode that has
	// held for the sustain window, posts once for the episode.
	const heldMs = s.since ? nowMs - Date.parse(s.since) : 0;
	if (
		s.level === 'warn' &&
		!s.posted &&
		findings.length > 0 &&
		mayPost &&
		(throttled || heldMs >= PRESSURE_SUSTAIN_MS)
	) {
		return {
			next: { ...s, over, calm, highEvents, lastPostMs: nowMs, posted: true },
			reasons,
			findings,
			event: null,
			post: 'warn',
		};
	}
	return { next: { ...s, over, calm, highEvents }, reasons, findings, event: null, post: null };
}

/** `312_000` → `5 min`; `20_724_000` → `5 h 45 min`; under a minute in seconds. */
export function humanDuration(ms: number): string {
	const sec = Math.max(0, Math.round(ms / 1000));
	if (sec < 60) return `${sec} s`;
	const min = Math.round(sec / 60);
	return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

/** A cgroup and its own `some avg10` for one resource. */
export interface HeavyCgroup {
	cgroup: string;
	some10: number;
}

/**
 * The cgroups stalling most on `resource`: the direct children of
 * system.slice, user.slice and each user manager's app.slice, top `n` by
 * `some avg10`. A child that vanishes mid-read is skipped; null when no
 * parent could be listed at all ("I could not look", never "none").
 */
export async function heaviestCgroups(
	resource: 'memory' | 'io',
	root = '/sys/fs/cgroup',
	n = 3
): Promise<HeavyCgroup[] | null> {
	const dirs = async (rel: string): Promise<string[] | null> => {
		try {
			return (await readdir(join(root, rel), { withFileTypes: true }))
				.filter((d) => d.isDirectory())
				.map((d) => d.name);
		} catch {
			return null;
		}
	};
	const parents: { rel: string; label: string }[] = [
		{ rel: 'system.slice', label: 'system.slice' },
		{ rel: 'user.slice', label: 'user.slice' },
	];
	for (const u of (await dirs('user.slice')) ?? []) {
		for (const m of (await dirs(`user.slice/${u}`)) ?? []) {
			if (!m.startsWith('user@')) continue;
			const rel = `user.slice/${u}/${m}/app.slice`;
			if ((await dirs(rel)) !== null) parents.push({ rel, label: 'app.slice' });
		}
	}
	const found: HeavyCgroup[] = [];
	let listed = 0;
	for (const p of parents) {
		const children = await dirs(p.rel);
		if (children === null) continue;
		listed += 1;
		for (const c of children) {
			const psi = await readPsiFile(join(root, p.rel, c, `${resource}.pressure`));
			if (psi) found.push({ cgroup: `${p.label}/${c}`, some10: psi.some10 });
		}
	}
	if (!listed) return null;
	return found.sort((a, b) => b.some10 - a.some10 || a.cgroup.localeCompare(b.cgroup)).slice(0, n);
}

const PSI_PART = {
	prodMemSome: (p: number) => `prod tasks stalled ${p}% of the time`,
	hostMemSome: (p: number) => `tasks host-wide stalled ${p}% of the time`,
	prodIoSome: (p: number) => `prod tasks waited on the disk ${p}% of the time`,
	hostIoFull: (p: number) => `every task on the host stalled on the disk ${p}% of the time`,
} as const;

/**
 * PURE. The Discord post for an episode, in plain words and naming the
 * cgroups stalling most (#195). The line numbers live in the state file.
 */
export function pressureMessage(o: {
	host: string;
	findings: PressureFinding[];
	heldMs: number;
	heavy: HeavyCgroup[] | null;
}): string {
	const throttle = o.findings.find((f) => f.line === 'throttle');
	if (throttle)
		return (
			`⚠️ **${o.host}: production is being throttled.** ${reasonText(throttle)}. ` +
			'A memory.high above prod puts every PM2 app to sleep until reclaim catches up, and it stalled prod 5h44m on 2026-11-29 (fleet-manager#183). Set `MemoryHigh=infinity` on that unit (`systemctl set-property --runtime`), then remove the drop-in that set it.'
		);
	const psi = o.findings.flatMap((f) => (f.line === 'throttle' ? [] : [f]));
	const mem = psi.some((f) => f.line === 'prodMemSome' || f.line === 'hostMemSome');
	const io = psi.some((f) => f.line === 'prodIoSome' || f.line === 'hostIoFull');
	const state =
		mem && io
			? 'been short of memory, with its disk saturated,'
			: mem
				? 'been short of memory'
				: 'had its disk saturated';
	const parts = psi.map((f) => PSI_PART[f.line](f.pct)).join('; ');
	const heavy =
		o.heavy === null
			? 'Heaviest: the cgroups could not be read.'
			: o.heavy.length
				? `Heaviest ${mem ? 'memory' : 'disk'} stall: ${o.heavy.map((h) => `${h.cgroup} ${h.some10}%`).join(', ')}.`
				: 'Heaviest: no cgroup reports a stall of its own.';
	return (
		`⚠️ **${o.host} has ${state} for ${humanDuration(o.heldMs)}** (${parts}). ${heavy} ` +
		'Claws drop the coordinator after 10 s of stall.'
	);
}

async function readPsiFile(path: string): Promise<Psi | null> {
	try {
		return parsePsi(await readFile(path, 'utf8'));
	} catch {
		return null;
	}
}

/** `0::/system.slice/pm2-x.service` → that path; null when not cgroup v2. */
export function ownCgroup(procSelfCgroup: string): string | null {
	const line = procSelfCgroup.split('\n').find((l) => l.startsWith('0::'));
	return line ? line.slice(3).trim() || null : null;
}

/** `/a/b/c` → [`/a/b/c`, `/a/b`, `/a`]: every cgroup whose memory.high can throttle it. */
export function cgroupAncestry(cgroup: string): string[] {
	const parts = cgroup.split('/').filter(Boolean);
	return parts.map((_, i) => `/${parts.slice(0, parts.length - i).join('/')}`);
}

/** `high 123` out of memory.events(.local); null when absent. */
export function parseHighEvents(text: string): number | null {
	const m = /^high (\d+)$/m.exec(text);
	return m ? Number(m[1]) : null;
}

/** Exported for its test, which points `root` at a fake cgroupfs. */
export async function readThrottles(
	cgroup: string,
	root = '/sys/fs/cgroup'
): Promise<Throttle[] | null> {
	try {
		return await Promise.all(
			cgroupAncestry(cgroup).map(async (c) => {
				const [high, events] = await Promise.all([
					readFile(join(root, c, 'memory.high'), 'utf8'),
					readFile(join(root, c, 'memory.events.local'), 'utf8'),
				]);
				const n = parseHighEvents(events);
				if (n === null) throw new Error(`${c}/memory.events.local has no high line`);
				return { cgroup: c, high: high.trim(), events: n };
			})
		);
	} catch {
		return null;
	}
}

export async function readPressureSample(): Promise<PressureSample> {
	let cgroup: string | null = null;
	try {
		cgroup = ownCgroup(await readFile('/proc/self/cgroup', 'utf8'));
	} catch {
		cgroup = null;
	}
	const base = cgroup ? join('/sys/fs/cgroup', cgroup) : null;
	const [hio, hmem, pio, pmem, throttles] = await Promise.all([
		readPsiFile('/proc/pressure/io'),
		readPsiFile('/proc/pressure/memory'),
		base ? readPsiFile(join(base, 'io.pressure')) : Promise.resolve(null),
		base ? readPsiFile(join(base, 'memory.pressure')) : Promise.resolve(null),
		cgroup ? readThrottles(cgroup) : Promise.resolve(null),
	]);
	return {
		host: { io: hio, mem: hmem },
		prod: { cgroup, io: pio, mem: pmem, throttles },
	};
}

/** Where the state file goes: tmpfs, so writing it never waits on the root disk. */
export function pressureStatePath(env: NodeJS.ProcessEnv = process.env): string {
	return join(env.XDG_RUNTIME_DIR || tmpdir(), 'fleet', 'host-pressure.json');
}

let state = initialPressureState();
let handle: EveryHandle | null = null;
let lastWriteMs = 0;

async function writeState(sample: PressureSample, reasons: string[], nowMs: number): Promise<void> {
	const path = pressureStatePath();
	const doc = {
		$comment:
			'fleet-manager src/host-pressure.ts: the production host early warning. ' +
			'level warn = a pressure line crossed on 2 samples; unreadable lists what could not be read. ' +
			'Discord hears a PSI episode only once it has held warn for sustainMs; a throttle at once.',
		at: new Date(nowMs).toISOString(),
		level: state.level,
		since: state.since,
		reasons,
		unreadable: unreadableParts(sample),
		lines: PRESSURE_LINES,
		sustainMs: PRESSURE_SUSTAIN_MS,
		sample,
	};
	await mkdir(join(path, '..'), { recursive: true });
	await writeFile(`${path}.tmp`, JSON.stringify(doc, null, 1));
	await rename(`${path}.tmp`, path);
}

export async function hostPressureTick(nowMs: number = Date.now()): Promise<PressureStep> {
	const sample = await readPressureSample();
	const since = state.since;
	const step = stepPressure(state, sample, nowMs);
	state = step.next;
	if (step.event === 'enter') {
		logger.warn(`[host-pressure] WARN ${step.reasons.join('; ')}`);
		if (wantsCompactionTrace(step)) void traceCompaction(nowMs);
	} else if (step.event === 'clear') {
		logger.info(
			`[host-pressure] cleared after ${PRESSURE_CLEAR_SAMPLES} calm samples (since ${since ?? '?'})`
		);
	}
	const host = hostname();
	if (step.post === 'warn') {
		const heldMs = state.since ? nowMs - Date.parse(state.since) : 0;
		const mem = step.findings.some((f) => f.line === 'prodMemSome' || f.line === 'hostMemSome');
		const heavy = await heaviestCgroups(mem ? 'memory' : 'io');
		await postDiscord(
			pressureMessage({ host, findings: step.findings, heldMs, heavy }),
			'host-pressure'
		);
	} else if (step.post === 'clear') {
		// The episode ended at its last crossing, a clear window ago.
		const lastedMs =
			nowMs - PRESSURE_CLEAR_SAMPLES * PRESSURE_SAMPLE_MS - (since ? Date.parse(since) : nowMs);
		await postDiscord(
			`✅ **${host} pressure cleared**: the episode lasted ${humanDuration(lastedMs)}.`,
			'host-pressure'
		);
	}
	// On every transition, and every 30 s otherwise: enough for a reader, few writes.
	if (step.event || nowMs - lastWriteMs >= 30_000) {
		lastWriteMs = nowMs;
		try {
			await writeState(sample, step.reasons, nowMs);
		} catch (err) {
			logger.warn(
				`[host-pressure] state file not written (${pressureStatePath()}): ${err instanceof Error ? err.message : String(err)}`
			);
		}
	}
	return step;
}

/** Start the 2 s sampler. Controller-only: `createFleetManager().start()` gates it. */
export function startHostPressure(): void {
	if (handle) return;
	handle = every('host-pressure', PRESSURE_SAMPLE_MS, async () => {
		await hostPressureTick();
	});
}

/** Test seam. */
export function __stopHostPressureForTesting(): void {
	handle?.stop();
	handle = null;
	state = initialPressureState();
	lastWriteMs = 0;
}
