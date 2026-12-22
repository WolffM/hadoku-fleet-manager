/**
 * fleet-loop — the fast loop that keeps the fleet serving: probe every node,
 * quarantine and repair the damaged ones, converge standing-registration labels,
 * and hand the JIT dispatcher its input.
 *
 * ONE RULE FOR `hadoku-builder`: a standing registration carries it iff its node
 * is SAFE — not quarantined, not drained, not disqualified by bootcamp
 * (`nodeIsSafe`). The backstop node's label is the backstop controller's (runner-health), under the
 * same rule. Placement among JIT nodes is `runners/traffic.ts`.
 *
 * THIS WAS A PRIORITY LADDER until 2026-09-21. GitHub has no runner priority,
 * so `runner-tiers.json` ranked nodes into tiers and this loop made lower tiers
 * invisible by stripping their label until the ones above filled. The all-JIT
 * conversion left it deciding nothing: every claw mints instead of carrying a
 * label, `carousel` forced every claw tier on, backstops were skipped, and the one
 * signal it still fed the dispatcher was a constant. It was retired, along with
 * the file; a per-node ceiling (thermal or otherwise) is `maxConcurrent`.
 *
 * THE SIGNAL
 * ----------
 * Per-node concurrent job count, read over SSH. NOT the GitHub API: a
 * runner's `busy` flag is per-REGISTRATION, so a claw saturated by work for one
 * repo still reports idle on the other nineteen. Every node is probed as its ci
 * user (`src/lib/node-users.ts`); the local node without ssh (`nodeShell`).
 *
 * FAIL-OPEN, ALWAYS
 * -----------------
 * An unreachable node, an unparseable count, a failed label write — none of
 * them strands capacity. The worst outcome of a bug here must be "we used a
 * node we did not need", never "CI queued because a node was left dark".
 */
import { nodeReservation, type Reservation } from './node-reservation.js';
import { getPm2HostBusy } from './pm2-host-busy-store.js';
import { logger, TOKEN_RETRY_MS } from './host.js';
import { withGhCaller } from './gh-budget.js';
import { coveredRepos } from './lib/covered-repos.js';
import { dispatchEphemeral } from './runners/ephemeral-tick.js';
import { mintsOnDemand } from './lib/node-role.js';
import { isBackstopHeld } from './runners/backstop-hold.js';
import { readDrain } from './runners/drain.js';
import { noteTick } from './lib/liveness.js';
import { every } from './lib/every.js';
// The typed manifest reader and loaders moved to the config layer in wave 5c
// (F1): this file is ci-scheduling/run, and a raw manifest read sitting
// sideways of config is exactly the debt `src/lib/manifest.ts`'s header
// explains. `nodeFailsBootcamp` and `loadResidentRepos` moved OUT to
// `./runners/node-eligibility.ts` in wave 5f (split #2, fleet-loop split) —
// imported from there below, not restated here. `readFleetManifest` is still
// needed directly: the tick reads the manifest once per pass to enumerate
// `allNodes` and hands that same `fleetManifest` to `nodeIsSafe`.
import {
	readFleetManifest,
	loadEphemeralNodes,
	loadBackstopNodes,
	loadNodeCapacity,
} from './lib/manifest.js';
import { probeNode, probeFleet, type ProbeResultLike } from './lib/node-probe.js';
import { markNodeSick, nodeIsSick, sickNodeNames } from './lib/sick-node.js';
import { repairSickNode } from './runners/node-repair.js';
import {
	loadResidentRepos,
	loadRequiredSet,
	nodeIsSafe,
	setNodeEligibility,
	type LabelAction,
	type LabelConvergenceGh,
} from './runners/node-eligibility.js';
import { __setFleetProbeForTesting } from './fleet-probe-store.js';
import { __resetFleetOutageForTesting, observeFleetOutage } from './fleet-outage.js';
import { noteFastLoopStarted } from './fleet-outage-store.js';
import { PM2_HOST_LABEL } from './lib/capability-registry-ids.js';
import { isStopping, trackPass } from './lib/loop-lifecycle.js';

