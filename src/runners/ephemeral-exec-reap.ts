/**
 * The reap half of `ephemeral-exec.ts` (wave 5o lane D split, pure move):
 * sweep `jit-*` registrations whose listener is gone. The JIT mint and the
 * warm (standing) listener moved to `ephemeral-exec-jit.ts` and
 * `ephemeral-exec.ts` respectively — see those files for why.
 */
import { logger } from '../host.js';
import { SWEEP_CONCURRENCY, mapConcurrent } from '../lib/concurrency.js';
import { JIT_PREFIX, parseJitName } from '../lib/jit-naming.js';
import { liveJitUnits, shellQuote } from './ephemeral-exec-jit.js';
import { type GhLike, type ShellLike } from '../lib/fleet-vocabulary.js';

/**
 * `REAP_INTERVAL_MS`/`JIT_REAP_GRACE_MS` moved to `src/lib/jit-reap-cadence.ts`
 * (wave clean-1 lane C/D, cut (iii)): `scripts/reconcile-runner-identity.mjs`
 * (observation) needs the same two numbers. Re-exported here under their
 * original path.
 */
import { JIT_IDLE_LISTENER_MAX_MS, JIT_REAP_GRACE_MS } from '../lib/jit-reap-cadence.js';

/**
 * How often the sweep re-lists a repo that has NOTHING TO REAP (#116).
 *
 * REAP_INTERVAL_MS bounded how often the sweep runs; it did not bound what one
 * sweep costs, and that grew with the roster: 30 repos x 60/hr = 1,800 calls an
 * hour, the largest single spender on HADOKU_SITE_TOKEN, paid whether anything
 * had been minted or not. In the 2026-10-16 18:30-19:15Z window that ended in
 * the fourth blackout in six days it was ~1,350 of the calls.
 *
 * Almost none of them could find anything. An orphan is a `jit-*` registration,
 * and one exists in a repo only if something minted there — so a repo whose
 * last listing held no `jit-*` registration, and that this process has not
 * minted to since, has nothing to reap until someone mints again. The sweep
 * still walks it, every five minutes rather than every minute, because the
 * process that minted may not be THIS one: `fleet prove-job` mints from the
 * CLI, and the previous mgmt-api's mints outlive it (the first sweep after a
 * restart walks every repo, since none has been listed yet).
 *
 *   idle fleet:  30 repos x 12/hr            =   360 calls/hr
 *   each repo holding or minting JIT         +    48 calls/hr while it does
 *
 * THE REAP LATENCY DOES NOT MOVE, and that is a constraint on this number, not
 * luck: it must stay at most JIT_REAP_GRACE_MS - REAP_INTERVAL_MS. A repo that
 * receives a mint from outside this process is then listed BEFORE that mint's
 * grace runs out, the listing shows the `jit-*` name, the repo becomes active,
 * and the orphan goes on the first sweep past its grace — grace + one sweep,
 * as before. `fleet identity`'s UNREAPED_AFTER_MS (grace + two sweeps) depends
 * on exactly that, and `dispatch-pass.test.ts` asserts the inequality.
 */
export const REAP_IDLE_INTERVAL_MS = 5 * 60_000;

/**
 * Reap JIT registrations whose listener is gone — §12.8's sweep, which the rest
 * of this workstream referred to and nothing implemented.
 *
 * WHY A LEAK HERE IS WORSE THAN A LEAK USUALLY IS
 * ------------------------------------------------
 * A registration GitHub can see is a runner GitHub will SCHEDULE ONTO. An
 * orphan does not sit harmlessly in a list: it takes a job, nothing answers,
 * and the job hangs until its timeout. Every successful mint created one of
 * these, because `deleteRunnerByName` was only ever called on failure paths.
 *
 * THE GRACE COMES FROM THE NAME, NOT FROM MEMORY. mgmt-api restarts ~5x a day
 * and the sweep must not treat a 30-second-old mint as an orphan just because
 * the process that made it is gone — that would reap a fleet's worth of healthy
 * runners on every redeploy. The mint epoch is in the name for exactly this, and
 * a name that cannot be parsed is treated as IMMEDIATELY reapable, per §12.8:
 * an unaged name is one we cannot vouch for.
 *
 * A BUSY REGISTRATION IS NEVER TOUCHED, whatever the node says. `busy` comes
 * free in the listing this sweep already makes, and it is the only witness that
 * comes from the party that ASSIGNED the job. The node probe answers wrongly in
 * the quiet direction when it is partial; GitHub's `busy` does not depend on the
 * node being reachable at all. Both have to fail before a running job dies.
 *
 * FAIL-SAFE ON AN UNREACHABLE NODE. If a node cannot be probed we cannot
 * know whether its listeners are alive, so nothing belonging to it is reaped.
 * Deleting a registration whose listener is mid-job kills the job — the exact
 * outage this workstream exists to avoid — and the cost of waiting is one more
 * sweep.
 */
