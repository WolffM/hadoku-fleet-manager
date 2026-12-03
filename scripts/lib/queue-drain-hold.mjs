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
 *
 * A CARRIER IS A NODE THAT COULD EVER TAKE THE JOB, not merely one that offers
 * its labels (#188). bomberman's `game-check` (run 46371935177, 11-30) has its
 * own known floor of 13,596 MB, and placement refuses a node whose slice
 * (`MemTotal − minFreeMb`) is under that floor plus 10%. Only claw-9 clears
 * it; claw-9 was drained, so the run waited 48 minutes behind the drain while
 * this gate counted claw-2/5/6 as carriers and paged. Two static facts drop a
 * carrier, both the dispatcher's own rules read from operator config, never
 * from the dispatcher:
 *
 *   - the manifest's `excludeRepos` names the run's repo;
 *   - the job's floor (`floorForJob`, from coverage) does not fit the node's
 *     `MemTotal − minFreeMb` (`floorWithHeadroom`, MemTotal per `nodeFit`).
 *     Not an `unseen` job's repo floor: placement lifts that one after
 *     `UNSEEN_JOB_FLOOR_HOLD_SEC` (#187), so it is not static.
 *     A node with no known total stays a carrier: an unknown fit must never
 *     hold more.
 *
 * Nothing that changes from tick to tick (free memory, capacity, a slow-tier
 * hold) removes a carrier. Those are the fleet being busy, which pages.
 *
 * A RUN THAT WAS HELD IS AGED FROM THE HOLD'S END (#188). The drain record
 * cannot say so afterwards: every writer prunes lapsed records. On 11-30 the
 * dated drain lifted at 07:59Z and the 08:01:24Z sweep paged five runs that
 * waited up to 19.7 h behind it, `stranded`, before the dispatcher had
 * finished its first pass. So each sweep records the runs it held and until
 * when (`queue-drain-held.json`, this file its one writer), and a later sweep
 * measures such a run from that `until`. The credit is only what was seen: a
 * run no sweep observed as held gets none, and the record keeps a run only
 * while it is still queued (or its repo could not be listed) and its `until`
 * is under {@link MAX_HOLD_WINDOW_MS} old.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { writeFileAtomicSync } from '../../dist/lib/atomic-json.js';
import { satisfiesLabels } from '../../dist/lib/capability-labels.js';
import { nodeOffer } from '../../dist/lib/capability-offer.js';
import { manifest as manifestFile, stateDir } from '../../dist/lib/fleet-paths.js';
import { floorForJob, floorWithHeadroom, jobSplitOf } from '../../dist/lib/job-reserve.js';
import { ciCeilingMb } from '../../dist/lib/node-resources.js';
import { readDrains } from './expected-down.mjs';
import { loadManifest } from './fleet-exec.mjs';

/** The longest drain window (since → until) that may hold a run: two days. */
export const MAX_HOLD_WINDOW_MS = 48 * 60 * 60 * 1000;

/**
 * The drain that holds a run, or `null` when nothing proves one does.
 *
 * `offers`: `[[node, labels, fit?]]`, every node's generous offer. `fit`
 *   (optional) is `{ excludes?: Set<repo>, ceilingMb?: number }`, see
 *   {@link nodeFit}.
 * `drains`: the effective drain state at `nowMs` (`readDrains`).
 * `repo`, `floors`: the run's repo and every repo's proven floor
 *   (`RepoFloor`, see {@link readRepoFloors}). Either absent: no carrier is
 *   dropped on fit.
 *
 * @returns {null | { until: string, nodes: { node: string, kind: string,
 *   reason: string, until: string }[] }} `until` is the soonest end among the
 *   holding drains: the first moment the answer can change.
 */
export function drainHoldOf(queuedJobs, { offers, drains, nowMs = Date.now(), repo, floors }) {
	if (!Array.isArray(queuedJobs) || !queuedJobs.length) return null;
	const holding = new Map();
	for (const job of queuedJobs) {
		const wanted = Array.isArray(job?.labels) ? job.labels.map(String) : null;
		if (!wanted?.length) return null;
		const floor = repo ? floorForJob(floors?.get(repo), job.name) : undefined;
		const carriers = offers.filter(
			([, labels, fit]) => satisfiesLabels(labels, wanted) && couldTake(fit, repo, floor)
		);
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

/** Could a node with this `fit` ever take a job of `repo` with this `floor`? */
function couldTake(fit, repo, floor) {
	if (repo && fit?.excludes?.has(repo)) return false;
	// An unseen job's floor is a hold that queue time lifts (#187), not a
	// static fact: it never drops a carrier.
	if (floor && !floor.unseen && typeof fit?.ceilingMb === 'number')
		return fit.ceilingMb >= floorWithHeadroom(floor.mb);
	return true;
}

/**
 * A node's static fit, from its manifest entry: the repos it excludes and its
 * slice ceiling, `ciCeilingMb` (the dispatcher's probe reads MemTotal live;
 * a declared allowance caps it, so hokon is judged at its 16 GiB slice). MemTotal is `$measured.memTotalMb`; without it, `(ramGb + 1) × 1024`
 * is an UPPER bound, since `ramGb` is the measured total rounded down to a
 * GiB (claw-1 11885 MiB → 11, claw-2 7872 → 7, claw-3 15918 → 15, read with
 * `free -m` on 11-30). An upper bound can only keep a node a carrier, never
 * drop one the dispatcher would admit. Neither field: no ceiling.
 */
export function nodeFit(node) {
	const excludes = new Set(Object.keys(node?.excludeRepos ?? {}));
	const measured = Number(node?.$measured?.memTotalMb);
	const ramGb = Number(node?.ramGb);
	const total = measured > 0 ? measured : ramGb > 0 ? (ramGb + 1) * 1024 : undefined;
	const ceilingMb = ciCeilingMb(node, total);
	return { excludes, ...(ceilingMb !== null ? { ceilingMb } : {}) };
}

/**
 * Every repo's proven floor from coverage (`facets[repo].jobP95Mb`), only for
 * a repo whose figure is a lower bound: the same rule `loadRepoReserves` and
 * the dispatcher's `requiredMbByRepo` apply.
 */
export function readRepoFloors(coverage) {
	const out = new Map();
	for (const [repo, f] of Object.entries(coverage?.facets ?? {})) {
		const r = f?.jobP95Mb;
		if (r?.lowerBound !== true || typeof r.mb !== 'number' || !(r.mb > 0)) continue;
		out.set(repo, { mb: r.mb, lowerBound: true, ...jobSplitOf(r) });
	}
	return out;
}

/**
 * Read the manifest, coverage and the drain file ONCE per sweep, and return
 * the per-run question. The manifest or drain read failing returns a `holdOf`
 * that holds nothing, which is the strict direction, and says why through
 * `log`. Coverage failing only stops the floor from dropping carriers.
 */
export function drainHoldContext(log, nowMs = Date.now()) {
	let offers;
	let drains;
	try {
		const machines = loadManifest().machines ?? {};
		offers = Object.entries(machines).map(([name, node]) => [
			name,
			nodeOffer(node, { eligible: true }),
			nodeFit(node),
		]);
		drains = readDrains(nowMs);
	} catch (err) {
		log(`  could not read the manifest or the drain record: ${err.message} — no run is held`);
		return { holdOf: () => null };
	}
	let floors;
	try {
		floors = readRepoFloors(
			JSON.parse(readFileSync(manifestFile('fleet-runner-coverage.json'), 'utf8'))
		);
	} catch (err) {
		log(`  could not read job floors from coverage: ${err.message} — carriers judged on labels`);
	}
	return {
		holdOf: (repo, queuedJobs, at = nowMs) =>
			drainHoldOf(queuedJobs, { offers, drains, nowMs: at, repo, floors }),
	};
}

const HELD_FILE = 'queue-drain-held.json';
const heldPath = () => join(stateDir(), HELD_FILE);

/**
 * The runs earlier sweeps saw held: `Map<runId, {repo, until}>`. No file is an
 * empty record. An unreadable one is logged and read as empty: no run gets
 * credit it cannot show.
 */
export function readHeldRuns(log) {
	let doc;
	try {
		doc = JSON.parse(readFileSync(heldPath(), 'utf8'));
	} catch (err) {
		if (err?.code !== 'ENOENT')
			log(`  held-run record unreadable (${err.message}) — no run is aged from a past hold`);
		return new Map();
	}
	const out = new Map();
	for (const [id, h] of Object.entries(doc?.runs ?? {})) {
		if (typeof h?.repo === 'string' && Number.isFinite(Date.parse(h?.until)))
			out.set(id, { repo: h.repo, until: h.until });
	}
	return out;
}

/**
 * The record after this sweep. `runs`: this sweep's queued runs (`{repo, id,
 * drainHeld?}`); `unread`: repos whose listing failed, whose entries are kept
 * as they were. A run held now is recorded (or moved) to its hold's `until`.
 */
export function nextHeldRuns(prev, runs, { unread = new Set(), nowMs = Date.now() } = {}) {
	const next = new Map();
	for (const r of runs) {
		const id = String(r.id);
		if (r.drainHeld) next.set(id, { repo: r.repo, until: r.drainHeld.until });
		else if (prev.has(id)) next.set(id, prev.get(id));
	}
	for (const [id, h] of prev) if (!next.has(id) && unread.has(h.repo)) next.set(id, h);
	for (const [id, h] of next) if (nowMs - Date.parse(h.until) > MAX_HOLD_WINDOW_MS) next.delete(id);
	return next;
}

/**
 * When a run's wait began again after a hold that has ended: the recorded
 * `until`, or `undefined` while it is still held or was never seen held.
 */
export function heldUntilOf(held, r, nowMs = Date.now()) {
	if (r.drainHeld) return undefined;
	const h = held.get(String(r.id));
	return h && Date.parse(h.until) <= nowMs ? h.until : undefined;
}

/**
 * One call per sweep, after every run's `drainHeld` is known: set `heldUntil`
 * on each run whose recorded hold has ended, then record this sweep's holds.
 * `unread`: `[{repo}]` whose reads failed, whose entries are kept.
 */
export function carryHolds(runs, { unread = [], log, nowMs = Date.now() }) {
	const prev = readHeldRuns(log);
	for (const r of runs) {
		const until = heldUntilOf(prev, r, nowMs);
		if (until) r.heldUntil = until;
	}
	const unreadRepos = new Set(unread.map((u) => u.repo));
	writeHeldRuns(nextHeldRuns(prev, runs, { unread: unreadRepos, nowMs }), log);
}

/** Persist the record. A failed write is logged: the next sweep gets no credit. */
export function writeHeldRuns(next, log) {
	try {
		writeFileAtomicSync(
			heldPath(),
			`${JSON.stringify(
				{
					$comment:
						'Queued runs ci:queue-health saw held by a dated drain, and until when (#188). ' +
						'A run held here is aged from its `until` once the drain ends. ' +
						'Written only by scripts/lib/queue-drain-hold.mjs.',
					runs: Object.fromEntries(next),
				},
				null,
				2
			)}\n`
		);
	} catch (err) {
		log(
			`  could not write the held-run record: ${err.message} — the next sweep ages from creation`
		);
	}
}

/** One line per held run, for the human output. */
export function describeDrainHold(h) {
	const who = h.drainHeld.nodes.map((n) => `${n.node} ${n.kind}: ${n.reason}`).join('; ');
	return `${h.repo}  run ${h.id}  ${Math.round(h.ageSec / 60)}m  until ${h.drainHeld.until}  (${who})`;
}