/**
 * The last dispatch input a fast-loop tick built, so the dispatcher can run WITHOUT one.
 *
 * The dispatcher used to be called at the end of `tickFleet`, which tied its
 * cadence to the ladder's. Two loops doing unrelated work at unrelated natural
 * frequencies: the ladder writes labels and re-probes on a 60s rhythm, while
 * discovery latency IS queue latency and wants to be as fast as the API allows.
 *
 * Measured 2026-09-05, JIT jobs against standing ones on the same fleet:
 *   JIT      queue p50 45s   (mint itself: 3s)
 *   standing queue p50  2s
 * The whole difference is waiting for the next tick to look.
 *
 * That coupling also made a LABEL bug read as a queue bug: when carousel and the
 * backstop fought over hokon, the fast-loop tick stretched to a 119s median and
 * dispatch — riding on it — inherited every second.
 *
 * Conditional polling removed the reason to be slow: unchanged listings now cost
 * nothing, so the fleet spends ~480 calls/hr against 5,000 where it once
 * exhausted the budget. What is left is a timer.
 */
let lastDispatchInput: Parameters<typeof dispatchEphemeral>[0] | null = null;
/** One dispatch pass at a time. Two overlapping passes could both mint for the
 *  same run: `dispatch-pass` reconstructs in-flight work from LIVE units, and a
 *  pass that has not spawned yet is invisible to the one beside it. */
let dispatchInFlight = false;
/**
 * A pass asked for while one was running, to start the moment it ends. `full`
 * outranks `triggered`: a timer tick that lands on a webhook-triggered pass must
 * not be swallowed by it, or a stream of hints could keep the full poll — the
 * only thing that sees a job no hint announced — from ever running.
 */
let rerunWanted: 'full' | 'triggered' | null = null;
/** How a hint starts a pass; set by `startFleetLoop` on a controller only. */
let triggerPass: (() => void) | null = null;
/** Hints landing inside this window share one pass: a push queues its jobs together. */
export const TRIGGER_COALESCE_MS = 250;
let triggerTimer: ReturnType<typeof setTimeout> | null = null;

/**
 * What the JIT dispatcher did on its last pass.
 *
 * Exists because mint failures reached NOTHING (handoff §5 item 1): they were a
 * `logger.warn` in dispatch-pass.ts with no report field, no panel and no alert,
 * so a node dead for JIT looked identical to a node with nothing to mint. The
 * 409 name collision ran at ~7% of mints for the pilot's entire life and was
 * found by grepping a pm2 buffer that rolls, not by anything the fleet said.
 *
 * EVERY COUNT IS NULLABLE ON PURPOSE. The fast loop wraps the dispatcher in a
 * `.catch` so a JIT bug cannot stop label toggling — which means a pass that
 * THREW previously rendered the same as a pass that minted nothing. `null` with
 * `error` set is "I could not look"; `0` is "I looked, there was nothing".
 *
 * Defined here, not in `fleet-report-types-dispatch.ts` (wave clean-1 lane C,
 * cut (iii)): this is the fast loop's own in-memory state — `lastDispatch`
 * below is the one mutable copy, `getDispatchSnapshot` its one reader — so
 * the fast loop is the real owner. `fleet-report-types-dispatch.ts` imports
 * and re-exports it from here under its original path.
 */
export interface FleetDispatch {
	/** When the last pass finished. `null` = it has not run since restart. */
	at: string | null;
	/** `null` when the pass threw — see `error`. Never conflate with 0. */
	minted: number | null;
	failed: number | null;
	skipped: number | null;
	inFlight: number | null;
	reaped: number | null;
	/** The throw from the last pass, if it threw. */
	error: string | null;
	/**
	 * Start of the current unbroken run of passes that failed every mint they
	 * attempted. `null` = not currently failing. This is the field that answers
	 * "is this machine dead for JIT", which a single-pass count cannot.
	 */
	failingSince: string | null;
	/** Since process start, so a panel can show a RATE rather than one tick. */
	totals: { minted: number; failed: number };
	/**
	 * The last pass that minted anything. A pass runs every 15s and most mint
	 * nothing even while the fleet is busy, so `minted` read `0` beside eight
	 * jobs in flight (2026-10-25). `null` = nothing minted since restart.
	 */
	lastMintAt: string | null;
	/**
	 * Mints and failures over the trailing hour, cut at `recent.since` — which is
	 * the process start when that is later, so a fresh restart never reads as a
	 * quiet hour.
	 */
	recent: { since: string; minted: number; failed: number };
}

