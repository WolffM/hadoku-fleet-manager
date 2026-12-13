/**
 * The queue-health verdict, as pure arithmetic over ages.
 *
 * Separated from `check-queue-health.mjs` so the decision can be asserted
 * without a GitHub token and without a fleet: the whole point of that gate is
 * that it stays honest during an outage, and a rule only exercised during one
 * is a rule nobody has tested.
 */
import { READ_ATTEMPTS, describeReadFailure } from './read-retry-policy.mjs';

/**
 * Seconds a run may sit queued before the fleet is called broken.
 *
 * DERIVED, not chosen. The fleet's measured queue p95 is 161 s
 * (queue-discovery.ts), and the worst LEGITIMATE just-in-time serve is
 * MIN_QUEUED_MS 90 s + a 60 s fast-loop tick + a ~9 s mint, so about 160 s. 300 is a
 * little under twice that, and half `QUEUED_WARN_MINUTES` — so this reddens
 * about five minutes before the alerter pages, which is the gap the
 * 2026-09-01 retro asked for.
 */
export const FAIL_SECONDS = 300;

// READ_ATTEMPTS and describeReadFailure moved to `read-retry-policy.mjs`
// (wave clean-1 lane D, cut (iii) layer debt): a declarative retry count and a
// pure formatter, filed under `config` so capability-seeds.mjs and
// fleet-source.mjs can read the policy without reaching into this file's
// observation-domain verdict arithmetic below. Re-exported here unchanged for
// every existing importer (`runner-var.mjs` among them).

/**
 * Read one repo, retrying a transient failure.
 *
 * `readOnce` and `sleep` are injected so the retry can be exercised with no
 * network and no clock — the whole reason this file is separate from the gate.
 *
 * Returns `{ ok: true, created }` or `{ ok: false, reason }`. There is no third
 * answer: an empty queue is `ok` with an empty list, and that distinction is the
 * one this gate exists to keep.
 */
export function readQueuedWithRetry(
	repo,
	readOnce,
	{ attempts = READ_ATTEMPTS, sleep = () => {}, timeoutMs } = {}
) {
	let reason = 'no attempt was made';
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			return { ok: true, created: readOnce(repo) };
		} catch (err) {
			// The LAST reason wins: it is the one that stood after the blip had a
			// moment to pass, which is the more informative of the two.
			reason = `${describeReadFailure(err, timeoutMs)} (attempt ${attempt}/${attempts})`;
			if (attempt < attempts) sleep();
		}
	}
	return { ok: false, reason };
}

/** `readQueuedWithRetry` for a read that returns a promise (fleet-manager#215). */
export async function readQueuedWithRetryAsync(
	repo,
	readOnce,
	{ attempts = READ_ATTEMPTS, sleep = async () => {}, timeoutMs } = {}
) {
	let reason = 'no attempt was made';
	for (let attempt = 1; attempt <= attempts; attempt++) {
		try {
			return { ok: true, created: await readOnce(repo) };
		} catch (err) {
			reason = `${describeReadFailure(err, timeoutMs)} (attempt ${attempt}/${attempts})`;
			if (attempt < attempts) await sleep();
		}
	}
	return { ok: false, reason };
}

/**
 * How old a stuck run must be before it stops counting as a fresh casualty.
 *
 * THE EXCLUSION HAD AN INVERSION IN IT. Excluding stuck runs from the p95 is
 * right — the two runs queued since 2026-08-17/19 (a deleted branch, a label
 * nothing carries) would pin this gate red forever, and a gate that is always
 * red is one nobody reads. But it made the gate PASS harder the worse the
 * outage got: a 20-minute stall reddens on p95, and an outage long enough to
 * push its casualties past the one-hour line moved them into the excluded
 * bucket and turned the gate green again.
 *
 * Measured 2026-09-07: the fleet served nothing from 01:56 to 04:08, sixteen
 * runs stacked up, and `ci:queue-health` reported `ok: true, queued: 0` for the
 * back half of it.
 *
 * The two cases ARE separable and the data to do it is already here. A zombie is
 * DAYS old and static; a freeze produces runs that crossed the line minutes ago
 * and keeps producing more. 24 h is far below the zombies (20 days when this was
 * written) and far above any real serve, so nothing legitimate lands in between.
 *
 * This does not delay the alarm — p95 still reddens at 300 s. What it fixes is
 * the gate going green again an hour later while the fleet is still down.
 */
export const ZOMBIE_SECONDS = 24 * 60 * 60;

