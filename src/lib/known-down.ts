/**
 * known-down: which fleet nodes runner-health's per-node offline alert is
 * ALREADY handling, so a job that could not read one names it instead of
 * paging it again.
 *
 * WHY THIS EXISTS. One unreachable node produces a "could not look" in every
 * job that sshes to it. Wave gates1 counted 11-12 findings in one morning for
 * one dead claw (site#420, fleet-manager-private#18). On 2026-12-09 claw-3
 * went dark at 00:35Z and paged `@here` from six jobs on top of runner-health's
 * own "needs hands" page (fleet-manager#256). AGENTS.md's rule stands: "I could
 * not look" must never render as "nothing is wrong". A dead node may be named
 * as known down only when runner-health's loud page is ALREADY handling it,
 * never on a declaration this module invents.
 *
 * WHAT IT READS. `runOfflineNodeAlerts` (`src/runner-health-label-floor-nodes.ts`)
 * keeps `runner-down-page.json`, `{ [node]: { since, lastPage? } }`. `since` is
 * the first tick that saw the node continuously down (for an ephemeral claw,
 * the fast loop's probe calling it unreachable: the same ssh these jobs fail
 * on). `lastPage` is when the `@here` "needs hands" page was last DELIVERED.
 * A node counts here in one of two states:
 *
 *   - `paged`: `lastPage` is present and younger than {@link KNOWN_DOWN_MAX_AGE_MS},
 *     the 24 h re-page cadence plus an hour. An older one means the WRITER
 *     stopped (controller passive, loop dead, node retired), not that the node
 *     is still watched, so it stops counting.
 *   - `page-due`: no `lastPage` yet, and `since` is younger than
 *     {@link PAGE_DUE_MS}: runner-health has the node on its 2 h page clock.
 *     Without this, every job that ran in those 2 h paged first: on 12-09
 *     converge-provisioning (01:11Z), reboot-claws (01:41Z), hosting-verify
 *     (02:05Z) and warm-canary (01:30Z) all paged before runner-health did
 *     (02:48Z), each saying the same thing. Bounded on purpose: if no page has
 *     landed by `since + PAGE_DUE_MS` (delivery failed, the page was withheld
 *     for a drain, the writer stopped) the node is no longer known down and
 *     every job reports it again.
 *
 * THE SAFE DIRECTION. A missing, unreadable or malformed record returns
 * nothing for that node, so every caller behaves exactly as it would without
 * this module. Under-reporting costs a redundant finding; over-reporting
 * would be the silencer AGENTS.md forbids.
 *
 * `scripts/lib/known-down.mjs` re-exports this for the ssh-sweep gates; the
 * in-process jobs (`scheduled-converger.ts`, `claw-reboot.ts`) import it here.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { stateDir } from './fleet-paths.js';

/** The file `runOfflineNodeAlerts`'s loud half writes: this module's one read. */
export const DOWN_PAGE_FILE = 'runner-down-page.json';

/** How long a node must be offline, CONTINUOUSLY, before runner-health's loud page fires. */
export const OFFLINE_PAGE_MS = 2 * 60 * 60 * 1000;

/** runner-health re-pages a sustained, undrained outage at most once per this long. */
export const OFFLINE_REPAGE_MS = 24 * 60 * 60 * 1000;

/** A `lastPage` older than this stops counting: the re-page cadence plus an hour of tick jitter. */
export const KNOWN_DOWN_MAX_AGE_MS = OFFLINE_REPAGE_MS + 60 * 60 * 1000;

/**
 * A `since` with no page yet counts for this long: the page clock plus half an
 * hour for the 10-minute tick, the controller's restarts and the post itself.
 * On 12-09 `since` was 00:44:16Z and the page landed 02:48:53Z (2 h 05 min).
 */
export const PAGE_DUE_MS = OFFLINE_PAGE_MS + 30 * 60 * 1000;

/** Named once, so every caller's `knownDown` entry and human line agree. */
export const PAGED_BY =
	'runner-health (per-node offline alert, src/runner-health-label-floor-nodes.ts)';

export interface KnownDown {
	node: string;
	/** ISO time runner-health first saw it continuously down. */
	since: string;
	pagedBy: string;
	state: 'paged' | 'page-due';
	/** `page-due` only: when runner-health's page falls due. */
	pageDueAt?: string;
}

/**
 * Where the record lives. In-process callers pass the HOST's state directory
 * (`host.ts#stateDir`, which runner-health writes through); a script has no
 * host and reads the same location from the environment.
 */
export function knownDownLedgerPath(dir: string = stateDir()): string {
	return join(dir, DOWN_PAGE_FILE);
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Nodes runner-health's offline alert has paged, or has on its page clock.
 *
 * `dir` is the state directory (in-process: the host's); `path` and `now` are
 * for tests. Empty on a missing, unreadable or malformed record: see the header.
 */
export function knownDownNodes(
	opts: { dir?: string; path?: string; now?: number } = {}
): Map<string, KnownDown> {
	const path = opts.path ?? knownDownLedgerPath(opts.dir);
	const now = opts.now ?? Date.now();
	const out = new Map<string, KnownDown>();
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(path, 'utf8'));
	} catch {
		// Missing (nothing has ever been down) or unparseable: excuse nothing.
		// Either way the caller reports every node it could not read.
		return out;
	}
	if (!isRecord(raw)) return out;

	for (const [node, rec] of Object.entries(raw)) {
		if (!node || !isRecord(rec)) continue;
		// A `lastPage` that is there but not a time is a malformed record, not "not paged yet".
		if (rec.lastPage !== undefined && typeof rec.lastPage !== 'string') continue;
		const lastPageMs = typeof rec.lastPage === 'string' ? Date.parse(rec.lastPage) : NaN;
		const sinceRaw = typeof rec.since === 'string' ? rec.since : rec.lastPage;
		const sinceMs = typeof sinceRaw === 'string' ? Date.parse(sinceRaw) : NaN;
		if (!Number.isFinite(sinceMs)) continue;
		const since = new Date(sinceMs).toISOString();
		if (typeof rec.lastPage === 'string') {
			// A page that happened once, long ago, is not a page that is happening now.
			if (!Number.isFinite(lastPageMs) || now - lastPageMs > KNOWN_DOWN_MAX_AGE_MS) continue;
			out.set(node, { node, since, pagedBy: PAGED_BY, state: 'paged' });
			continue;
		}
		// Not paged yet. Counts only while the page is still due.
		if (now - sinceMs > PAGE_DUE_MS) continue;
		out.set(node, {
			node,
			since,
			pagedBy: PAGED_BY,
			state: 'page-due',
			pageDueAt: new Date(sinceMs + OFFLINE_PAGE_MS).toISOString(),
		});
	}
	return out;
}

/** One line a job can print for a node it is not reporting because it is known down. */
export function knownDownNote(entry: KnownDown): string {
	return entry.state === 'page-due'
		? `skipped ${entry.node}: down since ${entry.since}, ${entry.pagedBy} pages it at ${entry.pageDueAt ?? '?'} unless it comes back`
		: `skipped ${entry.node}: down since ${entry.since}, paged by ${entry.pagedBy}`;
}