/**
 * The quiet-fleet starting point for {@link lastDispatch} — at module load
 * AND on `__resetFleetLoopForTesting`, which must restart from exactly this,
 * not a hand-copied second literal that can drift from it.
 */
function initialFleetDispatch(): FleetDispatch {
	return {
		at: null,
		minted: null,
		failed: null,
		skipped: null,
		inFlight: null,
		reaped: null,
		error: null,
		failingSince: null,
		totals: { minted: 0, failed: 0 },
		lastMintAt: null,
		recent: { since: new Date().toISOString(), minted: 0, failed: 0 },
	};
}

let lastDispatch: FleetDispatch = initialFleetDispatch();

const RECENT_WINDOW_MS = 60 * 60 * 1000;
/** Passes that minted or failed something, for `recent`. Quiet passes add nothing. */
let recentPasses: { atMs: number; minted: number; failed: number }[] = [];
let dispatchStartMs = Date.now();

/** What the last dispatch pass did, for the Fleet panel. */
export function getDispatchSnapshot(nowMs: number = Date.now()): FleetDispatch {
	const sinceMs = Math.max(dispatchStartMs, nowMs - RECENT_WINDOW_MS);
	const inWindow = recentPasses.filter((p) => p.atMs >= sinceMs);
	return {
		...lastDispatch,
		recent: {
			since: new Date(sinceMs).toISOString(),
			minted: inWindow.reduce((n, p) => n + p.minted, 0),
			failed: inWindow.reduce((n, p) => n + p.failed, 0),
		},
	};
}

/**
 * Fold one pass into the snapshot.
 *
 * Exported for tests: the fast loop reaches this only through a real dispatch,
 * and the state that matters (a failing streak across passes) takes several
 * ticks to express.
 */
export function recordDispatch(
	res: {
		minted: number;
		failed: number;
		skipped: number;
		inFlight: number;
		reaped: number | null;
	} | null,
	error: string | null,
	nowIso: string = new Date().toISOString()
): void {
	const prev = lastDispatch;
	// A pass that threw minted nothing we can vouch for, so it counts as failing
	// — but its COUNTS stay null, because we did not observe them.
	const attemptedAndAllFailed = res ? res.failed > 0 && res.minted === 0 : true;
	lastDispatch = {
		at: nowIso,
		minted: res?.minted ?? null,
		failed: res?.failed ?? null,
		skipped: res?.skipped ?? null,
		inFlight: res?.inFlight ?? null,
		reaped: res?.reaped ?? null,
		error,
		failingSince: attemptedAndAllFailed ? (prev.failingSince ?? nowIso) : null,
		totals: {
			minted: prev.totals.minted + (res?.minted ?? 0),
			failed: prev.totals.failed + (res?.failed ?? 0),
		},
		lastMintAt: res && res.minted > 0 ? nowIso : prev.lastMintAt,
		recent: prev.recent,
	};
	if (res && (res.minted || res.failed)) {
		const atMs = Date.parse(nowIso);
		recentPasses = recentPasses.filter((p) => p.atMs >= atMs - RECENT_WINDOW_MS);
		recentPasses.push({ atMs, minted: res.minted, failed: res.failed });
	}
}

let lastReservation: Reservation = { reserved: false, reason: null, detail: null };

/** What the last tick decided about the priority ladder, for the Fleet panel. */
export function getReservationSnapshot(): Reservation {
	return lastReservation;
}

/**
 * One dispatch pass, between fast-loop ticks, on the ladder's last known facts.
 *
 * Returns a reason rather than throwing or logging on the quiet paths, so the
 * caller can stay silent for the ordinary ones — `no-input` is every tick before
 * the first ladder pass, and `busy` is a pass still running, both normal.
 *
 * The staleness this accepts is bounded and deliberate. `fleetProbe` is up to one
 * fast-loop tick old, so `freeMb` can lag; what actually bounds concurrency is
 * `liveUnits`, and `dispatch-pass` re-reads that from the NODES on every pass.
 * So a second pass sees the first pass's units and stops at the same cap the
 * single-pass design stopped at — the count bound is unchanged, only the memory
 * reading is older. A pass that could not probe returns null and mints nothing.
 */
