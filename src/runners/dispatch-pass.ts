/**
 * The dispatch pass: turn "this node may mint" into runners that exist.
 *
 * Runs once per dispatcher pass, and only for nodes carrying `ephemeral: true`
 * — every claw since 2026-09-07, so this path serves the fleet's CI. On a fleet where nothing sets it
 * `runDispatchPass` returns immediately and costs one map lookup.
 *
 * WHY THIS IS A SEPARATE PASS FROM setTierEligibility
 * --------------------------------------------------
 * Label toggling is idempotent and stateless: it asks GitHub what the labels
 * are and makes them match. Minting is neither. It creates registrations that
 * outlive the process that made them (§12.8), it must not exceed a cap that is
 * shared with runners GitHub places without asking (B2), and after an mgmt-api
 * restart the truth about what is in flight lives on the NODES, not here.
 * Folding that into the label loop would have hidden all three.
 *
 * SPLIT (wave shrink-1 lane B, 800-line ceiling): the input/output types live
 * in `dispatch-pass-types.ts`, the cross-tick bookkeeping (heavy marks, the
 * reap book, the affinity counters) in `dispatch-pass-state.ts`, the
 * placement order in `dispatch-pass-order.ts`, and the warm half of the
 * heavy hold in `dispatch-pass-warm-heavy.ts`; every real importer resolves
 * each name from the module that actually defines it.
 */
import { logger } from '../host.js';
import { withGhCaller } from '../gh-budget.js';
import { subCadence, __resetSubCadenceKeyForTesting } from '../lib/every.js';
import { mapConcurrent, SWEEP_CONCURRENCY } from '../lib/concurrency.js';
import { planTick, type PendingRun } from './dispatcher.js';
import { type GhLike, type ShellLike } from '../lib/fleet-vocabulary.js';
import {
	mintEphemeralRunner,
	liveJitState,
	retireStrandedJit,
	type LiveJitUnit,
} from './ephemeral-exec-jit.js';
import { reapJitRunners, stopFinishedUnits } from './ephemeral-exec-reap.js';
import { CAP_EVIDENCE_MS, noteIdleBeside } from './matrix-cap.js';
import { FINISHED_TTL_MS, finishedRunners, forgetFinishedRunner } from './dispatch-hint.js';
import { readFinishedRunners } from './finished-runner-log.js';
import { REAP_INTERVAL_MS } from '../lib/jit-reap-cadence.js';
import { JIT_PREFIX, WARM_PREFIX, parseJitName } from '../lib/jit-naming.js';
import { recordCapacityLedger } from './capacity-ledger.js';
import { notePlaced, noteRefusedRuns } from '../admission-verdict-store.js';
import { nodeOf } from './census.js';
import { recordDispatchDay } from './dispatch-daily.js';
import { decisionLogEnabled } from './decision-log.js';
import { JitDecisionBook, recordWarmAssignments } from './decision-log-record.js';
import { liveCooldowns } from './node-cooldown.js';
import { getRatedSpeedModel } from './speed-heavy-cache.js';
import { getTimeLimits, timeLimitNote } from './time-limit.js';
import { noteBurnInSlowMints, withBurnInSlow } from './burn-in-slow.js';
import { makeCapacityOf, toJitObservation } from './dispatch-decision-flatten.js';
import { satisfiesLabels } from './placement-node-state.js';
import { isLaneLabel } from '../lib/capability-labels.js';
import type { HeavyModel } from './heavy-model.js';
import type { DispatchPassInput, DispatchPassResult } from './dispatch-pass-types.js';
import {
	reapBook,
	mintedAtMs,
	reapTargets,
	__resetReapBookForTesting,
	getDispatchAffinitySnapshot,
	recordAffinityPass,
} from './dispatch-pass-state.js';
import { byPriority } from './dispatch-pass-order.js';
import { observeLanes } from './repo-lanes.js';
import { closeWarmBesideHeavy } from './dispatch-pass-warm-heavy.js';
import { isHeavyUnit, recordHeavyUnits } from './heavy-units.js';
import { WarmYieldPass, publishWarmYieldPass } from './warm-yield.js';
import { slotsInFlight } from '../lib/node-resources.js';

