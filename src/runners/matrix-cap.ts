/**
 * Matrix legs the dispatcher does not mint for: GitHub will not release them
 * yet, because their own run's `strategy.max-parallel` is full (#294).
 *
 * cardtable's nightly Forge run 49096075604 (2026-12-13; `forge-jvm` capped at
 * 1, `forge-e2e` at 3) had the dispatcher mint for `forge-jvm (4)` ten times
 * between 10:15 and 11:28. Sibling legs took those runners whenever the cap
 * freed a slot; three sat idle 10-11 minutes, each holding a slot on a jdk21
 * claw, until the reap released them as "idle 10m beside its still-queued job".
 *
 * THE CAP IS NOT IN THE API, so it is read from what GitHub did
 * (src/lib/matrix-hold.ts). But a family running at its observed peak is not
 * proof of a cap: an uncapped matrix the fleet could only give two runners to
 * peaks at two, and withholding its other legs would cap it at two for the
 * rest of the run, on a fleet whose objective is the queue. So a family is
 * treated as CAPPED only on evidence: a runner minted for one of its legs sat
 * idle for {@link CAP_EVIDENCE_MS} beside that still-queued leg while the
 * family ran at its peak. GitHub assigns a matching idle runner within
 * seconds, so one it has declined for two minutes is a runner the run is not
 * taking. The first such runner per family is the cost of learning the cap;
 * the reap releases it as before.
 *
 * Once capped at C (the most of the family seen running together, which only
 * grows), the family's queued legs past `C - running` are withheld, lowest job
 * id minted for first. At its cap, every queued leg is withheld; between two
 * legs, with none running, C are minted for, not every queued one.
 *
 * A learned cap is written to `matrix-caps.jsonl` (matrix-cap-record.ts), so a
 * restart reloads it and job history can age the family's legs from their
 * release. Entries end with their run (`ZOMBIE_MS` after last use).
 */
import { matrixFamilies, type MatrixJob } from '../lib/matrix-hold.js';
import { logger, stateDir } from '../host.js';
import {
	appendMatrixCap,
	matrixCapKey,
	readMatrixCaps,
	MATRIX_CAPS_FILE,
} from './matrix-cap-record.js';
import { ZOMBIE_MS } from '../lib/queue-thresholds.js';
import { rmSync } from 'node:fs';
import { join } from 'node:path';

/** How long a runner of ours may sit idle beside its own queued leg before
 *  that is GitHub declining it. A JIT listener is online ~10 s after its mint. */
export const CAP_EVIDENCE_MS = 120_000;

interface CapEntry {
	cap: number;
	seenAtMs: number;
}

/** `repo#runId#family` → the cap learned for it. */
const capped = new Map<string, CapEntry>();
/** `repo#jobId` → when a runner minted for that job was first seen idle past CAP_EVIDENCE_MS. */
const idleBeside = new Map<string, number>();
/** `repo#runId#family` already announced, so a held family is said once per run. */
const announced = new Map<string, number>();

let loaded = false;

export function __resetMatrixCapForTesting(): void {
	capped.clear();
	idleBeside.clear();
	announced.clear();
	loaded = false;
	rmSync(join(stateDir(), MATRIX_CAPS_FILE), { force: true });
}

/** Once per process: the caps a previous process learned. Unreadable forgets them, loudly. */
function load(nowMs: number): void {
	if (loaded) return;
	loaded = true;
	try {
		const { caps, torn } = readMatrixCaps(nowMs);
		for (const [k, r] of caps) capped.set(k, { cap: r.cap, seenAtMs: Date.parse(r.at) });
		if (torn) logger.warn(`[matrix-cap] ${torn} unreadable row(s) in ${MATRIX_CAPS_FILE} skipped`);
	} catch (err) {
		logger.warn(
			`[matrix-cap] could not read ${MATRIX_CAPS_FILE} (${(err as Error).message}): ` +
				'caps are re-learned from the next idle runner'
		);
	}
}