export async function dispatchBetweenTicks(
	token: string,
	gh: Parameters<typeof dispatchEphemeral>[2],
	dispatch: typeof dispatchEphemeral = dispatchEphemeral,
	mode: 'full' | 'triggered' = 'full'
): Promise<'ok' | 'no-input' | 'busy'> {
	if (!lastDispatchInput) return 'no-input';
	if (dispatchInFlight) {
		if (mode === 'full' || rerunWanted === null) rerunWanted = mode;
		return 'busy';
	}
	dispatchInFlight = true;
	try {
		// `res` is the pass result, `null` its "could not look" answer — see
		// dispatchEphemeral. Passing `res ?? null` with a null error was the bug:
		// the function returned `void`, so EVERY pass recorded a resultless one,
		// `recordDispatch` scored that as attempted-and-all-failed, and the panel
		// pinned `failingSince` to the first pass after each restart forever.
		const input =
			mode === 'triggered' ? { ...lastDispatchInput, triggered: true } : lastDispatchInput;
		const res = await withGhCaller('dispatch-poll', () => dispatch(input, token, gh));
		recordDispatch(res, res ? null : 'no ephemeral node could be probed — see the warnings above');
		return 'ok';
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		// Recorded BEFORE the log line, because the log line is what this whole
		// field exists to stop being the only record. A dispatcher that throws
		// must never take label toggling down with it.
		recordDispatch(null, msg);
		logger.warn(`[fleet-loop] ephemeral dispatch failed (label toggling unaffected): ${msg}`);
		return 'ok';
	} finally {
		dispatchInFlight = false;
		const next = rerunWanted;
		rerunWanted = null;
		if (next && !isStopping()) {
			void trackPass(dispatchBetweenTicks(token, gh, dispatch, next)).catch((err: unknown) => {
				logger.warn(
					`[fleet-loop] queued dispatch rerun threw: ${err instanceof Error ? err.message : String(err)}`
				);
			});
		}
	}
}

/**
 * Start a webhook-triggered pass soon (see runners/dispatch-hint.ts). Returns
 * false when this process runs no dispatcher — a passive host, or a controller
 * whose loop has not started — so the caller can say the hint only waits for a
 * poll that will not come here.
 */
export function requestTriggeredDispatch(): boolean {
	if (!triggerPass) return false;
	if (!triggerTimer) {
		const fire = triggerPass;
		triggerTimer = setTimeout(() => {
			triggerTimer = null;
			fire();
		}, TRIGGER_COALESCE_MS);
		triggerTimer.unref?.();
	}
	return true;
}

/** Test seam. Not part of the supported API. */
export function __setDispatchInputForTesting(
	input: Parameters<typeof dispatchEphemeral>[0] | null
): void {
	lastDispatchInput = input;
}

/** Test seam. Not part of the supported API. */
export function __resetDispatchInputForTesting(): void {
	lastDispatchInput = null;
	dispatchInFlight = false;
	rerunWanted = null;
	triggerPass = null;
	if (triggerTimer) clearTimeout(triggerTimer);
	triggerTimer = null;
}

/**
 * How often to re-assert every node's labels against GitHub even when nothing
 * this loop can see has changed. Moved to `src/lib/fast-loop-cadence.ts`
 * (wave clean-1 lane C/D, cut (iii)): `scripts/reconcile-fleet-runners.mjs`
 * needs the same figure. Re-exported here under its original path.
 */
import { RECONCILE_EVERY_TICKS, FAST_LOOP_SECONDS } from './lib/fast-loop-cadence.js';

/** Ticks since process start. Drives the periodic full reconcile above. */
let tickCount = 0;

/**
 * The label state this loop last converged each node to. Empty after a
 * restart, so the first tick is a full reconcile — which is what makes a
 * restart a valid way to heal drift.
 */
let believedLabel = new Map<string, boolean>();
let started = false;
let tokenRetryMs = TOKEN_RETRY_MS;
/** Test seam: shorten the wait between token reads before the first pass. */
export function __setFastLoopTokenRetryForTesting(ms: number | null): void {
	tokenRetryMs = ms ?? TOKEN_RETRY_MS;
}