/**
 * Is a queued run waiting because every runner that could take it is BUSY —
 * saturation, not a stall?
 *
 * WHY THIS EXISTS. cardtable's Forge jobs need `jdk21`, which three claws
 * carry, and a Forge job fills its node; with three e2e shards plus forge-jvm
 * per push and verify dispatches on top, a job routinely waits for a shard to
 * finish. On 2026-10-08 that paged @here three times in an hour and a half
 * (p95 497 s, 1609 s, 765 s) — every one a cardtable Forge job, every jdk21
 * claw busy RUNNING Forge. That is a capacity fact, not "the fleet is not
 * serving work", and since the heavy hold (#102) makes a Forge job wait for a
 * free node ON PURPOSE it would page on most pushes.
 *
 * READ FROM GITHUB, never the fleet: `runners` is the repo's own runner
 * listing, and `busy` is GitHub's word that it is running a job. The two
 * stall shapes both fail it — no online runner carrying the labels at all
 * (nothing minted, everything offline), or one sitting IDLE that GitHub is
 * not assigning (the black hole). Saturation needs at least one matching
 * runner and every matching one busy, for EVERY queued job of the run.
 *
 * NOT A WAY OUT OF THE GATE: a saturated run leaves the p95 only. Past the
 * stuck ceiling it is `busyPool` (capacity, reported) only while the claws it
 * waits on are turning over — see wedgedClaws — and `stranded` otherwise, so
 * busy runners wedged on hung jobs still page, at an hour instead of five
 * minutes.
 *
 * AN IDLE BACKSTOP IS A PROMOTION IN FLIGHT, NOT A BLACK HOLE (#115). When the
 * claws are saturated, runner-health promotes the backstop by WRITING the
 * builder label onto its registrations, and GitHub hands an already-queued job
 * to a runner whose labels changed after it queued only lazily. Measured from
 * hokon's own listener log: label refresh at 22:36:01, job offered at
 * 22:48:42 (2026-10-15); 4.7 and 11.5 minutes after the 02:46 promotions on
 * 10-14 and 10-15; 49 s once. Every nightly 02:50 page landed inside that
 * window — the jdk21 claws busy, hokon idle with every label, the job not yet
 * offered. So an idle match that is a BACKSTOP registration does not break
 * saturation, PROVIDED at least one claw matches and every matching claw is
 * busy. With no matching claw the run is not saturated however the backstop
 * looks, so an outage still fails at the 300 s floor; and a backstop that
 * never takes the job is `stranded` at the stuck ceiling like anything else.
 *
 * `queuedJobs`: `[{labels: string[]}]` — the run's jobs with status `queued`.
 * `runners`: `[{name, status, busy, labels: string[]}]`. No queued job (the run
 * is held by `needs:` or approval) is NOT saturation; nor is an unread input.
 * `isBackstop(name)`: whether a registration belongs to a backstop node;
 * omitted, nothing is.
 */
export function isSaturated(queuedJobs, runners, { isBackstop = () => false } = {}) {
	if (!Array.isArray(queuedJobs) || !Array.isArray(runners) || !queuedJobs.length) return false;
	const lower = (xs) => (xs ?? []).map((x) => String(x).toLowerCase());
	return queuedJobs.every((j) => {
		const want = lower(j.labels);
		const matching = runners.filter((r) => {
			if (r.status !== 'online') return false;
			const has = new Set(lower(r.labels));
			return want.every((l) => has.has(l));
		});
		const claws = matching.filter((r) => !isBackstop(r.name));
		return claws.length > 0 && claws.every((r) => r.busy === true);
	});
}

/**
 * How long a job may hold a claw before the claw counts as WEDGED rather than
 * busy: GitHub's default `timeout-minutes`, 360. A job's own timeout is not in
 * the jobs API (and is often an expression, e.g. cardtable's `45 || 75`), so
 * this is the ceiling every job without a longer one runs under. No claw job
 * in the fleet declares longer: cardtable's longest is 90, and the one job
 * that does (watchparty ingest, 490) runs on the backstop, which saturation
 * already leaves out.
 */
export const WEDGED_JOB_SECONDS = 360 * 60;

/**
 * Why a SATURATED run past the stuck ceiling may still be an outage: the busy
 * claws its queued jobs wait on are not turning over (fleet-manager#75).
 *
 * The stuck ceiling exists to catch busy runners wedged on hung jobs. A pool
 * that is busy RUNNING work is capacity: cardtable's Forge runs went red three
 * times in two weeks (41, 111, 21 min) while runner-health said every label
 * was online and the pool busy. So for each queued job, each busy matching
 * claw must have a visible current job (`runningJobs`, by `runner_name`) that
 * started under `wedgedSeconds` ago. Returns the reasons it is NOT simply
 * busy — `[]` means capacity — or `null` when `runningJobs` could not be read,
 * which the caller must treat as wedged: the strict direction.
 *
 * A busy claw with NO visible job is wedged too: JIT registrations are per
 * repo, so its job is in this repo's in-progress runs or GitHub's `busy` is
 * stale, and neither is a pool doing work.
 *
 * `runningJobs`: `[{runner, name, startedAt}]`, the repo's in-progress jobs.
 */
