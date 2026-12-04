/**
 * toolchain-deferral-streak — a node that is DEFERRED every night never gets
 * its toolchain refresh, and nothing paged on that until now (wave gates2
 * lane F1a, item 1).
 *
 * `fleet converge-toolchain --refresh`'s PASS 2 can mark a node with real
 * work `deferred` for four independent reasons: an operator's own hold,
 * queue pressure, running out of the run's own time budget, or still running
 * jobs when the drain wait ran out (`scripts/lib/refresh-cycle.mjs`;
 * fleet-manager#114). Any ONE deferral is routine — the next
 * night picks it up — but a node whose queue is ALWAYS under pressure at its
 * turn, or that always sorts last before the budget runs out, can be deferred
 * forever and look identical to a node with nothing to do. The 3-day
 * TOLERANCE_MINUTES doctor check (`toolchain-doctor.mjs`) would eventually
 * catch the resulting drift, but only after the tool itself falls behind —
 * this catches the CADENCE having stopped reaching the node at all, which is
 * the earlier and more specific fact.
 *
 * PERSISTED, under `stateDir()`: a streak kept only in memory resets on every
 * mgmt-api restart (several a day), which would turn "deferred N nights
 * running" into "never". Follows the one-writer rule
 * (`scripts/lib/f-guards/f3-one-writer.json`): this file is the sole writer of
 * `toolchain-deferral-streak.json`.
 *
 * THE SAFE DIRECTION, same shape as `lib/known-down.mjs`: a missing or
 * unreadable file reads as "no streak yet" (an empty object), never as a
 * crash and never as "every node is streaking" — under-reporting costs a
 * missed page for one run, over-reporting would be inventing a finding nobody
 * observed.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { stateDir } from '../../dist/lib/fleet-paths.js';
import { writeFileAtomicSync } from '../../dist/lib/atomic-json.js';

/** The file this module alone writes. */
export const DEFERRAL_STREAK_FILE = 'toolchain-deferral-streak.json';

/**
 * A node deferred on MORE than this many consecutive nights pages — i.e. a
 * 4th night running. Three misses is the same slack `TOLERANCE_MINUTES`
 * gives the tool-behind check: long enough that one bad night (an operator's
 * hold, a busy queue) is never a page, short enough that a cadence that has
 * genuinely stopped reaching a node is caught within days.
 */
export const DEFERRAL_STREAK_PAGE_AFTER = 3;

export function deferralStreakPath() {
	return join(stateDir(), DEFERRAL_STREAK_FILE);
}

/**
 * How many nights' reasons a streak keeps: enough to show every night of the
 * one that pages (`DEFERRAL_STREAK_PAGE_AFTER + 1`) and a few beyond it.
 */
export const DEFERRAL_REASONS_KEPT = 7;

/**
 * THE REASON IS KEPT WITH THE COUNT (fleet-manager#209). The file held a bare
 * count until 2026-12-04, and the cycle's per-node reason went only to stderr,
 * which mgmt-api's execFile discards. claw-8 then paged on its fourth night
 * with nothing anywhere saying why any of the four happened, and the page
 * could only list the reasons a deferral MIGHT have. Each entry is now
 * `{ nights, reasons: [{ at, reason }] }`, newest last.
 *
 * A legacy bare count still reads, as that many nights with no reasons: the
 * page then says those nights were not recorded rather than inventing one.
 */
function streakOf(v) {
	if (typeof v === 'number') {
		return Number.isFinite(v) && v >= 0 ? { nights: v, reasons: [] } : null;
	}
	if (v === null || typeof v !== 'object' || Array.isArray(v)) return null;
	const { nights } = v;
	if (typeof nights !== 'number' || !Number.isFinite(nights) || nights < 0) return null;
	const reasons = Array.isArray(v.reasons)
		? v.reasons.filter((r) => r && typeof r.at === 'string' && typeof r.reason === 'string')
		: [];
	return { nights, reasons: reasons.map(({ at, reason }) => ({ at, reason })) };
}

/**
 * The current per-node streaks. Missing, unreadable, or malformed (not a
 * plain object) all read as "nothing recorded yet" — never a crash, and never
 * silently treated as a reason to page. A malformed entry is dropped.
 */
export function readDeferralStreaks(path = deferralStreakPath()) {
	let raw;
	try {
		raw = JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		return {};
	}
	if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
	const out = {};
	for (const [node, v] of Object.entries(raw)) {
		const st = streakOf(v);
		if (st) out[node] = st;
	}
	return out;
}

/**
 * This run's streaks, from last night's and what PASS 2 decided for each
 * node this run. Pure, so the paging rule is testable without a filesystem.
 *
 * A node `deferred` again EXTENDS its streak by one, and its `reason` (the
 * cycle's own words, or "no reason given" when it had none) is appended. Any
 * other status — `current`, `updated`, `update-failed`, `held`,
 * `expected-down`, `known-down`, `unreadable`, `rechecked`, `swept`,
 * `planned` — means the cycle actually reached a verdict for it this run,
 * which resets the streak: the cadence is not stuck on that node, whatever
 * else is true of it. A node absent from `statuses` this run (an excluded
 * machine, say) simply carries no entry forward — the streak for a node no
 * longer in the fleet is not kept alive by a file nobody prunes.
 */
export function nextDeferralStreaks(previous, statuses, at = new Date().toISOString()) {
	const next = {};
	for (const { node, status, reason } of statuses) {
		if (status !== 'deferred') continue;
		const prev = previous[node] ?? { nights: 0, reasons: [] };
		next[node] = {
			nights: prev.nights + 1,
			reasons: [...prev.reasons, { at, reason: reason || 'no reason given' }].slice(
				-DEFERRAL_REASONS_KEPT
			),
		};
	}
	return next;
}

export function writeDeferralStreaks(streaks, path) {
	// `path ?? deferralStreakPath()`, not a default parameter: the F3 one-writer
	// detector (scripts/lib/f-guards/f3-one-writer.test.mjs) traces a write
	// call's path argument through local `const`/`function` declarations ONLY —
	// a default parameter value is invisible to it, so the real path (the
	// literal `DEFERRAL_STREAK_FILE`, reached through `deferralStreakPath()`)
	// has to be reachable from a `const`.
	const target = path ?? deferralStreakPath();
	mkdirSync(dirname(target), { recursive: true });
	writeFileAtomicSync(target, `${JSON.stringify(streaks, null, 2)}\n`);
}

/**
 * Findings for every node whose streak has crossed the page threshold.
 * `node` is included (never `null`): a deferral streak is specifically about
 * ONE node's cadence, unlike a fleet-wide "nothing was probed" finding. The
 * reason names each recorded night's own reason, and says how many nights
 * predate the record rather than guess at them.
 */
export function deferralStreakFindings(streaks, pageAfter = DEFERRAL_STREAK_PAGE_AFTER) {
	return Object.entries(streaks)
		.filter(([, st]) => st.nights > pageAfter)
		.map(([node, { nights, reasons }]) => {
			const shown = reasons.slice(-nights);
			const unrecorded = nights - shown.length;
			const each = shown.map((r) => `${r.at.slice(0, 10)}: ${r.reason}`);
			if (unrecorded > 0) each.unshift(`${unrecorded} earlier night(s): reason not recorded`);
			return {
				node,
				kind: 'deferral-streak',
				reason:
					`deferred ${nights} night(s) in a row — the toolchain refresh has not reached ` +
					`this node since. Each night: ${each.join('; ')}`,
			};
		});
}