/**
 * The two `every()` handles `startFastLoop` creates. Module-level so
 * `__resetFleetLoopForTesting` can stop them — the ORIGINAL `setInterval`s
 * here were never captured at all, so a test suite that called
 * `startFastLoop` more than once leaked an extra pair of live, un-stoppable
 * intervals per call (harmless only because `getToken` in every such test
 * closes over that test's own `done` flag). Stopping them on reset is a
 * strict improvement: no test here asserts on anything a leaked, silenced
 * interval could still affect.
 */
let fastLoopHandle: { stop(): void } | null = null;
let dispatchTimerHandle: { stop(): void } | null = null;

export function __resetFleetLoopForTesting(): void {
	__setFleetProbeForTesting(null);
	__resetFleetOutageForTesting();
	lastDispatch = initialFleetDispatch();
	recentPasses = [];
	dispatchStartMs = Date.now();
	believedLabel = new Map();
	tickCount = 0;
	started = false;
	fastLoopHandle?.stop();
	fastLoopHandle = null;
	dispatchTimerHandle?.stop();
	dispatchTimerHandle = null;
	triggerPass = null;
}

export interface FleetTickResult {
	actions: LabelAction[];
}

/**
 * One pass of the fast loop: probe, quarantine and repair, converge standing
 * labels, and hand the dispatcher its input. Returns what it did so the caller
 * can log one line and tests can assert without stubbing timers.
 */
