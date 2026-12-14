/**
 * A matrix job its OWN RUN is holding back, not the fleet (fleet-manager#268,
 * #294). The rule queue-health judges the queue by
 * (`scripts/lib/queue-matrix-hold.mjs`), the dispatcher mints by
 * (`src/runners/matrix-cap.ts`) and job history ages a capped leg by. Pure, and
 * in config so all three read one copy.
 *
 * `strategy.max-parallel` caps how many of a matrix's jobs GitHub runs at
 * once. The rest exist, read `queued` in the jobs API exactly like a job
 * waiting for a runner, and are not assignable: GitHub releases the next one
 * only when a running sibling ends. cardtable's nightly Forge run caps
 * `forge-e2e` at 3 and `forge-jvm` at 1. On 2026-12-13 (run 49096075604) the
 * four forge-jvm shards ran strictly one after another, each starting 1-2 s
 * after the previous ended (10:16:04, 10:46:02, 11:06:29, 11:30:08); forge-jvm
 * (4) read `queued` 10:03:53-11:30:08.
 *
 * The workflow's `max-parallel` is not in the jobs API, and is often an
 * expression (`github.event_name == 'push' && 4 || 1`), so the cap is read
 * from what GitHub DID with the matrix, which is observed state:
 *
 *   - a FAMILY is the jobs of one run sharing a matrix name (`forge-jvm (N)`
 *     → `forge-jvm`) and one label set;
 *   - its PEAK is the most of them ever running at once in this run;
 *   - a queued job is HELD while its family has a sibling running, the family
 *     is running at its peak now, and every running sibling started under
 *     WEDGED_JOB_SECONDS ago.
 *   - Below the peak, a slot is free. The queued jobs wait from the moment the
 *     family last dropped below its peak (`droppedAt`: a sibling ended and
 *     GitHub released the next one), or from their own queueing if later.
 *
 * WHAT THIS CANNOT TELL APART. A matrix with no cap, running only as many as
 * the fleet gave it, reads the same as a capped one. queue-health may call
 * that held (it is capacity either way, which isSaturated already exempts).
 * The dispatcher may NOT: holding back an uncapped matrix because the fleet
 * was busy would cap it at whatever the fleet gave it, for the rest of the
 * run. So the dispatcher acts on a family only once GitHub has refused one of
 * its legs a runner (matrix-cap.ts).
 */
import { WEDGED_JOB_SECONDS } from './queue-thresholds.js';

/** The fields of a jobs-API job this rule reads. */
export interface MatrixJob {
	id: number;
	name?: string;
	labels?: readonly string[];
	status?: string;
	started_at?: string | null;
	completed_at?: string | null;
}

/** A matrix job's name: `base (values)`. Only such a name has siblings. */
const MATRIX_NAME = /^(.+) \([^()]*\)$/;

/** The family a job belongs to, or `undefined` for a job that is not a matrix leg. */
export function matrixFamily(job: {
	name?: string;
	labels?: readonly string[];
}): string | undefined {
	const m = MATRIX_NAME.exec(String(job?.name ?? ''));
	if (!m) return undefined;
	const labels = (job.labels ?? []).map((l) => String(l).toLowerCase()).sort();
	return `${m[1]}|${labels.join(',')}`;
}

export interface MatrixFamilyState<J extends MatrixJob = MatrixJob> {
	/** `base|labels`, from {@link matrixFamily}. */
	key: string;
	/** The matrix name without its values. */
	base: string;
	/** Its queued jobs, in the order the read listed them. */
	queued: J[];
	/** How many of its jobs are running now. */
	running: number;
	/** The most of its jobs ever running at once in this run. */
	peak: number;
	/** Every running sibling started under the wedged ceiling. */
	fresh: boolean;
	/** Epoch ms the family last dropped below its peak; set only below it. */
	droppedAt?: number;
}

export interface MatrixOpts {
	nowMs?: number;
	wedgedSeconds?: number;
	/** The read saw every job of the run; anything else describes nothing. */
	whole?: boolean;
}

/**
 * Every matrix family of one run that has a queued job, with how many of it
 * run now (possibly none) and its peak. Pure.
 */
