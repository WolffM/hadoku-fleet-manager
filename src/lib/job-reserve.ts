/**
 * What a job is reserved at — the default, the per-repo/per-node answer
 * shape, and the pure pick between them — moved out of
 * `src/runners/ephemeral-slice.ts` and `ephemeral-shared.ts` (wave clean-1
 * lane C/D, cut (iii)). `jobReserve` is pure and `scripts/check-warm-canary.mjs`
 * (observation) needs the same answer `admitMint` (ci-scheduling) does, so
 * config is the one layer both can legally reach. Both files re-export every
 * name here under its original path.
 *
 * `unitMemoryMaxMb` moved here too (wave clean-2 lane C, cut (iii)): it is
 * pure over `JOB_RESERVE_DEFAULT_MB` alone, and `check-warm-canary.mjs` needs
 * the identical per-unit cap the dispatcher's own sizing computes — the same
 * reason `jobReserve` is here rather than in `ephemeral-slice.ts`.
 */
import { jobKind } from './job-kind.js';
import { ciCeilingMb, type CeilingInputs } from './node-resources.js';

/**
 * What a job is RESERVED at when nothing has measured it.
 *
 * Deliberately NOT the per-unit cap any more. The two were one number until
 * 2026-09-14 — `Math.min(jobP95Mb ?? unitMaxMb, unitMaxMb)` — and that was fine
 * only while the cap happened to sit in the middle of the measured band. The
 * cap is now the slice's own ceiling (`unitMemoryMaxMb`), and a node
 * reserving ~13.8 GB for an unmeasured job would admit exactly one mint and
 * queue everything else: the 2026-09-01 shape, where 13 jobs sat queued while
 * dispatch logged "no node can take this job right now".
 *
 * 4096 is the same number, from the same harvest, for the same reason it was
 * ever chosen: 674 job windows, p95 2,663 MB, max 2,954 MB, so a 4 GB
 * reservation is ~1.4x the worst job ever observed and clears every one of them.
 * It is an ESTIMATE of appetite, which is all a reservation ever was.
 */
export const JOB_RESERVE_DEFAULT_MB = 4096;

/**
 * How much headroom a lower-bound floor needs ABOVE the cap that produced it,
 * before a node's slice counts as clearing it (#76, manager correction
 * 2026-10-02).
 *
 * THE FLOOR IS THE CAP THE JOB WAS KILLED AT, so its true need is STRICTLY
 * above it — "lower bound" means exactly that, not "approximately this". A
 * slice that merely exceeds the floor by a few megabytes is still gambling
 * that the uncapped need happens to land in that gap: claw-2 measured at
 * 6,336 MB against brave-quartet's 6,313 MB floor admitted on a 23 MB
 * margin — a coin flip away from the exact "start and kill" shape (#26) this
 * lane exists to stop, not a cleared floor.
 *
 * 10%. Not measured from a distribution (there isn't one — the whole point of
 * a capped run is that nothing sampled past the cap), so this is a safety
 * margin, not a percentile. Beside `JOB_RESERVE_DEFAULT_MB`'s own precedent:
 * that constant is "an ESTIMATE of appetite", chosen to clear a measured worst
 * case with margin; this one is the same shape of judgement call for a number
 * that cannot be measured past its own ceiling at all.
 */
export const LOWER_BOUND_HEADROOM = 0.1;

/**
 * What a node's slice must reach to clear a lower-bound floor: the floor plus
 * {@link LOWER_BOUND_HEADROOM}. `admitMint`'s placement clause refuses a node
 * whose slice ceiling is under it, and check-queue-health's drain hold
 * (#188) asks the same question to know which nodes could EVER take a job.
 */
export function floorWithHeadroom(floorMb: number): number {
	return Math.ceil(floorMb * (1 + LOWER_BOUND_HEADROOM));
}

