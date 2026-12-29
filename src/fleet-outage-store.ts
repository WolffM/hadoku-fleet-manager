/**
 * The fleet-outage verdict as a state record (fleet-manager#327).
 *
 * `fleet-outage.ts` (observation) is the one writer, once per fast-loop pass.
 * The readers are every alerter that says "could not look at <node>": in this
 * package runner-health's disk, queued-run and offline pages and the
 * schedule-driven convergers (hosting-converge, hosting-verify, provisioning).
 * Outside it, hadoku_site's lease-follower and its could-not-look job gates
 * read it from the package index. On 2026-12-21/22 they all posted per node
 * while the real state was "hokon, the observer, can reach nothing": 101 such
 * Discord lines across the two phases, against one outage verdict this
 * package had already reached.
 *
 * TWO QUESTIONS, ONE RECORD.
 *   - `getFleetOutage()` is the latest pass as judged: who is dark, out of
 *     how many, whether the pass is an outage, whether it has been raised. It
 *     reflects the CURRENT pass even before `RAISE_AFTER`, so an alerter can
 *     hold on the first dark pass instead of the second.
 *   - `fleetOutageHold()` is the shared hold rule: a reason to record a
 *     per-node could-not-look post to the ledger instead of posting it, or
 *     null to post as usual.
 *
 * THE HOLD RULE. Hold while the latest pass is dark, and while the fast loop
 * has been started but has not finished its first pass (the boot window of
 * 12-22 02:55:30Z, when runner-health posted 13 queued runs before any claw
 * had been probed). Do NOT hold on a verdict older than `OUTAGE_STALE_MS`: a
 * fast loop that stopped judging must not mute the alerters forever, which
 * would make the failure quieter the worse it got. Do NOT hold past
 * `BOOT_HOLD_MS` with no verdict either, for the same reason.
 *
 * A held post is not lost. Callers record it to the ledger and do NOT mark
 * the condition paged, so a condition that outlives the outage pages on the
 * first tick after the fleet answers again.
 */

export interface FleetOutageVerdict {
	/** When this pass was judged, ISO. */
	at: string;
	/** The first dark pass of the current dark run, ISO; null when this pass is not dark. */
	since: string | null;
	/** In-service claws unreachable this pass, sorted. */
	dark: string[];
	/** In-service claws this pass judged. */
	total: number;
	/** This pass is an outage: enough of the fleet is dark at once. */
	outage: boolean;
	/** The outage has been raised (`RAISE_AFTER` dark passes in a row, or raised before a restart). */
	raised: boolean;
}

/** Five fast-loop passes. A verdict older than this is not current enough to hold anything. */
export const OUTAGE_STALE_MS = 5 * 60_000;
/** The longest a started fast loop may go without a first pass before the alerters stop waiting on it. */
export const BOOT_HOLD_MS = 5 * 60_000;

/** The last outage episode that ended: the dark run's verdict and the pass that cleared it. */
interface EndedEpisode {
	endedAt: number;
	raised: boolean;
	dark: number;
	total: number;
}

let last: FleetOutageVerdict | null = null;
let lastEnded: EndedEpisode | null = null;
let fastLoopStartedAt: number | null = null;

export function getFleetOutage(): FleetOutageVerdict | null {
	return last;
}

/** Writer: `fleet-outage.ts`, once per fast-loop pass. */
export function setFleetOutage(v: FleetOutageVerdict | null): void {
	if (last?.outage && v && !v.outage)
		lastEnded = {
			endedAt: Date.parse(v.at),
			raised: last.raised,
			dark: last.dark.length,
			total: last.total,
		};
	last = v;
}

/** Writer: `fleet-loop.ts`'s `startFastLoop`. Opens the boot hold until the first pass lands. */
export function noteFastLoopStarted(nowMs: number = Date.now()): void {
	fastLoopStartedAt = nowMs;
}

/**
 * Why a per-node could-not-look post should go to the ledger instead of the
 * channel right now, or null to post it. Pure over the record and the clock.
 *
 * `since` is when the caller's own observation BEGAN (a pass's first probe, a
 * run's start), never when its condition began. A pass that started while the
 * fleet was dark and is judged after the outage ended is still the outage
 * talking: on 2026-12-26 the lease follower's pass sshed to claws during the
 * outage and posted "a host cannot be read" 174 ms after `FLEET OUTAGE over`
 * (hadoku_site#965). Such a pass is held only when the episode was RAISED, so
 * a person read the cause, and only for `OUTAGE_STALE_MS` after it ended. A
 * held post is not marked paged, so a condition still wrong on the next pass
 * (which began after the end) pages as usual.
 */
export function fleetOutageHold(
	nowMs: number = Date.now(),
	opts: { since?: number } = {}
): string | null {
	if (!last) {
		if (fastLoopStartedAt === null || nowMs - fastLoopStartedAt >= BOOT_HOLD_MS) return null;
		return 'held: the fast loop has not probed the fleet since this process started';
	}
	if (nowMs - Date.parse(last.at) > OUTAGE_STALE_MS) return null;
	if (!last.outage) return straddledEpisode(nowMs, opts.since);
	return (
		`held: fleet outage, ${last.dark.length} of ${last.total} in-service claws unreachable ` +
		`in the same pass${last.raised ? '' : ' (not yet raised)'}`
	);
}

function straddledEpisode(nowMs: number, since: number | undefined): string | null {
	if (since === undefined || !lastEnded?.raised) return null;
	if (since >= lastEnded.endedAt || nowMs - lastEnded.endedAt > OUTAGE_STALE_MS) return null;
	return (
		`held: this pass began while the fleet was dark (${lastEnded.dark} of ${lastEnded.total} ` +
		`in-service claws; outage over at ${new Date(lastEnded.endedAt).toISOString()})`
	);
}

/** Test seam. Not part of the supported API. */
export function __resetFleetOutageStoreForTesting(): void {
	last = null;
	lastEnded = null;
	fastLoopStartedAt = null;
}