export function matrixFamilies<J extends MatrixJob>(
	jobs: readonly J[] | undefined,
	{ nowMs = Date.now(), wedgedSeconds = WEDGED_JOB_SECONDS, whole = true }: MatrixOpts = {}
): MatrixFamilyState<J>[] {
	if (!jobs || whole !== true) return [];
	const families = new Map<string, J[]>();
	for (const j of jobs) {
		const key = matrixFamily(j);
		if (key === undefined) continue;
		if (!families.has(key)) families.set(key, []);
		families.get(key)!.push(j);
	}
	const out: MatrixFamilyState<J>[] = [];
	for (const [key, members] of families) {
		const queued = members.filter((j) => j.status === 'queued');
		if (!queued.length) continue;
		const events: [number, number][] = [];
		const running: number[] = [];
		for (const j of members) {
			const start = Date.parse(j.started_at ?? '');
			if (!Number.isFinite(start)) continue;
			if (j.status === 'in_progress') {
				running.push(start);
				events.push([start, 1]);
			} else if (j.status === 'completed') {
				const end = Date.parse(j.completed_at ?? '');
				// A job cancelled before it ran can carry start == end: it held no slot.
				if (Number.isFinite(end) && end > start) events.push([start, 1], [end, -1]);
			}
		}
		// An end and a start in the same second are a hand-off, not two at once.
		events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
		let count = 0;
		let peak = 0;
		for (const [, d] of events) peak = Math.max(peak, (count += d));
		const state: MatrixFamilyState<J> = {
			key,
			base: key.slice(0, key.indexOf('|')),
			queued,
			running: running.length,
			peak,
			fresh: running.every((s) => (nowMs - s) / 1000 <= wedgedSeconds),
		};
		if (running.length && running.length < peak) {
			count = 0;
			for (const [t, d] of events) {
				if (count === peak && d < 0) state.droppedAt = t;
				count += d;
			}
		}
		out.push(state);
	}
	return out;
}

/**
 * Which queued jobs of one run their own matrix holds, and when each other
 * queued job of a family below its peak was released. Pure.
 *
 * `held`: job id → its family, for a family at its peak with every running
 * sibling fresh. `releasedAt`: job id → epoch ms the family last dropped below
 * its peak. A partial read (`whole` false) holds nothing: the strict direction.
 */
export function matrixHold(
	jobs: readonly MatrixJob[] | undefined,
	opts: MatrixOpts = {}
): {
	held: Map<number, { family: string; running: number; peak: number }>;
	releasedAt: Map<number, number>;
} {
	const held = new Map<number, { family: string; running: number; peak: number }>();
	const releasedAt = new Map<number, number>();
	for (const f of matrixFamilies(jobs, opts)) {
		// A family with nothing running is never held: a cap holds legs back
		// only behind a sibling.
		if (!f.running) continue;
		if (f.running >= f.peak) {
			if (!f.fresh) continue;
			for (const j of f.queued)
				held.set(j.id, { family: f.base, running: f.running, peak: f.peak });
		} else if (f.droppedAt !== undefined) {
			for (const j of f.queued) releasedAt.set(j.id, f.droppedAt);
		}
	}
	return { held, releasedAt };
}

/**
 * For a run already read, when each STARTED leg of a capped family was
 * released: the last moment at or before its start that the family dropped
 * from its cap to below it. A leg created after that moment was never held
 * (its wait runs from creation, which the caller takes as the later of the
 * two). `capOf` answers a family key's learned cap, or undefined for a family
 * with none, whose legs are left out. Pure.
 */
export function matrixReleasedAt(
	jobs: readonly MatrixJob[],
	capOf: (familyKey: string) => number | undefined
): Map<number, number> {
	const out = new Map<number, number>();
	const families = new Map<string, MatrixJob[]>();
	for (const j of jobs) {
		const key = matrixFamily(j);
		if (key === undefined || capOf(key) === undefined) continue;
		if (!families.has(key)) families.set(key, []);
		families.get(key)!.push(j);
	}
	for (const [key, members] of families) {
		const cap = capOf(key)!;
		const events: [number, number][] = [];
		for (const j of members) {
			const start = Date.parse(j.started_at ?? '');
			const end = Date.parse(j.completed_at ?? '');
			if (!Number.isFinite(start)) continue;
			if (Number.isFinite(end) && end > start) events.push([start, 1], [end, -1]);
			else if (j.status === 'in_progress') events.push([start, 1]);
		}
		// An end and a start in the same second are a hand-off: the end first.
		events.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
		const drops: number[] = [];
		let count = 0;
		for (const [t, d] of events) {
			if (d < 0 && count >= cap) drops.push(t);
			count += d;
		}
		for (const j of members) {
			const start = Date.parse(j.started_at ?? '');
			if (!Number.isFinite(start)) continue;
			let last: number | undefined;
			for (const t of drops) if (t <= start) last = t;
			if (last !== undefined) out.set(j.id, last);
		}
	}
	return out;
}