/**
 * When the reap last swept, epoch ms. "Not yet this process" until the first
 * sweep marks it.
 *
 * The docblock below says this pass reconstructs its state from the NODES
 * rather than remembering it, because mgmt-api restarts ~5x a day and anything
 * held here is wrong when it matters. This one is deliberate and does not break
 * that rule: it is a rate limiter, not a fact about the fleet. Losing it on
 * restart makes the next pass sweep immediately, which is the SAFE direction —
 * one extra listing per repo, once, versus a missed orphan — and no decision
 * anywhere reads it.
 *
 * `subCadence` (`lib/every.ts`, wave5m lane C) now holds the clock itself —
 * in-memory, global, mark-when-due regardless of outcome, exactly the plain
 * module `let` this replaced: `lastReapMs` was stamped BEFORE the sweep's
 * await (below) so a slow or failed sweep is not retried until the interval
 * passes either, the same "stamped before, not after" shape `subCadence`
 * gives for free. `the reap sweeps on the first pass, then not again on the
 * next tick` (dispatch-pass.test.ts) pins this unmodified.
 */
const REAP_CADENCE_NAME = 'dispatch-pass:reap';

/** Test seam. Not part of the supported API. */
export function __resetReapClockForTesting(): void {
	__resetSubCadenceKeyForTesting(REAP_CADENCE_NAME);
	__resetReapBookForTesting();
}

/**
 * One dispatch pass.
 *
 * State is reconstructed from the nodes at the TOP of every pass rather than
 * carried between them. mgmt-api restarts ~5 times a day and the job that
 * restarts it runs on the pilot node, so anything remembered in this process
 * is wrong at exactly the moment it matters most (B9). The transient units ARE
 * the record.
 */

/** Lowest slot index not currently in use on this node, reserved as it goes. */
function takeFreeSlot(used: Map<string, Set<number>>, node: string): number {
	const slots = used.get(node) ?? new Set<number>();
	used.set(node, slots);
	let i = 0;
	while (slots.has(i)) i++;
	slots.add(i);
	return i;
}