export function wedgedClaws(
	queuedJobs,
	runners,
	runningJobs,
	{ isBackstop = () => false, nowMs = Date.now(), wedgedSeconds = WEDGED_JOB_SECONDS } = {}
) {
	if (!Array.isArray(runningJobs) || !Array.isArray(queuedJobs) || !Array.isArray(runners))
		return null;
	const lower = (xs) => (xs ?? []).map((x) => String(x).toLowerCase());
	const byRunner = new Map(runningJobs.map((j) => [j.runner, j]));
	const reasons = new Set();
	for (const j of queuedJobs) {
		const want = lower(j.labels);
		for (const r of runners) {
			if (r.status !== 'online' || r.busy !== true || isBackstop(r.name)) continue;
			const has = new Set(lower(r.labels));
			if (!want.every((l) => has.has(l))) continue;
			const job = byRunner.get(r.name);
			const ageSec = job ? Math.round((nowMs - Date.parse(job.startedAt)) / 1000) : NaN;
			if (!job) reasons.add(`${r.name} is busy with no in-progress job visible`);
			else if (!Number.isFinite(ageSec) || ageSec > wedgedSeconds)
				reasons.add(`${r.name} has run ${job.name} for ${Math.round(ageSec / 60)}m`);
		}
	}
	return [...reasons];
}

/**
 * Every in-progress job of a repo that this sweep can see, for wedgedClaws.
 *
 * `inProgress` is what the `?status=in_progress` runs listing yields. That
 * misses a run that is part running, part waiting: GitHub lists such a run
 * as `queued`, so its running jobs live only in its own jobs read
 * (`queuedRunJobs`, one array per queued run already read). On 2026-11-24 a
 * cardtable Forge run had seven jobs running and three waiting. The gate
 * named the four claws running it as "busy with no in-progress job visible"
 * and paged "the fleet stopped serving" behind a pool that was turning over.
 *
 * `undefined` stays `undefined`: the repo-wide listing is the only read
 * that sees every run, so without it a busy claw may hold a job we never
 * looked at, and wedgedClaws must take the strict direction.
 */
export function visibleRunningJobs(inProgress, queuedRunJobs = []) {
	if (!Array.isArray(inProgress)) return undefined;
	return [...inProgress, ...queuedRunJobs.filter(Array.isArray).flat()];
}

/**
 * How far into the future a `createdAt` may sit before it means the CLOCK is
 * wrong rather than the caller merely being slow.
 *
 * A queue age cannot be negative. Small negatives are a stale clock read — the
 * caller stamped `now` before a multi-second sweep — and clamping those is
 * right. A LARGE one is skew between this box and GitHub, and then every age
 * this gate produces is wrong by that amount, so it must be a finding rather
 * than a clamp: silently flooring it would make the gate under-report queue age
 * fleet-wide and pass an outage it should fail.
 */
export const CLOCK_SKEW_TOLERANCE_SEC = 60;

/**
 * Split queued work into WAITING and STUCK, and summarise the waiting half.
 *
 * `stuckMs` is the dispatcher's own one-hour boundary rather than a second
 * opinion. Two runs on this fleet have been queued since 2026-08-18 — a deleted
 * branch, a label nothing carries — and folding them into a percentile pins the
 * gate red forever. A gate that is always red is one nobody reads, which is how
 * an outage runs ten minutes with a green sweep on screen.
 *
 * `stuck` is kept whole — mgmt-api's queue-health-check reads it — and split
 * alongside into `stranded` (crossed the line recently: a finding) and `zombie`
 * (days old: reported, not failed). See ZOMBIE_SECONDS. A run flagged
 * `saturated` and still under the stuck ceiling goes to `saturated`, out of
 * the percentile — see isSaturated. So does one carrying `admissionFull`
 * (queue-admission-full.mjs, #214): the dispatcher refused every queued job on
 * a fleet whose eligible nodes are all running work, which GitHub's runner
 * listing cannot show on the JIT fleet. That flag counts ONLY under the
 * ceiling. Past it, a saturated run whose
 * `wedged` reasons were read and are EMPTY goes to `busyPool` instead of
 * `stranded`: every claw it waits on is running a job younger than its
 * timeout, which is capacity, not the fleet stopping (fleet-manager#75). An
 * unread `wedged` (undefined or null) stays `stranded`. A run carrying
 * `drainHeld` (queue-drain-hold.mjs, #186) goes to `drainHeld` at any age short
 * of a zombie: out of the percentile and never `stranded`, because every node
 * that could take it is under a drain that ends by itself. A run past the
 * ceiling carrying `unplaceable` (queue-unplaceable.mjs, #197) goes to
 * `unplaceable` in place of `stranded`: the dispatcher refused it on every
 * node while placing other work. Still a finding, worded as what it is. A run
 * carrying `matrixHeld` (queue-matrix-hold.mjs, #268: every queued job is a
 * matrix leg its own run's `max-parallel` is holding back) goes to
 * `matrixHeld` at any age short of a zombie, never `waiting` or `stranded`.
 *
 * TWO READS OF THE RUN'S JOBS CORRECT WHAT THE RUN LISTING SAYS, both measured
 * on 2026-10-11 against cardtable's Forge runs, and both only in the direction
 * the jobs read can PROVE (an unread run keeps its listing values):
 *
 *   - `started: true` — the run is still listed `queued` but no job of it is
 *     queued and at least one has started. The run status lags its jobs; at
 *     13:00:17Z and 21:30:11Z the sweep counted runs whose last job had started
 *     8 and 10 seconds earlier at their full ages (1392 s, 874 s) and paged.
 *     Nothing is waiting, so the run leaves the queue and is reported as such.
 *   - `queuedSince` — the earliest `created_at` of the run's queued jobs, and
 *     the age is measured from there. A run can sit in a concurrency group
 *     before GitHub creates its jobs; run 38131197998 was created 10:13:48 and
 *     its jobs 10:40:32, so a 40-minute wait for a runner read as 66 minutes
 *     and went STRANDED past the one-hour line. Nothing could have placed a job
 *     that did not exist yet.
 *
 *   One level down, a JOB can sit in its own job-level concurrency group: it
 *   exists, is listed `pending`, and keeps its `created_at` when the group
 *   releases it to `queued`. Only the `queued` webhook delivery records that
 *   moment, and mgmt-api keeps it (`dist/runners/job-queued-log.js`);
 *   `queuedSinceOf` below measures each queued job from it.
 *
 *   `heldUntil` — set by `carryHolds` (queue-drain-hold.mjs, #188) on a run an
 *   earlier sweep saw held by a dated drain that has since ended. The run is
 *   measured from that end when it is later than the above: before it, no
 *   node that could take the run was serving.
 */