function persist(repo: string, runId: number, family: string, cap: number, nowMs: number): void {
	const fail = (err: unknown) =>
		logger.warn(
			`[matrix-cap] could not record ${repo} run ${runId} ${family} cap ${cap} ` +
				`(${(err as Error).message}): job history ages its legs from creation`
		);
	try {
		appendMatrixCap({ repo, runId, family, cap, at: new Date(nowMs).toISOString() }, nowMs)?.catch(
			fail
		);
	} catch (err) {
		fail(err);
	}
}

/**
 * The pass reports each live unit of ours that was minted for `jobId`, is NOT
 * running a job, and is older than {@link CAP_EVIDENCE_MS}, while that job is
 * still queued.
 */
export function noteIdleBeside(repo: string, jobId: number, nowMs: number): void {
	const key = `${repo}#${jobId}`;
	if (!idleBeside.has(key)) idleBeside.set(key, nowMs);
}

function prune(nowMs: number): void {
	for (const [k, e] of capped) if (nowMs - e.seenAtMs > ZOMBIE_MS) capped.delete(k);
	for (const [k, at] of idleBeside) if (nowMs - at > ZOMBIE_MS) idleBeside.delete(k);
}

export interface CapHeldLeg {
	id: number;
	name?: string;
	family: string;
	running: number;
	cap: number;
}

/**
 * The queued legs of one run the dispatcher must not mint for. `whole` is
 * whether `jobs` is every job of the run: a partial read withholds nothing.
 */
export function capHeldLegs<J extends MatrixJob>(
	repo: string,
	runId: number,
	jobs: readonly J[],
	{ nowMs, whole }: { nowMs: number; whole: boolean }
): CapHeldLeg[] {
	load(nowMs);
	prune(nowMs);
	const out: CapHeldLeg[] = [];
	for (const f of matrixFamilies(jobs, { nowMs, whole })) {
		if (!f.fresh) continue;
		const key = matrixCapKey(repo, runId, f.key);
		let entry = capped.get(key);
		if (
			!entry &&
			f.running > 0 &&
			f.running >= f.peak &&
			f.queued.some((j) => idleBeside.has(`${repo}#${j.id}`))
		) {
			entry = { cap: f.peak, seenAtMs: nowMs };
			capped.set(key, entry);
			persist(repo, runId, f.key, f.peak, nowMs);
		}
		if (!entry) continue;
		if (f.peak > entry.cap) {
			entry.cap = f.peak;
			persist(repo, runId, f.key, f.peak, nowMs);
		}
		entry.seenAtMs = nowMs;
		const free = Math.max(0, entry.cap - f.running);
		const order = [...f.queued].sort((a, b) => a.id - b.id);
		for (const j of order.slice(free)) {
			out.push({ id: j.id, name: j.name, family: f.base, running: f.running, cap: entry.cap });
		}
	}
	return out;
}

/** One log line per newly held family, said ONCE per run and family. */
export function announceCapHeld(
	held: readonly ({ repo: string; runId: number } & CapHeldLeg)[],
	nowMs = Date.now()
): void {
	for (const [k, at] of announced) if (nowMs - at > ZOMBIE_MS) announced.delete(k);
	const byFamily = new Map<string, ({ repo: string; runId: number } & CapHeldLeg)[]>();
	for (const h of held) {
		const k = `${h.repo}#${h.runId}#${h.family}`;
		if (announced.has(k)) continue;
		if (!byFamily.has(k)) byFamily.set(k, []);
		byFamily.get(k)!.push(h);
	}
	for (const [k, legs] of byFamily) {
		announced.set(k, nowMs);
		const { repo, runId, family, running, cap } = legs[0];
		logger.info(
			`[dispatch-tick] not minting for ${legs.length} queued leg(s) of ${repo} run ${runId} ` +
				`${family}: its max-parallel is full (${running}/${cap} running; learned from an idle ` +
				`runner GitHub would not give a leg) — said ONCE per run: ` +
				legs
					.slice(0, 5)
					.map((l) => l.name ?? String(l.id))
					.join(', ')
		);
	}
}