export async function runDispatchPass(
	input: DispatchPassInput,
	token: string,
	gh: GhLike & { get: (path: string, token: string, repo?: string) => Promise<unknown> },
	sh: ShellLike
): Promise<DispatchPassResult> {
	if (!input.order.length) {
		return { minted: 0, failed: 0, skipped: 0, inFlight: 0, reaped: 0 };
	}

	// REAP BEFORE THE EARLY RETURN. A quiet fleet is exactly when orphans
	// accumulate unnoticed, and gating the sweep on there being work to dispatch
	// would mean the sweep never runs on the days it matters most.
	//
	// GATED ON ITS OWN CLOCK, not on the tick. The comment here used to say the
	// sweep was "cheap: one reachability probe and one runner listing per repo",
	// which was true against the ladder's 60s tick and false the moment the
	// dispatcher moved to its own 15s one — same sweep, four times an hour's
	// worth of calls, 6,480/hr against a 5,000/hr budget. See REAP_INTERVAL_MS
	// for the measurement. The dispatcher may look for work as fast as it likes;
	// the reap must not ride along.
	const nowMs = input.nowMs ?? Date.now();
	for (const p of input.pending) observeLanes(p.repo, p.labels);
	const fresh = input.pending.filter((p) => !p.held);
	// `null`, not 0. A pass that did not sweep has NOT observed zero orphans, and
	// collapsing the two would let a sweep that stopped running read for as long
	// as anyone cared to look like a fleet that never leaks.
	let reaped: number | null = null;
	// Marked BEFORE the await (subCadence's own shape), so a slow sweep cannot
	// let the next pass in behind it and double the cost it was gated to bound.
	if (!input.skipReap && subCadence(REAP_CADENCE_NAME, REAP_INTERVAL_MS, nowMs)) {
		const targets = reapTargets(input.repos ?? [], nowMs);
		// Nothing due is a sweep that LOOKED — every repo was read within
		// REAP_IDLE_INTERVAL_MS and held nothing — so it reports 0, not `null`.
		// Skipping the node probe too: it only ever qualifies a listing.
		if (targets.length) {
			const res = await withGhCaller('reap', () =>
				reapJitRunners(targets, input.order, token, gh, sh, {
					nowMs,
					// Only jobs READ as queued this tick: a held entry is the last
					// listing's word, and releasing a unit is not done on hearsay.
					queuedJobIds: new Set([...fresh.map((p) => p.jobId), ...(input.capHeldJobIds ?? [])]),
				})
			);
			reaped = res.reaped;
			for (const e of res.idleBeside) {
				if (nowMs - e.mintedAtMs >= CAP_EVIDENCE_MS) noteIdleBeside(e.repo, e.jobId, nowMs);
			}
			for (const o of res.observed) reapBook.set(o.repo, { listedAtMs: nowMs, heldJit: o.heldJit });
		} else {
			reaped = 0;
		}
		// Units that outlived their job. Outside the `targets` branch: a sweep
		// with no listing due still has to stop them, and the input is the
		// webhook's `completed` deliveries, so this costs no GitHub call.
		// The record on disk, too: the delivery may have reached the other
		// process of the HA pair, or this one before a restart (#203).
		const shared = readFinishedRunners(nowMs, FINISHED_TTL_MS);
		if (shared.unreadable.length)
			logger.warn(
				`[ephemeral] finished-runner record unreadable (${shared.unreadable.join('; ')}): ` +
					'only completions this process received are checked this sweep'
			);
		const finished = finishedRunners(nowMs, shared.finished);
		if (finished.size) {
			const done = await stopFinishedUnits(input.order, sh, finished, nowMs);
			for (const name of done.settled) forgetFinishedRunner(name, nowMs);
		}
	}

	// THE WARM PATH'S JOBS, for the decision log: GitHub handed these straight
	// to a `warm-*` listener, and the listings this tick already read are the
	// only place the dispatcher sees them. Before the early return, because a
	// run whose last job a listener just took has nothing fresh left.
	const warmTaken = (input.runningJobs ?? []).filter((j) => j.runner.startsWith(WARM_PREFIX));
	if (warmTaken.length) {
		const known = input.nodes.map((m) => m.name);
		recordWarmAssignments(warmTaken, (r) => nodeOf(r, known), makeCapacityOf(input.nodes), nowMs);
	}

	// Held entries only matter when something fresh could take their slot, so
	// a pass with nothing fresh has nothing to do.
	if (!fresh.length) {
		return { minted: 0, failed: 0, skipped: 0, inFlight: 0, reaped };
	}

	// Reconstruct in-flight state from the nodes.
	const unitsByNode = new Map<string, string[]>();
	const unitRecordsByNode = new Map<string, LiveJitUnit[]>();
	const usedSlots = new Map<string, Set<number>>();
	await Promise.all(
		input.order.map(async (m) => {
			const { units, slots } = await liveJitState(m, sh);
			unitRecordsByNode.set(m, units);
			unitsByNode.set(
				m,
				units.map((u) => u.name)
			);
			usedSlots.set(m, slots);
		})
	);
	// Reconstructed from the UNIT NAMES, which is the only record that survives
	// an mgmt-api restart (B9). This was previously declared and never populated,
	// so `planTick`'s "a run already being served is never minted for again" was
	// vacuous here — the one caller it exists for. The run id is in the name for
	// exactly this.
	//
	// Slot indices come from the same place. They used to be the mint loop's
	// counter, which restarts at 0 every pass while provisioning runs RESET=1 —
	// so a pass overlapping a live mint would reset the slot underneath it and
	// clobber its config, reproducing §12.16 in the code written to prevent it.
	const inFlightJobIds = new Set<number>();
	const inFlightRunIds = new Set<number>();
	let inFlight = 0;
	// A RUNNER GITHUB GAVE TO A DIFFERENT JOB. Labels are generic, so a runner
	// minted for job X is assigned to whichever matching job GitHub picks; on
	// 2026-10-09 18:46Z three runners minted for three queued verify-run shards
	// all went to a push run's shards. The unit still carries X's id, so X read
	// "already has a runner in flight" for a whole shard while nothing was
	// serving it. A unit whose runner is BUSY (seen running a job in the listings
	// this pass read) while its own job is still QUEUED is serving someone else:
	// X is not in flight. The unit still counts toward its node's load.
	const busyRunners = new Set((input.runningJobs ?? []).map((j) => j.runner));
	const queuedJobs = new Map(fresh.map((p) => [p.jobId, p]));
	let reassigned = 0;
	// A RUNNER THAT CAN NEVER TAKE ITS OWN JOB. Its labels do not satisfy the
	// job's, so GitHub will never assign the two — and holding the job "in
	// flight" kept every other node from taking it for the unit's whole TTL
	// (2026-10-23: a hokon mint registered without `hadoku-builder` after a
	// backstop demote, 49 minutes of ci:queue-health red until a hand delete).
	// The labels are the mint's own stamp on the unit; an unstamped unit is
	// UNKNOWN and keeps the conservative answer. A busy one is serving some other
	// job its labels fit, which the branch above already handles.
	const stranded: { node: string; repo: string; name: string; has: string[]; wants: string[] }[] =
		[];
	for (const [node, units] of unitRecordsByNode) {
		inFlight += units.length;
		for (const { name: u, labels } of units) {
			const parsed = parseJitName(u);
			if (!parsed) continue;
			const job = parsed.jobId !== null ? queuedJobs.get(parsed.jobId) : undefined;
			if (job && busyRunners.has(u)) {
				reassigned++;
				continue;
			}
			const wants = job?.labels ?? [];
			if (job && labels && wants.length && !satisfiesLabels(labels, wants)) {
				stranded.push({ node, repo: job.repo, name: u, has: labels, wants });
				continue;
			}
			// A name from before the job-scoped format has no job id. Block its
			// whole RUN rather than guessing — the conservative direction, and it
			// clears as those units exit.
			if (parsed.jobId === null) inFlightRunIds.add(parsed.runId);
			else inFlightJobIds.add(parsed.jobId);
		}
	}

	if (reassigned) {
		logger.info(
			`[dispatch] ${reassigned} runner(s) minted for a still-queued job are serving another job — ` +
				`those jobs are placed again, not held as in flight`
		);
	}
	for (const s of stranded) {
		const retired = await withGhCaller('reap', () =>
			retireStrandedJit(s.node, s.repo, s.name, token, gh, sh)
		);
		logger.warn(
			`[dispatch] STRANDED ${s.name}: carries ${s.has.join(',')}, its job wants ${s.wants.join(',')} — ` +
				(retired ? 'retired; ' : 'could not be retired; ') +
				'the job is placed again, not held as in flight'
		);
	}

	// Feed live unit counts into admission, so a mint from a PREVIOUS pass — or
	// from before a restart — counts against the cap exactly like one from this
	// pass. Without this the first tick after a restart would mint a second
	// runner for work already being served.
	//
	// THE PROBE COUNTS A JIT JOB'S OWN WORKER, AND SO DID THIS. `standingBusy`
	// arrives as the probe's count of every Runner.Worker on the box (#102, so
	// three Forge shards read busy 3). A running JIT unit IS a Runner.Worker,
	// and its unit is in `liveUnits`; the held warm listener's worker is one
	// too, and its slot is already out of `maxConcurrent` (`mintBudget`). So
	// `liveUnits + standingBusy` charged every JIT job twice and a busy
	// listener three times: on 2026-10-21 claw-1 read `at capacity: 2/2` with
	// one JIT job and an idle listener, claw-3 `3/2` with one job and a busy
	// one, and the fleet served a 20-run fan-out on about half its slots while
	// `fleet traffic` showed every node admitted. The units are the only
	// record of which workers are JIT, and they are listed just above, so the
	// subtraction lives here. Clamped: a unit whose listener is still
	// registering has no worker yet, and a held slot whose listener is missing
	// has none either — neither may drive the count below zero.
	//
	// THE SIBLINGS (`runningJobs`) correct the probe in one direction only. A
	// node runs AT LEAST its visible standing siblings, so `standingBusy` takes
	// the larger of the two — never their sum, since the probe may already have
	// counted them. JIT siblings are skipped there: their units are in
	// `liveUnits` already. A WARM sibling is charged exactly once: through the
	// held slot when the node holds one for it (then it is `warmBusy`, which
	// only the busy RANK reads), and as a standing job when it does not — the
	// 2026-10-08 22:08:09Z replay and the dispatch-tick sibling test are both
	// that second shape, a listener's job the probe has not seen on a node
	// whose fixture holds nothing for it. `heavyJobs` counts every heavy
	// sibling, JIT, warm or standing, because nothing else counts them by name.
	const heavyModel = input.nodes.find((m) => m.heavyModel)?.heavyModel;
	const names = input.nodes.map((m) => m.name);
	const siblings = new Map<string, { standing: number; warm: number; heavy: number }>();
	for (const j of input.runningJobs ?? []) {
		const node = nodeOf(j.runner, names);
		const c = siblings.get(node) ?? { standing: 0, warm: 0, heavy: 0 };
		if (j.runner.startsWith(WARM_PREFIX)) c.warm++;
		else if (!j.runner.startsWith(JIT_PREFIX)) c.standing++;
		if (heavyModel?.isHeavy(j.repo, j.jobName)) c.heavy++;
		siblings.set(node, c);
	}
	// A HEAVY MINT THE LISTINGS HAVE NOT CAUGHT UP WITH. A JIT unit minted for a
	// heavy job is in no listing until GitHub reports its job `in_progress`, so
	// for that window the heavy hold saw nothing there. On 2026-10-30 claw-8 took
	// forge-e2e (1) at 20:40:43; the 20:40:52 tick read it `units: 1,
	// heavyJobs: 0` and put forge-e2e (4) beside it. Both ran at load 52 on 8
	// cores until the watchdog rebooted the node, failing both and the Forge
	// slice it hosted. Such a unit counts as the heavy job it was minted for. A
	// unit seen busy is already counted above by the job it actually runs.
	//
	// AND ONE NO LISTING SHOWS AT ALL: a unit whose job is no longer queued and
	// whose run has nothing left queued is in no listing this pass reads, so
	// the mint-time record (`heavy-units.ts`) says what it was minted for, or
	// what heavy job it could have been handed instead (see the mint loop).
	// The record is read even while the unit's own job is still queued: GitHub
	// may hand it a heavy job of another run at any moment, and a held light
	// job must not make the node read heavy-free.
	if (heavyModel) {
		for (const [node, units] of unitRecordsByNode) {
			for (const { name } of units) {
				if (busyRunners.has(name)) continue;
				const jobId = parseJitName(name)?.jobId;
				const job = jobId == null ? undefined : queuedJobs.get(jobId);
				if (!(isHeavyUnit(name) || (job && heavyModel.isHeavy(job.repo, job.jobName)))) continue;
				const c = siblings.get(node) ?? { standing: 0, warm: 0, heavy: 0 };
				c.heavy++;
				siblings.set(node, c);
			}
		}
	}
	const nodes = input.nodes.map((m) => {
		const sib = siblings.get(m.name);
		const units = unitsByNode.get(m.name)?.length ?? 0;
		const held = m.warmHeld ?? 0;
		const standingBusy = Math.max(0, m.standingBusy - units - held);
		return {
			...m,
			liveUnits: m.liveUnits + units,
			standingBusy,
			...(sib
				? {
						standingBusy: Math.max(standingBusy, sib.standing + Math.max(0, sib.warm - held)),
						warmBusy: (m.warmBusy ?? 0) + Math.min(sib.warm, held),
						heavyJobs: (m.heavyJobs ?? 0) + sib.heavy,
						runningHeavy: m.runningHeavy || sib.heavy > 0,
					}
				: {}),
		};
	});

	// THE LEDGER, before placement mutates `nodes`: what admission charged each
	// node at the start of this pass, beside what it could see, judged by one
	// invariant — `capacity-ledger.ts` says which and why. `observedRunning` is
	// the larger of the probe's Runner.Worker count and the standing + warm
	// siblings the job listings showed, because either one is an observation of
	// a running job and the probe is up to a fast-loop tick stale (the
	// 2026-10-08 22:08 shape: a listener took a shard eleven seconds after the
	// probe). A broken clause is said here every pass; runner-health pages when
	// it stays broken.
	const ledger = recordCapacityLedger(
		nodes.map((n, i) => {
			const sib = siblings.get(n.name);
			const observedRunning = Math.max(
				input.nodes[i].standingBusy,
				(sib?.standing ?? 0) + (sib?.warm ?? 0)
			);
			return {
				node: n.name,
				liveUnits: n.liveUnits,
				probeWorkers: observedRunning,
				standingBusy: n.standingBusy,
				warmHeld: n.warmHeld ?? 0,
				budget: n.maxConcurrent,
				inFlight: slotsInFlight(n),
			};
		}),
		nowMs
	);
	for (const e of ledger.nodes) {
		if (!e.ok) logger.warn(`[dispatch] CAPACITY INVARIANT broken on ${e.node}: ${e.why}`);
	}

	// THE DECISION LOG (T1): planTick tells it each decision as it makes it,
	// and it writes the ones that changed after the mints below. Off, planTick
	// gets no observer at all — the shape the equivalence tests compare against.
	// The cooldown is SHADOW (#103): a placement onto a cooling node is
	// recorded on its decision and logged, and goes ahead.
	const cooling = liveCooldowns.refresh(
		input.nodes.map((m) => m.name),
		nowMs
	);
	const cooldownFor = cooling.size
		? (node: string, repo: string, jobName: string) => {
				const note = liveCooldowns.noteFor(node, repo, jobName, nowMs);
				if (note)
					logger.info(`[cooldown] shadow: would not place ${repo} ${jobName} on ${note.why}`);
				return note;
			}
		: undefined;
	// The time limit is SHADOW too (#77): a placement expected to outlast the
	// job's own `timeout-minutes` is recorded and logged, and goes ahead.
	const limits = getTimeLimits(nowMs);
	const timeLimitFor = limits
		? (node: string, repo: string, jobName: string) => {
				const names = input.nodes.map((m) => m.name);
				const note = timeLimitNote(limits, getRatedSpeedModel(nowMs, names), node, repo, jobName);
				if (note) logger.info(`[time-limit] shadow: would not place ${note.why}`);
				return note;
			}
		: undefined;
	const book = decisionLogEnabled()
		? new JitDecisionBook(nowMs, input.order, input.fingerprintFor, cooldownFor, timeLimitFor)
		: null;
	// WARM YIELD: which full nodes would take a long-waiting job if their idle
	// warm listener gave its slot back (`warm-yield.ts`). It only reads.
	const yieldPass = new WarmYieldPass(nowMs);
	// BURN-IN ON THE SLOW TIER (fleet-manager#205): a job due its daily run on a
	// slow node carries that node into placement.
	const pending = withBurnInSlow(input.pending, nodes, limits, nowMs);
	const plan = planTick(
		byPriority(pending),
		nodes,
		input.order,
		{ jobIds: inFlightJobIds, runIds: inFlightRunIds },
		// The SAME injected clock the reap gate reads (#92). A second
		// `Date.now()` here let a test on a fixed clock read every run as queued
		// for weeks, which clears the slow-tier spill threshold trivially.
		nowMs,
		(o) => {
			book?.observe(toJitObservation(o));
			yieldPass.observe(o);
		}
	);
	publishWarmYieldPass(yieldPass, nowMs);
	let minted = 0;
	let failed = 0;
	// Counted on SUCCESS only, like `minted`: a mint that failed put no runner on
	// the warm node, so counting its placement would credit the term with a job
	// it did not place.
	let mintedViaAffinity = 0;
	let mintedAffinityMoved = 0;
	// #102.4's "say what the rule did" — same SUCCESS-only rule as the affinity
	// counters just above, and for the same reason.
	let mintedHeavy = 0;
	/** Heavy jobs that placed on a node already busy (`busyAtChoice > 0`) because
	 *  no empty node existed — the "a heavy job still places" half of §A.4,
	 *  made visible rather than only asserted in a test. */
	let mintedHeavyOnBusy = 0;
	/** `node@busy` for every SUCCESSFUL mint this pass, in placement order — the
	 *  per-mint busy report §A.4's live check asks for ("the dispatch log shows
	 *  the new busy numbers"), read straight off `MintAction.busyAtChoice`
	 *  rather than re-derived from a post-tick snapshot that would already
	 *  include each job's own increment. */
	const placedEntries: string[] = [];
	/** Nodes a heavy job was SUCCESSFULLY minted on this pass. */
	const mintedHeavyOn: string[] = [];
	const mintedHeavyUnits: string[] = [];

	// CONCURRENT, bounded. Each mint is ~2 s of ssh plus one POST, and serial
	// they stacked: five cardtable jobs on 2026-11-15 20:15 minted at +3, +5, +7,
	// +9 and +11 s from ONE pass, the fifth job waiting 8 s on the other four.
	//
	// What the serial loop guarded, and why it no longer needs to be serial:
	// - CAPACITY is not re-checked per mint. `planTick` allocated every action
	//   against one snapshot before this loop, so mint order never changed
	//   which nodes got work.
	// - THE SLOT INDEX (§12.16: RESET=1 into a live slot wipes its job) is
	//   reserved here, synchronously and in plan order, before any mint awaits,
	//   so two mints on one node cannot share one. Same indices the serial loop
	//   handed out.
	// - SAME-NODE PROVISIONING: each slot is its own directory and unit, and
	//   the one shared thing, the payload, is built under `flock`
	//   (runner-payload.sh `payload_ensure`, fleet-manager#1).
	// The bound is the sweep one: every mint POSTs on the token the poll uses.
	const slots = plan.mint.map((action) => takeFreeSlot(usedSlots, action.node));
	const mintLabels = plan.mint.map((action) => [
		...input.labelsFor(action.node),
		...(action.lanes ?? []),
	]);
	// BEFORE the calls: a mint that fails after GitHub created the registration
	// has still put a `jit-*` name in this repo.
	for (const action of plan.mint) mintedAtMs.set(action.repo, nowMs);
	const outcomes = await mapConcurrent(plan.mint, SWEEP_CONCURRENCY, (action, i) =>
		// `async`, so a THROWING argument (memoryMaxMbFor refusing an unmeasured
		// node, #177) is this mint's rejection and lands in the `.catch` below,
		// rather than escaping synchronously and rejecting every mint's outcome.
		withGhCaller('mint', async () =>
			mintEphemeralRunner(
				{
					node: action.node,
					repo: action.repo,
					runnerName: action.runnerName,
					labels: mintLabels[i],
					slotIndex: slots[i],
					homeDir: input.homeDirFor(action.node),
					tarballUrl: input.tarballUrl ?? null,
					memoryMaxMb: input.memoryMaxMbFor(action.repo, action.node),
					sliceName: input.sliceNameFor?.(action.node) ?? null,
					hostPace: input.hostPaceFor?.(action.node) ?? null,
					sharedCargoHome: input.sharedCargoHomeFor?.(action.node) ?? false,
					ttlSeconds: input.ttlSeconds,
				},
				token,
				gh,
				sh
			)
		).catch((err: unknown) => ({
			// mapConcurrent rejects the whole map on one rejection, which would
			// drop every other mint's outcome on the floor (and their units with
			// it, uncounted). One bad node is one failed mint, as it was serially.
			ok: false as const,
			reason: `mint threw: ${err instanceof Error ? err.message : String(err)}`,
		}))
	);
	// Tallied in PLAN order, so `placed=` reads the same as the serial loop's.
	for (const [i, action] of plan.mint.entries()) {
		const res = outcomes[i];
		book?.minted(action.jobId, action.runnerName, res);
		if (res.ok) {
			minted++;
			notePlaced(action.node, nowMs);
			if (action.viaAffinity) mintedViaAffinity++;
			if (action.affinityMoved) mintedAffinityMoved++;
			if (action.heavy) {
				mintedHeavyOn.push(action.node);
				mintedHeavyUnits.push(action.runnerName);
				mintedHeavy++;
				if (action.busyAtChoice > 0) mintedHeavyOnBusy++;
			} else if (heavyModel && couldTakeHeavy(action.repo, mintLabels[i], fresh, heavyModel)) {
				mintedHeavyUnits.push(action.runnerName);
			}
			placedEntries.push(`${action.node}@${action.busyAtChoice}`);
		} else {
			failed++;
			// The run stays queued and the next pass places it elsewhere. Logged
			// rather than thrown so one bad node cannot stop the pass for the rest.
			logger.warn(`[dispatch] mint failed for ${action.repo} on ${action.node}: ${res.reason}`);
		}
	}
	book?.flush();
	noteBurnInSlowMints(
		plan.mint.filter((_, i) => outcomes[i].ok),
		pending,
		nowMs
	);
	recordHeavyUnits(mintedHeavyUnits, nowMs);
	await closeWarmBesideHeavy(nodes, mintedHeavyOn, heavyModel, nowMs, token, gh, sh);
	// A held run's refusal was said when it was last probed and is said again
	// when it is next probed; repeating it every pass is what the backoff's own
	// log line exists to replace.
	noteRefusedRuns(
		plan.skipped.flatMap((s) =>
			s.kind === 'held'
				? []
				: (s.refusals ?? []).map((r) => ({ ...r, repo: s.repo, runId: s.runId }))
		),
		nowMs
	);
	for (const s of plan.skipped) {
		if (s.kind === 'held') continue;
		logger.info(`[dispatch] skipped run ${s.runId} (${s.repo}): ${s.reason}`);
	}
	if (plan.reserved.length) {
		logger.info(
			`[dispatch] held ${plan.reserved.length} slot(s) for older backed-off run(s) rather than ` +
				`give them to younger jobs; re-reading them next tick: ` +
				plan.reserved.map((r) => `${r.repo}#${r.runId}@${r.node}`).join(', ')
		);
	}
	recordAffinityPass(nowMs, minted, mintedViaAffinity, mintedAffinityMoved);
	recordDispatchDay(nowMs, { minted, failed, mintedViaAffinity });
	if (minted || failed) {
		// THE RECORD for W's after-arm (§5e): the re-cut greps these lines and sums
		// the PER-PASS fields, which survive a restart; the `total-` fields are
		// since process start and do not. Append new fields at the END — the
		// re-cut's parser keys on `name=value`, but a reader eyeballing a pm2 tail
		// should not have to relearn the order.
		const totals = getDispatchAffinitySnapshot().totals;
		logger.info(
			`[dispatch] minted=${minted} failed=${failed} in-flight=${inFlight} ` +
				`via-affinity=${mintedViaAffinity} affinity-moved=${mintedAffinityMoved} ` +
				`total-minted=${totals.minted} ` +
				`total-via-affinity=${totals.mintedViaAffinity} ` +
				`total-affinity-moved=${totals.mintedAffinityMoved} ` +
				// #102.4 — ADDITIVE, appended after every existing token so a reader
				// or a parser keyed on the fields above sees them byte-identical.
				`heavy=${mintedHeavy} heavy-on-busy=${mintedHeavyOnBusy} ` +
				`placed=${placedEntries.join(',')}`
		);
	}
	return {
		minted,
		failed,
		skipped: plan.skipped.filter((x) => x.kind !== 'held').length,
		inFlight,
		reaped,
		unplaceable: plan.skipped.filter((x) => x.kind === 'unplaceable'),
		reserved: [...new Set(plan.reserved.map((r) => `${r.repo}#${r.runId}`))],
	};
}