/** A repo's derived reserve, as `reconcile --write-coverage` writes it. */
export interface RepoReserve {
	mb: number;
	/** `measured`: this repo's own p95. `fleet-p95`: under the min runs. */
	basis: 'measured' | 'fleet-p95';
	runs: number;
	/**
	 * Was `mb` itself raised to (or backed by) a run that hit a cap — OOM-killed,
	 * or pinned at a node's own ceiling? See `demand-derive.mjs`'s
	 * `deriveJobReserves`, which sets this. Additive; absent means false, the
	 * shape every repo carried before #76. A `true` here means `mb` is a FLOOR,
	 * not a measurement admission can trust as exact — {@link jobReserve} and
	 * `admitMint`'s placement clause both read it.
	 */
	lowerBound?: boolean;
	/**
	 * WHICH JOB the floor belongs to (fleet-manager#187). Keyed by the job's
	 * `GITHUB_JOB`, the name job-metrics records: each capped job's own floor.
	 * Written only beside `lowerBound: true`, and only when every capped row
	 * named its job. See {@link floorForJob} for how placement reads it.
	 */
	jobFloorsMb?: Readonly<Record<string, number>>;
	/** Jobs of this repo seen in the window and never capped (#187). */
	unclippedJobs?: readonly string[];
	/**
	 * GitHub's display name -> the `GITHUB_JOB` it ran as (#190), for every
	 * display name that is not its own job id. OBSERVED, never parsed: each
	 * pair is one job that GitHub listed under the display name and whose own
	 * job-metrics row named its `GITHUB_JOB`, joined on the JIT runner that
	 * ran it. See `jobNameAliases` in `scripts/lib/demand-derive.mjs`.
	 */
	jobNames?: Readonly<Record<string, string>>;
}

/** One repo's proven floor, as placement holds it (`NodeState.requiredMbByRepo`). */
export interface RepoFloor {
	mb: number;
	lowerBound: boolean;
	jobFloorsMb?: Readonly<Record<string, number>>;
	unclippedJobs?: readonly string[];
	jobNames?: Readonly<Record<string, string>>;
}

/**
 * The floor ONE queued job must clear, from its repo's proven floor
 * (fleet-manager#187). `undefined` means this job carries no floor at all.
 *
 * A repo floor used to gate every job of the repo: bomberman's `game-check`
 * ran into a 13,830 MB ceiling on 2026-11-29, and its ~2.2 GB `update` job was
 * then refused on five claws for "needing" over 13.6 GB. A capped run proves
 * something about the job that ran, not about its siblings. So:
 *
 *   - a job with its own floor clears that floor;
 *   - a job seen in the window and never capped carries none, like a job
 *     of any ordinary repo;
 *   - a job name the metrics have never seen keeps the repo floor. The
 *     dispatcher holds GitHub's display name and job-metrics holds
 *     `GITHUB_JOB`; they differ for a job with `name:`, and "I could not
 *     match it" must never admit a job a slice cannot hold.
 *
 * A DISPLAY NAME IS RESOLVED TO ITS JOB ID FIRST (#190). The floors are keyed
 * on `GITHUB_JOB`; the dispatcher holds what GitHub displays, and the two
 * differ for every matrix job (`publish (game-ui, NPMJS_GAME_UI)` runs as
 * `publish`) and every job with a `name:` (`judge forge-jvm` runs as
 * `forge-jvm-judge`). Folding the display name by its shape caught only the
 * numbered matrix suffix, so on 2026-12-01..02 cardtable's publish matrix,
 * judge and redeploy jobs fell to the repo's 8192 MB floor and were refused
 * hundreds of times a day on every node whose slice was under ~9 GB. So the
 * name is looked up in `jobNames`, the display-name -> job-id pairs the
 * coverage roster OBSERVED, and a name found there is asked only as the job
 * it ran as. Only a name with no observed pair is asked as itself, then as
 * its {@link jobKind} (`unit (1/2)` -> `unit`): a shard of a job that has run
 * before, under values this window has not seen. Anything still unmatched
 * keeps the repo floor, marked `unseen`.
 *
 * AN UNSEEN JOB'S REPO FLOOR IS A HOLD, NOT A VERDICT (#187, 2026-12-03). The
 * repo floor was made by OTHER jobs' capped runs, and a job that cannot run
 * is never measured, so it can never earn a name of its own: dataplatform's
 * first `Static Analysis` (labels `avx2`, two carriers) sat 7 h under its
 * siblings' 8,192 MB floor. So `unseen` tells placement the floor is only a
 * guess about an alias it has not observed, which {@link UNSEEN_JOB_FLOOR_HOLD_SEC}
 * of queue time lifts. A roster with no split (`jobFloorsMb` absent) cannot
 * say which job was capped, so its floor is never `unseen`; neither is a job
 * whose name is unknown.
 */