export function summariseQueue(
	runs,
	{ stuckMs, nowMs = Date.now(), zombieSeconds, skewSeconds } = {}
) {
	const zombieSec = zombieSeconds ?? ZOMBIE_SECONDS;
	const skewToleranceSec = skewSeconds ?? CLOCK_SKEW_TOLERANCE_SEC;
	const waiting = [];
	/** Runs whose createdAt is far enough ahead of `nowMs` to mean clock skew. */
	const skewed = [];
	const stuck = [];
	const stranded = [];
	const zombie = [];
	const unscheduled = [];
	/** Waiting on runners that are all busy — see {@link isSaturated}. */
	const saturated = [];
	/** Listed queued, but every job is past queued and one has started. */
	const started = [];
	/** Past the stuck ceiling behind claws all busy running live jobs — see wedgedClaws. */
	const busyPool = [];
	/** Every node that could take them is under a dated drain — queue-drain-hold.mjs. */
	const drainHeld = [];
	/** Refused on every node while the dispatcher placed others — queue-unplaceable.mjs. */
	const unplaceable = [];
	/** Every queued job held by its own run's `max-parallel` — queue-matrix-hold.mjs. */
	const matrixHeld = [];
	for (const r of runs) {
		const queued = Number.isFinite(Date.parse(r.queuedSince)) ? r.queuedSince : r.createdAt;
		// A run a dated drain held waits from the hold's end (#188, `carryHolds`).
		const since = Date.parse(r.heldUntil) > Date.parse(queued) ? r.heldUntil : queued;
		const rawAgeSec = Math.round((nowMs - Date.parse(since)) / 1000);
		if (!Number.isFinite(rawAgeSec)) continue;
		// A RUN GITHUB NEVER EXPANDED INTO JOBS IS NOT FLEET WORK. The fleet can
		// only mint for a queued JOB; a run with zero jobs has nothing a runner
		// could take. Observed 2026-10-07: a scheduled hadoku_site run sat
		// `queued` with `total_count: 0` jobs, refused both cancel ("completed")
		// and force-cancel ("not queued yet"), and paged @here as "the fleet is
		// not serving work" at 905 s while a fresh dispatch of the same workflow
		// ran at once on warm-claw-1. Reported in its own list, never dropped;
		// runner-health pages the run itself as "GitHub has not scheduled it".
		// `jobless` is set ONLY when a jobs read answered zero. An unread count
		// stays undefined, and the run counts as fleet work: the strict direction.
		if (r.jobless === true) {
			unscheduled.push({ repo: r.repo, ageSec: Math.max(0, rawAgeSec) });
			continue;
		}
		if (r.started === true) {
			started.push({ repo: r.repo, ageSec: Math.max(0, rawAgeSec) });
			continue;
		}
		// Its own matrix cap holds every queued job (#268): the run's wait, not the fleet's.
		if (Array.isArray(r.matrixHeld) && r.matrixHeld.length && rawAgeSec <= zombieSec) {
			matrixHeld.push({
				repo: r.repo,
				id: r.id,
				ageSec: Math.max(0, rawAgeSec),
				jobs: r.matrixHeld,
			});
			continue;
		}
		// A NEGATIVE AGE IS NOT A THING A QUEUE CAN HAVE, and it does not merely
		// look odd: it sorts to the front of the percentile array and drags p50
		// down, so the gate reports the queue HEALTHIER than it is. That is the one
		// direction an outage gate must never round. Observed 2026-09-07 as
		// `p50=-9s` beside `oldest=15s`.
		if (rawAgeSec < -skewToleranceSec) skewed.push({ repo: r.repo, aheadSec: -rawAgeSec });
		const ageSec = Math.max(0, rawAgeSec);
		const held = r.drainHeld ? { repo: r.repo, id: r.id, ageSec, drainHeld: r.drainHeld } : null;
		if (ageSec * 1000 > stuckMs) {
			const entry = { repo: r.repo, ageSec };
			stuck.push(entry);
			if (ageSec > zombieSec) zombie.push(entry);
			else if (held) drainHeld.push(held);
			else if (r.saturated === true && Array.isArray(r.wedged) && r.wedged.length === 0)
				busyPool.push(entry);
			else if (r.unplaceable)
				unplaceable.push({
					...entry,
					id: r.id,
					decidedAt: r.unplaceable.at,
					refusals: r.unplaceable.refusals,
				});
			else
				stranded.push(
					r.saturated === true && Array.isArray(r.wedged) ? { ...entry, wedged: r.wedged } : entry
				);
		} else if (held) {
			drainHeld.push(held);
		} else if (r.saturated === true) {
			saturated.push({ repo: r.repo, ageSec });
		} else if (r.admissionFull) {
			// GitHub cannot see this saturation on the JIT fleet (#214).
			const { busyNodes, refusals } = r.admissionFull;
			saturated.push({ repo: r.repo, ageSec, via: 'dispatcher', id: r.id, busyNodes, refusals });
		} else {
			// `why` (#214): set by the checker on a run past the floor that no
			// exemption took, saying which one failed and on what.
			waiting.push(
				r.why ? { repo: r.repo, ageSec, id: r.id, why: r.why } : { repo: r.repo, ageSec }
			);
		}
	}
	stranded.sort((a, b) => b.ageSec - a.ageSec);
	zombie.sort((a, b) => b.ageSec - a.ageSec);
	waiting.sort((a, b) => b.ageSec - a.ageSec);
	unscheduled.sort((a, b) => b.ageSec - a.ageSec);
	saturated.sort((a, b) => b.ageSec - a.ageSec);
	started.sort((a, b) => b.ageSec - a.ageSec);
	busyPool.sort((a, b) => b.ageSec - a.ageSec);
	drainHeld.sort((a, b) => b.ageSec - a.ageSec);
	unplaceable.sort((a, b) => b.ageSec - a.ageSec);
	matrixHeld.sort((a, b) => b.ageSec - a.ageSec);
	const ages = waiting.map((w) => w.ageSec).sort((a, b) => a - b);
	const pct = (q) =>
		ages.length ? ages[Math.min(ages.length - 1, Math.floor(ages.length * q))] : 0;
	return {
		waiting,
		stuck,
		stranded,
		zombie,
		skewed,
		unscheduled,
		saturated,
		started,
		busyPool,
		drainHeld,
		unplaceable,
		matrixHeld,
		queued: waiting.length,
		p50: pct(0.5),
		p95: pct(0.95),
		oldest: ages.length ? ages[ages.length - 1] : 0,
	};
}