/**
 * Could GitHub hand a unit minted with `labels` for `repo` one of the heavy
 * jobs queued now? It assigns a runner to ANY queued job its labels cover,
 * not the one it was minted for (`lanes-stop-runner-steals`), so a unit
 * minted for a light job is a heavy job's runner as often as not, and the
 * heavy count then reads its node heavy-free while a Forge shard runs there.
 * Measured 2026-11-20..23 (#103): 124 of 1,068 heavy placements counted
 * fewer heavy jobs on the winner than job-history shows running; of the
 * heavy jobs running in those, 118 were on a runner minted for a light job
 * (cardtable's `e2e-nightly`, lane-forge, taking `forge-e2e` shards).
 */
function couldTakeHeavy(
	repo: string,
	labels: readonly string[],
	queued: readonly PendingRun[],
	heavyModel: HeavyModel
): boolean {
	return queued.some(
		(p) =>
			p.repo === repo &&
			!!p.labels?.length &&
			satisfiesLabels(labels, p.labels) &&
			// satisfiesLabels passes any lane (a node carries none until a mint
			// stamps it); a minted unit does carry its lanes, and GitHub will
			// not give a lane-ci unit a lane-forge job.
			p.labels.filter(isLaneLabel).every((l) => labels.includes(l)) &&
			heavyModel.isHeavy(p.repo, p.jobName)
	);
}