export function floorForJob(
	own: RepoFloor | undefined,
	jobName: string | undefined
): { mb: number; job?: string; unseen?: true } | undefined {
	if (!own?.lowerBound) return undefined;
	const floors = own.jobFloorsMb;
	if (jobName !== undefined && floors) {
		const ranAs =
			own.jobNames && Object.hasOwn(own.jobNames, jobName) ? own.jobNames[jobName] : undefined;
		for (const name of ranAs !== undefined ? [ranAs] : new Set([jobName, jobKind(jobName)])) {
			const jobMb = Object.hasOwn(floors, name) ? floors[name] : undefined;
			if (typeof jobMb === 'number') return { mb: jobMb, job: name };
			if (own.unclippedJobs?.includes(name)) return undefined;
		}
		return { mb: own.mb, unseen: true };
	}
	return { mb: own.mb };
}

/**
 * How long a job with no history of its own is held to its repo's floor
 * before it places as an ordinary job (#187). See {@link floorForJob}.
 *
 * The floor guards one case: a capped job queued under a display name the
 * roster has not paired with its `GITHUB_JOB` yet. #190's observed pairs
 * leave that case only for a job whose first run under the name is this
 * one. 600 s gives a node that clears the floor that long to free (the
 * same span as `HEAVY_DOUBLE_HOLD_SEC`, and twice queue-health's 300 s p95
 * floor); past it, a wrong guess costs one capped run, which itself writes
 * the pair that floors the next, while holding on costs the job forever.
 */
export const UNSEEN_JOB_FLOOR_HOLD_SEC = 600;

/**
 * The per-job floor split (#187), or nothing when it is absent or malformed.
 * Nothing means placement applies the repo floor to every job: the shape
 * every roster before #187 had, and the safe answer to a split it cannot
 * trust. Never half a split: a floor map without its unclipped list would
 * still be safe, but a list without its map is meaningless.
 */
export function jobSplitOf(r: {
	jobFloorsMb?: unknown;
	unclippedJobs?: unknown;
	jobNames?: unknown;
}): Pick<RepoReserve, 'jobFloorsMb' | 'unclippedJobs' | 'jobNames'> {
	const f = r.jobFloorsMb;
	if (typeof f !== 'object' || f === null || Array.isArray(f)) return {};
	const floors = Object.entries(f as Record<string, unknown>);
	if (!floors.length || !floors.every(([, mb]) => typeof mb === 'number' && mb > 0)) return {};
	const u = r.unclippedJobs;
	if (!Array.isArray(u) || !u.every((j) => typeof j === 'string')) return {};
	// The display-name pairs are optional and read on their own: a malformed
	// map drops only the pairs, which leaves every display name on the
	// exact-name lookup the split had before #190.
	const n = r.jobNames;
	const names =
		typeof n === 'object' && n !== null && !Array.isArray(n)
			? Object.entries(n as Record<string, unknown>)
			: [];
	const jobNames =
		names.length && names.every(([, job]) => typeof job === 'string' && job)
			? { jobNames: Object.fromEntries(names) as Record<string, string> }
			: {};
	return {
		jobFloorsMb: Object.fromEntries(floors) as Record<string, number>,
		unclippedJobs: u,
		...jobNames,
	};
}

/** Which answer admission used. The log line carries it as `from=`. */
export type ReserveSource = 'repo' | 'node' | 'default';

/**
 * What admission RESERVES for one queued job on one node — Wave 3g J2.
 *
 * THREE ANSWERS, IN ORDER, and the caller is told which one it got:
 *
 *   1. `repo`    the queued run's repo, from `fleet-runner-coverage.json`'s
 *                `facets[repo].jobP95Mb`. DERIVED from job-metrics, never
 *                declared. The memory axis is the repo (Wave 3d J: 35 %
 *                cross-node spread against 423 % across repos on one node),
 *                so this is the answer the other two only approximate. A
 *                `fleet-p95` basis is still this answer: the repo is covered
 *                and measured as a fleet, it just has too few runs of its own.
 *   2. `node`    the node's hand-set `jobP95Mb` — what every job reserved
 *                before this existed. Reached for a repo the roster has no
 *                figure for (not covered yet, or the file unreadable).
 *   3. `default` {@link JOB_RESERVE_DEFAULT_MB}.
 *
 * CLAMPED TO THE CAP, whichever answered — UNLESS the answer is a LOWER BOUND
 * (#76). `min()` lets an ordinary estimate and the cap disagree only in the
 * safe direction: a reserve above `MemoryMax` promises room the unit is not
 * permitted to use, so trimming it to the cap costs nothing the job could ever
 * have spent. A FLOOR built from capped runs is the opposite case — clamping
 * it down to a cap smaller than the floor would erase the one fact that makes
 * the floor meaningful (that THIS node's ceiling cannot be shown to clear it)
 * before `admitMint` ever sees it, which is the bug this whole mechanism exists
 * to catch. So a lower-bound repo reserve is passed through UNCLAMPED, and
 * `admitMint`'s own placement clause is where it is compared against the cap.
 * The clamp does not change `from` either way.
 */