/**
 * Split runs GitHub lists as `pending` into HELD and INVISIBLE.
 *
 * EVERY QUEUE READER LISTS `?status=queued`, and a run can wait for a runner
 * without ever being listed there (fleet-manager#6). hadoku-task run
 * 40123491036 was created while the previous push held its
 * `cancel-in-progress` concurrency group. That run was cancelled, and this one
 * stayed `pending` with three jobs `queued` on the fleet labels. The dispatcher
 * never minted for it, and this gate reported `queued: 0` for 15 minutes. The
 * dispatcher has listed pending runs too since fleet-manager#11, and makes this
 * same split with its jobs probe; a run here past the floor is one it did not
 * manage to serve.
 *
 * A pending run is usually fine. Without `cancel-in-progress`, the next run of
 * a deploy or update workflow is `pending` for the current one's whole duration.
 * The difference is in the jobs. A run held by its concurrency group has NONE
 * until it is released: measured 2026-10-24, hadoku_site run 40122856716 spent
 * five minutes `pending` and was cancelled having been given zero. The stuck
 * run's jobs existed one second after the run. So:
 *
 *   - zero jobs: `held`. Waiting on its own group, not on the fleet. Reported, never a finding.
 *   - `groupHeld`: every queued job is held by a JOB-level concurrency group
 *     (see {@link groupHeldJobs}). Also `held`, with `why` saying so.
 *   - `matrixHeld`: every queued job is a matrix leg its own run's
 *     `max-parallel` holds back (queue-matrix-hold.mjs, #268). Also `held`.
 *   - `noneQueued`: the jobs read answered, the run has jobs, and none is
 *     `queued` or past it. A job waiting for a runner is `queued`; one held by
 *     its job-level group reads `pending` (hadoku_site job 137323873295,
 *     2026-11-22, `job-queued-log.ts`), and `needs:` or an approval reads
 *     `waiting`. No runner can take any of those, which is the dispatcher's
 *     own split (`runnableJobs`). Also `held`. On 2026-12-07/08 hadoku_site's
 *     `Update Packages` runs 47932787234 and 47949844382 paged as "jobs
 *     waiting for a runner" for six sweeps; GitHub delivered each `update`
 *     job's `queued` event 796 s and 1,230 s after creating it, and each
 *     started within a second of that (fleet-manager#214).
 *   - a job started: the run status lags its jobs, as for queued runs. Dropped.
 *   - jobs queued for a runner that are CAPACITY, under `stuckMs`: every
 *     matching registration busy (`saturated`), the dispatcher refused them on
 *     a full fleet (`admissionFull`), or a dated drain holds every node that
 *     could take them (`drainHeld`). The checker sets these exactly as it does
 *     for a queued run. Reported as `saturated` / `drainHeld`, not a finding:
 *     the `pending` listing had no such exemption, so cardtable run
 *     47936935546 (5 jobs `unplaceable` on a full fleet, 22:56-23:42Z) and
 *     scraper run 47951682268 failed 11 sweeps and carried both @here pages
 *     of 2026-12-07/08 (#214). Past `stuckMs` the exemption ends, as it does
 *     for a queued run: the run is `invisible` again and says why.
 *   - jobs queued otherwise, or jobs UNREADABLE: `invisible`, a finding past
 *     `failSeconds`, measured from the first queued job like summariseQueue,
 *     with `why` naming what kept it from being called capacity. An unread run
 *     is counted here because the strict direction is the only safe one for a
 *     gate.
 *
 * No zombie band, unlike queued runs: a pending run can be cancelled, so a run
 * here is always something an operator can clear (cancel, then re-run).
 *
 * `runs`: `[{repo, id, createdAt, jobless, started, queuedSince, groupHeld,
 * noneQueued, saturated, admissionFull, drainHeld, notFullWhy, jobsUnread}]`,
 * with the jobs fields set only for runs whose jobs were read. `stuckMs`
 * defaults to 0: a caller that does not state the ceiling exempts nothing.
 */