export async function tickFleet(
	token: string,
	gh: LabelConvergenceGh,
	/** Injectable so the tick is testable. Without it every test sshes for real. */
	probe: (node: string) => Promise<ProbeResultLike | null> = probeNode,
	/**
	 * Whether hokon is currently serving pm2-host work. Passed in because the
	 * caller already holds the runner listing.
	 */
	pm2HostBusy = getPm2HostBusy(),
	/**
	 * Injectable: without it this reads the real wall clock and the real cron
	 * profiles, so a test would assert what time CI happened to run.
	 */
	reserve: (busy: boolean) => Reservation = (busy) => nodeReservation(new Date(), busy),
	/**
	 * Injectable: without it a test that puts a node in the sick set SSHes the
	 * real fleet and runs a real repair against production stores — which is
	 * exactly what happened the first time these tests ran.
	 */
	repair: (node: string) => Promise<boolean> = repairSickNode,
	/**
	 * Injectable: `dispatchEphemeral` shells out to every ephemeral node, so a
	 * unit suite without this needs the fleet powered on.
	 */
	dispatch: typeof dispatchEphemeral = dispatchEphemeral,
	/** Which nodes mint instead of carrying labels. Read ONCE per tick. */
	ephemeralOverride?: ReadonlySet<string>,
	/** Which nodes are BACKSTOPS. Injected for the same reason. */
	backstopOverride?: ReadonlySet<string>
): Promise<FleetTickResult> {
	// Counted BEFORE anything can fail, so a reconcile cannot be starved by
	// ticks that bail. tickCount starts at 0: the first tick is a full reconcile.
	const thisTick = tickCount++;

	const fleetManifest = readFleetManifest();
	const allNodes = Object.keys(fleetManifest?.machines ?? {});
	const fleetProbe = await probeFleet(allNodes, loadNodeCapacity(), probe);
	__setFleetProbeForTesting({
		at: new Date().toISOString(),
		nodes: Object.fromEntries(fleetProbe),
	});

	// SICK-NODE RETIREMENT, before anything else reads eligibility. The probe
	// carries the guard's own verdict. Quarantine first so nothing below can
	// promote the node, then repair — a retired node gets no jobs, so nothing
	// else ever would.
	for (const [node, p] of fleetProbe) {
		if (p.sick) markNodeSick(node);
	}
	for (const node of sickNodeNames()) {
		// Only repair a node we can see; an unreachable one keeps its quarantine.
		if (fleetProbe.get(node)?.reachable) await repair(node);
	}

	// Recorded for the Fleet panel. hokon is a backstop, so the reservation acts
	// through the BACKSTOP (runner-health), not through a write here.
	lastReservation = reserve(pm2HostBusy);

	const ephemeralNodes = ephemeralOverride ?? loadEphemeralNodes();
	const backstopNodes = backstopOverride ?? loadBackstopNodes();
	// Read ONCE per tick, so every node is judged against the same bar.
	const drainedNodes = new Set(Object.keys(readDrain()));
	// QUIET: most of the fleet dark at once is the network or the power, and is
	// named as one event (fleet-outage.ts). A drained or excluded claw may be off
	// on purpose, so only claws in service count.
	await observeFleetOutage({
		manifest: fleetManifest,
		inService: allNodes.filter((n) => {
			const m = fleetManifest?.machines?.[n];
			return (
				!(m?.labels ?? []).includes(PM2_HOST_LABEL) &&
				m?.placement !== 'excluded' &&
				!drainedNodes.has(n)
			);
		}),
		probe: fleetProbe,
	}).catch((err: unknown) =>
		logger.warn(
			`[fleet-outage] not observed this pass: ${err instanceof Error ? err.message : String(err)}`
		)
	);
	const requiredSet = loadRequiredSet();
	const dueReconcile = thisTick % RECONCILE_EVERY_TICKS === 0;

	const actions: LabelAction[] = [];
	for (const node of allNodes) {
		if (backstopNodes.has(node)) continue; // the backstop's label, not ours
		const resident = ephemeralNodes.has(node) ? loadResidentRepos(node) : undefined;
		if (resident !== undefined && resident.length === 0) continue; // nothing standing
		const want = nodeIsSafe(node, drainedNodes, fleetManifest, requiredSet);
		if (!dueReconcile && believedLabel.get(node) === want) continue;
		const act = await setNodeEligibility(node, token, gh, want, resident);
		// Believed only once nothing failed, so a partial write is retried next tick.
		if (!act.failed) believedLabel.set(node, want);
		if (act.changed || act.failed) actions.push(act);
	}

	// CACHED for the dispatcher, which runs on its own faster timer — see
	// `dispatchBetweenTicks`. Recomputing these there would mean a second place
	// deciding them, and re-probing would put an ssh sweep on a 15s timer.
	lastDispatchInput = {
		fleetProbe,
		ephemeral: ephemeralNodes,
		nodes: fleetManifest?.machines ?? {},
		isSick: nodeIsSick,
		repos: coveredRepos(),
		// Standing runners that can take a queued job RIGHT NOW: the non-ephemeral
		// nodes carrying the label. The backstop node carries it only while the backstop controller
		// has promoted it — its own record of that, not a belief about it. EMPTY
		// (the normal all-JIT case) removes the dispatcher's age gate. An
		// ON-DEMAND backstop stands nothing up (#120): promoting it makes it a mint
		// target, which is exactly the case the age gate is removed for.
		standingEligible: new Set(
			allNodes.filter(
				(n) =>
					!ephemeralNodes.has(n) &&
					!mintsOnDemand(fleetManifest?.machines?.[n]) &&
					nodeIsSafe(n, drainedNodes, fleetManifest, requiredSet) &&
					(backstopNodes.has(n) ? isBackstopHeld(n) : true)
			)
		),
	};
	await dispatchBetweenTicks(token, gh, dispatch);

	// Recorded last, after everything above that could throw — a tick that
	// threw must never read as alive. See lib/liveness.ts.
	noteTick('fleet-loop', FAST_LOOP_SECONDS * 1000);
	return { actions };
}

/**
 * Seconds between fast-loop passes: probe, repair, labels. Moved to
 * `src/lib/fast-loop-cadence.ts` (wave clean-1 lane C/D, cut (iii)):
 * `scripts/reconcile-fleet-runners.mjs` needs the same figure. Re-exported
 * here under its original path.
 */

/**
 * Seconds between dispatcher passes. Faster than the loop because discovery
 * latency IS queue latency under all-JIT: nothing starts until a poll finds it
 * (measured 2026-09-05: JIT queue p50 45s against standing 2s, with the mint
 * itself taking 3s — the gap was waiting for the next tick to look).
 * Conditional polling made an unchanged listing free, so ~480 calls/hr fits
 * the 5,000 budget.
 */
export const DISPATCH_SECONDS = 15;

/**
 * Start the fast loop and the dispatcher. Separate from runner-health's
 * 10-minute tick: this one keeps queues short, so it reacts in seconds.
 */