export function jobReserve(i: {
	repoReserve?: RepoReserve | null;
	nodeJobP95Mb?: number;
	capMb: number;
}): { mb: number; from: ReserveSource; lowerBound: boolean } {
	const usable = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
	const pick: { mb: number; from: ReserveSource; lowerBound: boolean } = usable(i.repoReserve?.mb)
		? { mb: i.repoReserve.mb, from: 'repo', lowerBound: i.repoReserve?.lowerBound === true }
		: usable(i.nodeJobP95Mb)
			? { mb: i.nodeJobP95Mb, from: 'node', lowerBound: false }
			: { mb: JOB_RESERVE_DEFAULT_MB, from: 'default', lowerBound: false };
	return {
		mb: pick.lowerBound ? pick.mb : Math.min(pick.mb, i.capMb),
		from: pick.from,
		lowerBound: pick.lowerBound,
	};
}

/**
 * The per-unit `MemoryMax` for a minted runner: the slice's own ceiling, never
 * a number below it.
 *
 * THE FLAT 4096 KILLED REAL WORK (issue #26). brave-quartet's `wasm-size` job of
 * run 34543150470 was OOM-killed on claw-2 — `oom-kill:constraint=CONSTRAINT_MEMCG`
 * against the unit's own 4 GiB, eight parallel `rustc` processes resident, the
 * largest ~830 MB RSS. GitHub recorded the step as CANCELLED rather than failed,
 * which is the shape you get when the runner is killed out from under the job,
 * so nothing in CI said "out of memory" either. A parallel cargo build and a
 * flat 4 GiB per unit are simply incompatible, and every candidate the original
 * harvest considered (3072 and up) was chosen against a sample that contained no
 * such build.
 *
 * THE OPERATOR'S RULE, 2026-09-12: no hard per-job memory cap; a floor keeps the
 * claw alive. The floor is `minFreeMb`, and it is already expressed — the slice
 * ceiling IS `measured MemTotal − minFreeMb`. So a unit permitted to reach the
 * slice ceiling can consume everything CI is allowed to have and not one byte of
 * what the box needs to stay reachable.
 *
 * WHY A NUMBER AND NOT `infinity`. Two things are lost by dropping the property:
 * the kill stops being ATTRIBUTABLE to a named unit (§12.2 — the difference
 * between a cgroup kill naming `jit-claw-2-…` and an unexplained exit 137), and
 * `MemorySwapMax=0` is the only remaining bound on a runaway, which on claw-1's
 * 7200rpm disk means thrashing instead of failing fast. A cap equal to the
 * ceiling keeps both and can never be the thing that kills a job the slice would
 * have allowed — which is the whole complaint #26 made.
 *
 * SAFE ONLY BECAUSE THE UNIT IS IN THE SLICE. The slice bounds the SUM; this
 * bounds ONE. Raising the per-unit cap without containment would have been the
 * 2026-08-04 outage with extra steps — which is why `--property=Slice=` shipped
 * first, in its own commit, and was verified live before this landed.
 *
 * THIS IS THE CEILING `AdmissionInput.sliceCeilingMb` CARRIES INTO
 * `admitMint` (#76). The two read the same measurement for two different
 * questions: this function grants a RUNNING unit room up to the whole slice
 * because there is no hard per-job cap; `admitMint`'s placement clause asks
 * whether a job's own KNOWN FLOOR (from capped runs) fits inside that same
 * ceiling before the unit is ever spawned. A node that would happily let the
 * unit grow this far is still the wrong node to START a job on whose floor
 * already exceeds it.
 *
 * TOTAL over its inputs, like `JIT_UNIT_MAX_SEC`'s floor. A ceiling that
 * is not a usable positive number falls back to the requested cap: the caller
 * is `dispatchEphemeral`, which refuses to mint on a node whose memory it could
 * not read, so the fallback is unreachable from production — but a builder that
 * throws or emits `MemoryMax=0M` on a bad input would turn one unreadable node
 * into a dead mint, and this runs after the registration exists.
 */