export function summarisePending(
	runs,
	{ nowMs = Date.now(), failSeconds = FAIL_SECONDS, stuckMs = 0 } = {}
) {
	const held = [];
	const invisible = [];
	const saturated = [];
	const drainHeld = [];
	for (const r of runs) {
		const since = Number.isFinite(Date.parse(r.queuedSince)) ? r.queuedSince : r.createdAt;
		const ageSec = Math.max(0, Math.round((nowMs - Date.parse(since)) / 1000));
		if (!Number.isFinite(ageSec) || ageSec <= failSeconds) continue;
		const base = { repo: r.repo, id: r.id, ageSec };
		const underCeiling = ageSec * 1000 <= stuckMs;
		if (r.jobless === true) held.push(base);
		else if (r.groupHeld === true) held.push({ ...base, why: 'job concurrency group' });
		else if (r.matrixHeld?.length) held.push({ ...base, why: "its own matrix's max-parallel" });
		else if (r.started === true) continue;
		else if (r.noneQueued === true) held.push({ ...base, why: 'no job queued for a runner' });
		else if (r.drainHeld) drainHeld.push({ ...base, drainHeld: r.drainHeld });
		else if (underCeiling && r.saturated === true) saturated.push({ ...base, listed: 'pending' });
		else if (underCeiling && r.admissionFull) {
			const { busyNodes, refusals } = r.admissionFull;
			saturated.push({ ...base, via: 'dispatcher', busyNodes, refusals, listed: 'pending' });
		} else {
			const why = r.jobsUnread
				? `its jobs could not be read: ${r.jobsUnread}`
				: r.saturated === true || r.admissionFull
					? 'capacity, but past the stuck ceiling'
					: r.notFullWhy;
			invisible.push(why ? { ...base, why } : base);
		}
	}
	const byAge = (a, b) => b.ageSec - a.ageSec;
	held.sort(byAge);
	invisible.sort(byAge);
	saturated.sort(byAge);
	drainHeld.sort(byAge);
	return { held, invisible, saturated, drainHeld };
}

