/**
 * A queued run that a PLANNED DRAIN holds is not a casualty (fleet-manager#186).
 *
 * check-queue-health calls a run past the stuck ceiling `stranded`: "the fleet
 * stopped serving and these are the casualties". On 2026-11-29 that paged from
 * 17:51Z until the drain ended, on hadoku-tenhands 46261450439 (`pm2-host,
 * taskauto`). Only hokon offers those labels, and hokon was under the
 * operator's dated cardtable tournament lease, `until 2026-11-30T08:00Z`. The
 * 05:00–09:20Z reds that day were the same shape (dataplatform 46227319651,
 * `av1-nvenc`, hokon only). Dispatch was right not to mint, and nothing an
 * operator could do short of undoing their own hold would have changed it.
 *
 * So a run is HELD when, for every one of its queued jobs, every node that
 * could ever offer that job's labels is under a drain in force that ENDS BY
 * ITSELF. A held run leaves the percentile, the same as a saturated one, and is
 * never `stranded`. It is reported with the drain's reason and end.
 *
 * THE GATE STAYS STRICT IN EVERY OTHER DIRECTION:
 *
 *   - "Could ever offer" is the node's offer from the MANIFEST, generously:
 *     eligible, with no workload gate and no revocation applied. A node that
 *     might carry the label counts as a carrier, so a run held by it waits on
 *     MORE drained nodes, never fewer. It does not ask the dispatcher, which
 *     is the thing this gate must stay independent of.
 *   - A drain with no `until`, or with an `until` that does not parse, holds
 *     NOTHING. A forgotten drain still pages, which is the point of paging.
 *   - A drain whose window is longer than `MAX_HOLD_WINDOW_MS` holds nothing.
 *     A long lease that manufactures held runs would let the gate get EASIER
 *     to pass the worse things get (AGENTS.md). Run that long and it pages.
 *   - Once `until` passes, `effectiveDrains` drops the record, and the run
 *     counts again on the next sweep.
 *   - An unread job list, a job with no labels, or a label set no node
 *     offers is never held: nothing proves a drain is what it waits on.
 *   - An unreadable drain file or manifest holds nothing. The caller logs why.
 */
import { satisfiesLabels } from '../../dist/lib/capability-labels.js';
import { nodeOffer } from '../../dist/lib/capability-offer.js';
import { readDrains } from './expected-down.mjs';
import { loadManifest } from './fleet-exec.mjs';

/** The longest drain window (since → until) that may hold a run: two days. */
export const MAX_HOLD_WINDOW_MS = 48 * 60 * 60 * 1000;

/**
 * The drain that holds a run, or `null` when nothing proves one does.
 *
 * `offers`: `[[node, labels]]`, every node's generous offer.
 * `drains`: the effective drain state at `nowMs` (`readDrains`).
 *
 * @returns {null | { until: string, nodes: { node: string, kind: string,
 *   reason: string, until: string }[] }} `until` is the soonest end among the
 *   holding drains: the first moment the answer can change.
 */
export function drainHoldOf(queuedJobs, { offers, drains, nowMs = Date.now() }) {
	if (!Array.isArray(queuedJobs) || !queuedJobs.length) return null;
	const holding = new Map();
	for (const job of queuedJobs) {
		const wanted = Array.isArray(job?.labels) ? job.labels.map(String) : null;
		if (!wanted?.length) return null;
		const carriers = offers.filter(([, labels]) => satisfiesLabels(labels, wanted));
		if (!carriers.length) return null;
		for (const [node] of carriers) {
			const rec = drains?.[node];
			const until = Date.parse(rec?.until ?? '');
			if (!rec || !Number.isFinite(until) || until <= nowMs) return null;
			const since = Date.parse(rec.since ?? '');
			if (!Number.isFinite(since) || until - since > MAX_HOLD_WINDOW_MS) return null;
			holding.set(node, {
				node,
				kind: rec.kind ?? 'maintenance',
				reason: String(rec.reason ?? ''),
				until: rec.until,
			});
		}
	}
	const nodes = [...holding.values()];
	const soonest = nodes.reduce((a, b) => (Date.parse(b.until) < Date.parse(a.until) ? b : a));
	return { until: soonest.until, nodes };
}

/**
 * Read the manifest and the drain file ONCE per sweep, and return the
 * per-run question. Either read failing returns a `holdOf` that holds nothing,
 * which is the strict direction, and says why through `log`.
 */
export function drainHoldContext(log, nowMs = Date.now()) {
	let offers;
	let drains;
	try {
		const machines = loadManifest().machines ?? {};
		offers = Object.entries(machines).map(([name, node]) => [
			name,
			nodeOffer(node, { eligible: true }),
		]);
		drains = readDrains(nowMs);
	} catch (err) {
		log(`  could not read the manifest or the drain record: ${err.message} — no run is held`);
		return { holdOf: () => null };
	}
	return {
		holdOf: (queuedJobs, at = nowMs) => drainHoldOf(queuedJobs, { offers, drains, nowMs: at }),
	};
}

/** One line per held run, for the human output. */
export function describeDrainHold(h) {
	const who = h.drainHeld.nodes.map((n) => `${n.node} ${n.kind}: ${n.reason}`).join('; ');
	return `${h.repo}  run ${h.id}  ${Math.round(h.ageSec / 60)}m  until ${h.drainHeld.until}  (${who})`;
}