export function unitMemoryMaxMb(o: {
	/** The node's declared `slice.unitMaxMb`. It may only WIDEN the cap. */
	requestedMb?: number | null;
	/** Measured `MemTotal − minFreeMb` for the node the unit will run on. */
	sliceCeilingMb?: number | null;
}): number {
	const requested =
		typeof o.requestedMb === 'number' && o.requestedMb > 0
			? Math.floor(o.requestedMb)
			: JOB_RESERVE_DEFAULT_MB;
	const ceiling =
		typeof o.sliceCeilingMb === 'number' && Number.isFinite(o.sliceCeilingMb)
			? Math.floor(o.sliceCeilingMb)
			: 0;
	return ceiling > 0 ? Math.max(requested, ceiling) : requested;
}

/**
 * THE CAP FOR A MINT OUTSIDE THE DISPATCHER (fleet-manager#211). The canary
 * (`prove-job`) and the floor probe mint their own runners, and both passed no
 * ceiling to {@link unitMemoryMaxMb}, so a claw's unit got the flat 4096 MB
 * fallback that #26 took off every real mint. On 2026-12-03 claw-8's jdk21
 * canary (cardtable forge-e2e: a JVM and chromium) was memcg-OOM-killed at
 * exactly 4 GiB, recorded as a FAIL, and the workload gate withdrew jdk21 from
 * the fastest claw, while the dispatcher runs that same job under ~13.8 GB.
 *
 * A proof must run under the cap production gives the job, or its verdict is
 * about the proof's limit and not about the node. So the caller reads MemTotal
 * off the node with {@link MEM_TOTAL_PROBE} (the `free -m` line the
 * dispatcher's probe reads) and this gives back the dispatcher's number. An
 * unreadable total refuses rather than guess: a guessed cap is how the false
 * FAIL happened. A backstop's cap is its declared allowance, which the caller
 * takes from `backstopUnitMemoryMaxMb` exactly as the dispatcher does.
 */
export const MEM_TOTAL_PROBE = 'free -m | awk \'/^Mem:/{print "MEMTOTAL", $2}\'';

/** The MemTotal (MiB) a {@link MEM_TOTAL_PROBE} reply carries, or null. */
export function parseMemTotalMb(raw: string | null): number | null {
	const m = raw === null ? null : /^MEMTOTAL (\d+)\s*$/m.exec(raw);
	const mb = m ? Number(m[1]) : NaN;
	return Number.isFinite(mb) && mb > 0 ? mb : null;
}

export type MeasuredUnitCap = { ok: true; memoryMaxMb: number } | { ok: false; reason: string };

/** A claw's per-unit `MemoryMax` from a {@link MEM_TOTAL_PROBE} reply: the dispatcher's own answer. */
export function measuredUnitMemoryMaxMb(
	node: string,
	m: (CeilingInputs & { slice?: { unitMaxMb?: number } }) | null | undefined,
	raw: string | null
): MeasuredUnitCap {
	const total = parseMemTotalMb(raw);
	if (total === null) {
		const said = raw === null ? 'no answer' : JSON.stringify(raw.trim().slice(0, 80));
		return {
			ok: false,
			reason: `could not read ${node}'s installed memory (${said}); refusing to cap the unit at a guess`,
		};
	}
	const ceiling = ciCeilingMb(m, total);
	if (ceiling === null || ceiling <= 0) {
		return {
			ok: false,
			reason: `${node}'s measured ${total} MB is not above its floor, so it has no CI ceiling to cap the unit at`,
		};
	}
	return {
		ok: true,
		memoryMaxMb: unitMemoryMaxMb({ requestedMb: m?.slice?.unitMaxMb, sliceCeilingMb: ceiling }),
	};
}