/**
 * Runs GitHub's FILTERED listings left out: the repo's unfiltered
 * `/actions/runs` shows them `queued` or `pending`, yet neither
 * `?status=queued` nor `?status=pending` returned them.
 *
 * Measured, not hypothetical. hadoku-tenhands run 42971351168 sat `queued` for
 * 11.3 h on 2026-11-11 while runner-health (which reads the unfiltered listing)
 * called it QUEUED and this gate reported `waiting=0` on every tick from 06:20
 * to 17:31. The same shape hit hadoku-rally (2026-11-02, 8.8 h) and hadoku-task
 * (2026-11-03, ~4.5 h). The dispatcher closes the serving side of it
 * (`src/runners/unfiltered-queue.ts`); this is the watching side.
 *
 * REPORTED, NEVER A FINDING — yet. A new signal starts quiet until its
 * false-positive rate is known (earliest promotion 2026-11-18, after reading
 * every hit in the window). Only runs past the fail floor are kept, so a run
 * that changed status between the two reads (always seconds old) cannot count.
 *
 * `unfiltered`: `[{repo, id, status, createdAt}]`; `listedIds`: every run id
 * either filtered listing returned this sweep.
 */
export function summariseUnlisted(
	unfiltered,
	listedIds,
	{ nowMs = Date.now(), failSeconds = FAIL_SECONDS } = {}
) {
	const listed = new Set([...listedIds].map(String));
	const unlisted = [];
	for (const r of unfiltered) {
		if (r.status !== 'queued' && r.status !== 'pending') continue;
		if (listed.has(String(r.id))) continue;
		const ageSec = Math.max(0, Math.round((nowMs - Date.parse(r.createdAt)) / 1000));
		if (!Number.isFinite(ageSec) || ageSec <= failSeconds) continue;
		unlisted.push({ repo: r.repo, id: String(r.id), status: r.status, ageSec });
	}
	unlisted.sort((a, b) => b.ageSec - a.ageSec);
	return unlisted;
}

/**
 * The findings, from a summary and whatever could not be read.
 *
 * An unreadable repo is a FINDING, never an omission: a token that expired
 * mid-sweep would otherwise render as a fleet with nothing queued, which is the
 * exact shape of "I could not look" reported as "nothing is wrong".
 */
export function queueFindings(summary, unreadable = [], failSeconds = FAIL_SECONDS) {
	const findings = [];
	if (summary.p95 > failSeconds) {
		// Each run past the floor says why it was not called capacity (#214):
		// the page is the record that survives, and without this it could not
		// tell a stall from a saturation the gate failed to recognise.
		const over = (summary.waiting ?? []).filter((w) => w.ageSec > failSeconds && w.why);
		findings.push(
			`p95 queue age is ${summary.p95}s, over the ${failSeconds}s floor — the fleet is not serving work` +
				(over.length
					? ` (not called capacity: ${over
							.slice(0, 3)
							.map((w) => `${w.repo} run ${w.id} ${w.ageSec}s, ${w.why}`)
							.join('; ')}${over.length > 3 ? `; and ${over.length - 3} more` : ''})`
					: '')
		);
	}
	// STRANDED IS A FINDING. Without this the gate got EASIER to pass the longer
	// the fleet stayed down: p95 reddens for the first hour, then each casualty
	// crosses the stuck line, leaves the percentile, and the gate goes green with
	// the outage still running. The age band is what tells these from the two
	// permanent zombies — see ZOMBIE_SECONDS.
	const stranded = summary.stranded ?? [];
	if (stranded.length) {
		findings.push(
			`${stranded.length} run(s) queued past the stuck ceiling but far too new to be zombies — ` +
				`the fleet stopped serving and these are the casualties: ` +
				stranded
					.slice(0, 5)
					.map(
						(s) => `${s.repo} ${s.ageSec}s` + (s.wedged?.length ? ` (${s.wedged.join('; ')})` : '')
					)
					.join(', ')
		);
	}
	// UNPLACEABLE IS A FINDING TOO, but not an outage (#197): the dispatcher
	// looked, every node refused this run, and it placed other work meanwhile.
	// Saying "the fleet stopped serving" sent the operator to the wrong place
	// for 77 sweeps on 2026-12-03, and would have masked an outage beside it.
	const unplaceable = summary.unplaceable ?? [];
	if (unplaceable.length) {
		findings.push(
			`${unplaceable.length} run(s) queued past the stuck ceiling that no node will take, while ` +
				`the dispatcher places other work — a placement rule or a missing label, not an ` +
				`outage (\`fleet decisions --run <id>\`): ` +
				unplaceable
					.slice(0, 5)
					.map((u) => `${u.repo} run ${u.id} ${u.ageSec}s (${u.refusals})`)
					.join(', ')
		);
	}
	// INVISIBLE IS A FINDING. The dispatcher lists pending runs on its own clock
	// since fleet-manager#11 and serves one well inside the floor, so a run still
	// here past it is one that minting did not help. See summarisePending.
	const invisible = summary.invisible ?? [];
	if (invisible.length) {
		findings.push(
			`${invisible.length} run(s) listed \`pending\` with jobs waiting for a runner past ` +
				`the dispatcher's pending pass — check its \`[dispatch-tick]\` skip lines, or ` +
				`cancel, then \`gh run rerun\`: ` +
				invisible
					.slice(0, 5)
					.map((s) => `${s.repo} run ${s.id} ${s.ageSec}s` + (s.why ? ` (${s.why})` : ''))
					.join(', ')
		);
	}
	// SKEW IS A FINDING, NOT A CLAMP. The ages are floored at 0 so a stale clock
	// read cannot flatter the percentile, but a run genuinely MINUTES ahead of us
	// means this box and GitHub disagree about the time — and then every age here
	// is wrong by that amount, in the direction that hides a queue.
	const skewed = summary.skewed ?? [];
	if (skewed.length) {
		findings.push(
			`${skewed.length} run(s) created ahead of this box's clock by up to ` +
				`${Math.max(...skewed.map((r) => r.aheadSec))}s — every age this gate reports is ` +
				`understated by that much. Check the clock before trusting a green queue.`
		);
	}
	// THE REASON, not just the repo. This read `${unreadable.join(', ')}` until
	// 2026-09-07, so five findings in one day named a repo and nothing else — and
	// a rate limit, a 20s timeout and a deleted repo are three different jobs for
	// an operator who cannot tell them apart. Reporting that we could not look is
	// necessary; reporting it undiagnosably is only half the rule.
	//
	// Entries may be a plain repo name or `{repo, reason}`. Both are accepted so
	// this stays usable by any caller that has only the names.
	if (unreadable.length) {
		findings.push(
			`could not read the queue for ${unreadable.length} repo(s): ` +
				unreadable
					.slice(0, 5)
					.map((u) => (typeof u === 'string' ? u : `${u.repo} — ${u.reason}`))
					.join('; ')
		);
	}
	return findings;
}