export async function reapJitRunners(
	repos: readonly string[],
	nodes: readonly string[],
	token: string,
	gh: GhLike & { get: (path: string, token: string, repo?: string) => Promise<unknown> },
	sh: ShellLike,
	opts: {
		graceMs?: number;
		nowMs?: number;
		/**
		 * Jobs observed QUEUED this pass. A live idle JIT minted for one of them
		 * past the grace is STRANDED and released (fleet-manager#2); one minted
		 * for any other job is DISPLACED and released too (fleet-manager#173).
		 * Absent, neither is.
		 */
		queuedJobIds?: ReadonlySet<number>;
	} = {}
): Promise<{
	reaped: number;
	kept: number;
	unreachable: string[];
	/**
	 * Every repo whose listing was READ, and whether it held any `jit-*`
	 * registration after this sweep's deletes. A repo whose listing could not be
	 * read is ABSENT, never `heldJit: false` — the caller decides from this which
	 * repos it may leave alone, and "I could not look" must not clean a repo.
	 */
	observed: { repo: string; heldJit: boolean }[];
	/**
	 * Each live unit GitHub reports positively idle (`busy === false`) beside
	 * the still-queued job it was minted for, kept or released: the evidence
	 * matrix-cap.ts learns a `max-parallel` cap from (#294).
	 */
	idleBeside: { repo: string; jobId: number; mintedAtMs: number }[];
}> {
	const graceMs = opts.graceMs ?? JIT_REAP_GRACE_MS;
	const nowMs = opts.nowMs ?? Date.now();

	// Unit name -> the node it runs on, so a release can stop the unit it frees.
	const liveUnits = new Map<string, string>();
	const unreachable: string[] = [];
	await Promise.all(
		nodes.map(async (m) => {
			const probe = await sh(m, 'echo REACHABLE');
			if (probe === null || !probe.includes('REACHABLE')) {
				unreachable.push(m);
				return;
			}
			for (const u of await liveJitUnits(m, sh)) if (!liveUnits.has(u)) liveUnits.set(u, m);
		})
	);

	let reaped = 0;
	let kept = 0;
	const observed: { repo: string; heldJit: boolean }[] = [];
	const idleBeside: { repo: string; jobId: number; mintedAtMs: number }[] = [];
	// BOUNDED, not sequential and not `Promise.all` — the same shape, and the same
	// SWEEP_CONCURRENCY, as the queued-runs poll in dispatch-tick.
	//
	// Sequential was a latency bug with teeth. Every listing here carries a 10s
	// fetch timeout, so at 27 repos one sweep could run 270s while the dispatcher
	// that calls it holds `dispatchInFlight` — 17 ticks skipped, and discovery
	// latency IS queue latency under all-JIT. That is not theoretical: on
	// 2026-09-07 the API slowed under a burst of its own making, 866 of these
	// listings timed out in two hours, and the fleet stopped serving work from
	// 01:56 to 04:08. runner-health missed every 10-minute tick in that window.
	//
	// Six-wide turns the worst case into ~45s and the ordinary case into a round
	// or two. Not unbounded: one token serves this sweep, the poll and
	// runner-health, and a wide simultaneous burst trips GitHub's SECONDARY rate
	// limit, which stalls all three rather than just this one.
	//
	// Counters are plain increments because the event loop is single-threaded —
	// no interleaving can land between the read and the write of `reaped++`. The
	// only thing that changes is the ORDER of the per-repo log lines.
	await mapConcurrent(repos, SWEEP_CONCURRENCY, async (repo) => {
		const list = (await gh.get('/actions/runners?per_page=100', token, repo)) as
			{ runners?: { id: number; name: string; busy?: boolean }[] } | undefined;
		// Held AFTER this sweep: a registration it deleted is not one to come back
		// for, and a failed delete is (it is still there).
		let jitSeen = 0;
		let deletedHere = 0;
		for (const r of list?.runners ?? []) {
			if (!r.name.startsWith(JIT_PREFIX)) continue;
			jitSeen++;
			// BUSY MEANS A JOB IS RUNNING ON IT RIGHT NOW. Deleting the registration
			// under a live job kills the job — the outage this whole sweep exists to
			// avoid — so this is checked before anything else can conclude "orphan".
			//
			// It is a SECOND, INDEPENDENT witness, not a duplicate of the liveUnits
			// check below. That one asks the NODE ("is a unit by this name running?")
			// over ssh, and it answers wrongly in the quiet direction whenever the
			// probe is partial, the glob listing is truncated, or the unit is named
			// something the parser did not expect. This one asks GITHUB, which is the
			// party that assigned the job and the only one that knows a job was
			// accepted. Two sources have to fail together before a job dies.
			//
			// It costs NOTHING. `busy` is already in the listing this sweep performs
			// per repo — the field was simply not read. That matters here more than
			// usual: a listing with a busy runner in it is one that keeps changing,
			// so its ETag rarely answers 304 and the ceiling is the spend — a second
			// call per runner would have been unaffordable at fleet size. See
			// REAP_INTERVAL_MS.
			//
			// `busy` absent is NOT treated as busy: the other guards (live unit,
			// mint-epoch grace) still stand behind it, and treating every listing
			// that omitted the field as busy would disable the sweep entirely the
			// first time GitHub changed its serialisation.
			if (r.busy) {
				kept++;
				continue;
			}
			// Scoped by node, so one unreachable box does not freeze the sweep
			// for the rest of the fleet.
			if (unreachable.some((m) => r.name.startsWith(`${JIT_PREFIX}${m}-`))) {
				kept++;
				continue;
			}
			const parsed = parseJitName(r.name);
			// A live listener is kept unless it is STRANDED: idle (busy was checked
			// above) while the job it was minted for is still queued, and — by the
			// grace below — past any honest mint-to-assignment gap. GitHub assigns a
			// matching idle runner in seconds, so one that has listened this long
			// beside its own job is one GitHub will not give the job to. On
			// 2026-10-23 a hokon mint for hadoku-bomberman registered without
			// `hadoku-builder`, and "already has a runner in flight" held the job
			// off every claw until a hand delete 59 minutes later; nothing else
			// would have cleared it before JIT_IDLE_LISTENER_MAX_MS, six and a half hours.
			// Deleting the registration is NOT the whole release: the unit has to
			// go too, below, because the dispatcher rebuilds "in flight" from live
			// units. A listener that has not yet connected learns of the delete only
			// when it does. On 2026-11-21 (fleet-manager#127) a hokon listener took
			// 46 minutes to print "Connected to GitHub", and its unit held its job
			// "already has a runner in flight" for 35 of them after the release.
			// Only a job-scoped name can say which job it was minted for.
			const stranded =
				liveUnits.has(r.name) && parsed?.jobId != null && opts.queuedJobIds?.has(parsed.jobId)
					? parsed
					: null;
			if (stranded?.jobId != null && r.busy === false) {
				idleBeside.push({ repo, jobId: stranded.jobId, mintedAtMs: stranded.mintedAtMs });
			}
			// IDLE TOO LONG (#116): live, positively idle (`busy === false`, never
			// an absent field), and older than any listener that was ever going to
			// get a job. The unit backstop is five days now; this is the bound an
			// idle listener had before it.
			const idleExpired =
				liveUnits.has(r.name) &&
				r.busy === false &&
				parsed != null &&
				nowMs - parsed.mintedAtMs >= JIT_IDLE_LISTENER_MAX_MS
					? parsed
					: null;
			// DISPLACED (fleet-manager#173): live, positively idle, minted for a
			// real job that was NOT read as queued. GitHub hands a queued job to
			// whichever idle runner of its repo matches first, so the job a unit
			// was minted for usually started on another runner a second before the
			// unit itself did. The unit then waited for the repo's next job and
			// held a slot (and, minted for a heavy job, the heavy hold) until
			// JIT_IDLE_LISTENER_MAX_MS: 74 units and 231 slot-hours fleet-wide
			// 11-23..11-30, claw-8 refused for 2.5 h on 11-27. Released at the same
			// grace as an orphan. Measured: a later job given to such a unit
			// started in 2 s against 9 s on its own fresh mint, 223 jobs in those
			// 6.4 days, ~26 job-minutes in all, against 225 slot-hours held past
			// the grace. A unit whose job IS queued is `stranded` above; the two
			// differ only in the log line. Job id 0 is a proof or floor-probe
			// runner, which waits for a dispatch it makes itself. No queue reading
			// at all is "I could not look", not "not queued": nothing is released.
			const displaced =
				liveUnits.has(r.name) &&
				r.busy === false &&
				!stranded &&
				opts.queuedJobIds !== undefined &&
				parsed?.jobId != null &&
				parsed.jobId > 0
					? parsed
					: null;
			if (liveUnits.has(r.name) && !stranded && !idleExpired && !displaced) {
				kept++;
				continue;
			}
			if (parsed && nowMs - parsed.mintedAtMs < graceMs) {
				kept++;
				continue;
			}
			const res = await gh.write('DELETE', `/actions/runners/${r.id}`, token, undefined, repo);
			if (res.ok) {
				reaped++;
				deletedHere++;
				// GitHub refuses to delete a runner with a job on it, so a delete that
				// succeeded leaves nothing for this unit to finish: stop it, so the
				// same pass's in-flight reconstruction no longer counts it or its slot.
				const unitNode = liveUnits.get(r.name);
				if (unitNode) {
					await sh(
						unitNode,
						`XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user stop ${shellQuote(r.name)} 2>/dev/null || true`
					);
				}
				logger.info(
					stranded
						? `[ephemeral] released stranded registration ${r.name} from ${repo}: idle ` +
								`${Math.round((nowMs - stranded.mintedAtMs) / 60_000)}m beside its still-queued ` +
								`job ${stranded.jobId} — GitHub will not assign it there`
						: idleExpired
							? `[ephemeral] released idle registration ${r.name} from ${repo}: live and idle ` +
								`${Math.round((nowMs - idleExpired.mintedAtMs) / 60_000)}m after its mint, no job came`
							: displaced
								? `[ephemeral] released displaced registration ${r.name} from ${repo}: idle ` +
									`${Math.round((nowMs - displaced.mintedAtMs) / 60_000)}m and its job ` +
									`${displaced.jobId} is no longer queued — another runner took it`
								: `[ephemeral] reaped orphaned registration ${r.name} from ${repo}`
				);
			} else {
				logger.warn(`[ephemeral] failed to reap ${r.name} from ${repo}: ${res.status}`);
			}
		}
		if (Array.isArray(list?.runners)) observed.push({ repo, heldJit: jitSeen > deletedHere });
	});
	if (reaped || unreachable.length) {
		logger.info(
			`[ephemeral] reap: ${reaped} removed, ${kept} kept` +
				(unreachable.length ? `, skipped nodes ${unreachable.join(',')}` : '')
		);
	}
	return { reaped, kept, unreachable, observed, idleBeside };
}