export function startFastLoop(
	getToken: () => string | undefined,
	gh: Parameters<typeof tickFleet>[1],
	/** Test seam: the pass itself, so a test can start the loop without ssh. */
	tick: typeof tickFleet = tickFleet
): void {
	if (started) return;
	started = true;
	// Opens the alerters' boot hold until the first pass judges the fleet.
	noteFastLoopStarted();
	logger.info(
		`[fleet-loop] fast loop every ${FAST_LOOP_SECONDS}s, dispatcher every ${DISPATCH_SECONDS}s`
	);

	// Tick IMMEDIATELY, then on the interval: a restart must not leave the
	// Fleet panel showing every node "unprobed" for the first minute.
	//
	// A boot with the vault still sealed has no token yet (#133). That pass
	// used to return silently and the probe waited a whole interval, so an
	// unseal 5s after boot still left the panel `machines probing…` for a
	// minute. Until the first pass with a token, look again every
	// TOKEN_RETRY_MS, and say once that the loop is waiting — `every()`'s own
	// `tokenWait` owns exactly that bootstrap wait (registering liveness
	// before it, too — see lib/liveness.ts). Once it is satisfied, a LATER
	// tick finding no token (the vault resealing) just skips silently below,
	// the same as before: nothing re-arms a retry, the loop's own cadence
	// looks again at the next interval.
	fastLoopHandle = every(
		'fleet-loop',
		FAST_LOOP_SECONDS * 1000,
		() => {
			const token = getToken();
			if (!token) return;
			return withGhCaller('fleet-loop', () => tick(token, gh))
				.then((r) => {
					for (const a of r.actions) {
						logger.info(
							`[fleet-loop] ${a.direction} ${a.node}: ${a.changed} label(s) changed, ${a.failed} failed`
						);
					}
				})
				.catch((err) => {
					// Fail-open: a broken tick must never strand capacity.
					logger.warn(
						`[fleet-loop] tick threw: ${err instanceof Error ? err.message : String(err)} — leaving labels as-is`
					);
				});
		},
		{
			firstRunMs: 0,
			tokenWait: {
				getToken,
				retryMs: tokenRetryMs,
				onWaiting: () => {
					logger.warn(
						`[fleet-loop] no GitHub token from host yet (vault sealed?) — first probe waits for it, ` +
							`retrying every ${tokenRetryMs / 1000}s`
					);
				},
				onReady: (waitedMs) => {
					logger.info(
						`[fleet-loop] GitHub token arrived after ${Math.round(waitedMs / 1000)}s — probing now`
					);
				},
			},
			// `tickFleet` notes its own liveness at the end of its own success
			// path — see `EveryOptions.noteTick`'s header.
			noteTick: false,
		}
	);

	dispatchTimerHandle = every(
		'dispatch',
		DISPATCH_SECONDS * 1000,
		() => {
			const token = getToken();
			if (!token) return;
			// Fire-and-forget, exactly as before `every()`: `dispatchBetweenTicks`
			// owns ITS OWN overlap guard (`dispatchInFlight`), shared with the
			// direct call `tickFleet` makes at the end of its own pass, so this
			// timer must not ALSO await it — doing so would make `every()`'s guard
			// track a different thing (this timer's own call) than the one that
			// actually matters (every caller of `dispatchBetweenTicks`).
			void trackPass(dispatchBetweenTicks(token, gh)).catch((err: unknown) => {
				// Belt and braces: a timer that can throw would stop dispatching forever.
				logger.warn(
					`[fleet-loop] dispatch timer threw: ${err instanceof Error ? err.message : String(err)}`
				);
			});
		},
		// `runDispatchTick` (dispatch-tick.ts) notes its own liveness — see
		// `EveryOptions.noteTick`'s header.
		{ noteTick: false }
	);

	triggerPass = () => {
		const token = getToken();
		if (!token || isStopping()) return;
		void trackPass(dispatchBetweenTicks(token, gh, dispatchEphemeral, 'triggered')).catch(
			(err: unknown) => {
				logger.warn(
					`[fleet-loop] triggered dispatch threw: ${err instanceof Error ? err.message : String(err)}`
				);
			}
		);
	};
}