/**
 * When a run's queued jobs began waiting for a runner, and which of them a
 * concurrency group held first.
 *
 * Each job is measured from the later of its `created_at` and its recorded
 * `queued` delivery (`queuedAt`, job id → epoch ms); the run's wait is the
 * earliest of those. A job with no recorded delivery, or one that does not
 * postdate its creation, is measured from `created_at`: the strict direction.
 * tsunami-surfer's browser parts, 2026-11-22: held 304-1,673 s behind the
 * previous push's parts, started 10 s-4.7 min after GitHub queued them, and
 * read as that whole hold.
 *
 * `queuedJobs`: `[{id, created_at}]`. Returns `{ since, held }`: `since` an
 * ISO string or `undefined` when no job has a readable `created_at`; `held`
 * `[{id, heldSec}]` for each job credited with a hold.
 */
export function queuedSinceOf(queuedJobs, queuedAt) {
	let earliest;
	const held = [];
	for (const j of queuedJobs ?? []) {
		const created = Date.parse(j.created_at);
		if (!Number.isFinite(created)) continue;
		const at = queuedAt?.get(j.id);
		const since = at !== undefined && at > created ? at : created;
		if (since > created) held.push({ id: j.id, heldSec: Math.round((since - created) / 1000) });
		if (earliest === undefined || since < earliest) earliest = since;
	}
	return { since: earliest === undefined ? undefined : new Date(earliest).toISOString(), held };
}

/**
 * The queued jobs a JOB-level concurrency group is holding (fleet-manager#133).
 *
 * GitHub sends `workflow_job: queued` only when a job's group releases it. A
 * job behind another run's job in the same group exists in the jobs API as
 * `queued` with no delivery at all. tsunami-surfer, 2026-11-23: run
 * 45226287468's browser parts 1,3,4,5,6 sat `queued` 17:39:41 -> 18:13:30
 * with no delivery while run 45223198488's same parts held
 * `check-browser-N-<ref>`; part 2 was delivered at 17:43:16, 65 s after its
 * twin ended, and started. Aged from `created_at`, the held parts read as a
 * run the dispatcher could not serve, ~30 pages a day.
 *
 * A job counts as held only when ALL of these hold, so a lost webhook cannot
 * hide a stuck job:
 *   - the delivery record is `present` (with no record, nothing is held);
 *   - this job has no recorded delivery;
 *   - `holderOf(name)` is `true`: a job of the same name, in another run of
 *     the same workflow on the same branch, is running or delivered-queued
 *     now. That job is what the group is waiting on. Once it ends GitHub
 *     delivers this one, and it is aged from that delivery as before.
 *     `undefined` (the holder could not be read) is not held: the strict
 *     direction.
 *
 * No separate ceiling: the hold lasts only while the holder is live, and the
 * holder is bounded by its own `timeout-minutes`.
 *
 * Returns the held job ids.
 */
export function groupHeldJobs(queuedJobs, { present, queuedAt, holderOf }) {
	const held = new Set();
	if (!present) return held;
	for (const j of queuedJobs ?? []) {
		if (queuedAt?.get(j.id) !== undefined) continue;
		if (typeof j.name !== 'string' || !j.name) continue;
		if (holderOf(j.name) === true) held.add(j.id);
	}
	return held;
}