/**
 * How long a JIT unit may outlive GitHub's `completed` for its job. A runner
 * that finished honestly exits within seconds of reporting; ten minutes is
 * far past that and far short of the hour the 2026-11-21 units held.
 */
export const FINISHED_UNIT_GRACE_MS = 10 * 60_000;

/**
 * Stop every live JIT unit whose job GitHub has closed more than
 * FINISHED_UNIT_GRACE_MS ago (`finished`, from the `workflow_job` completed
 * deliveries: runners/dispatch-hint.ts explains the incident). The reap above
 * cannot do this: it walks REGISTRATIONS, and GitHub deletes an ephemeral one
 * when it closes the job, so a unit that outlives its job has nothing left
 * for the reap to find.
 *
 * Only nodes holding a due name are probed, and each name is answered once:
 * `settled` lists the ones to forget (stopped, or already gone). A name on an
 * unreachable node, or one naming no known node, stays for the next sweep —
 * "I could not look" is not "it exited".
 */
export async function stopFinishedUnits(
	nodes: readonly string[],
	sh: ShellLike,
	finished: ReadonlyMap<string, number>,
	nowMs: number
): Promise<{ stopped: string[]; settled: string[]; unreachable: string[] }> {
	const due = new Map<string, string[]>();
	for (const [name, at] of finished) {
		if (nowMs - at < FINISHED_UNIT_GRACE_MS) continue;
		// Longest first: `claw-1` must not claim a `claw-10` unit.
		const node = [...nodes]
			.sort((a, b) => b.length - a.length)
			.find((m) => name.startsWith(`${JIT_PREFIX}${m}-`));
		if (node) due.set(node, [...(due.get(node) ?? []), name]);
	}
	const stopped: string[] = [];
	const settled: string[] = [];
	const unreachable: string[] = [];
	await Promise.all(
		[...due].map(async ([node, names]) => {
			const probe = await sh(node, 'echo REACHABLE');
			if (probe === null || !probe.includes('REACHABLE')) {
				unreachable.push(node);
				return;
			}
			const live = new Set(await liveJitUnits(node, sh));
			for (const name of names) {
				if (live.has(name)) {
					await sh(
						node,
						`XDG_RUNTIME_DIR=/run/user/$(id -u) systemctl --user stop ${shellQuote(name)} 2>/dev/null || true`
					);
					stopped.push(name);
					logger.warn(
						`[ephemeral] stopped ${name} on ${node}: GitHub closed its job ` +
							`${Math.round((nowMs - finished.get(name)!) / 60_000)}m ago and the unit was still running`
					);
				}
				settled.push(name);
			}
		})
	);
	return { stopped, settled, unreachable };
}
