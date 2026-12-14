/**
 * Queue-staleness boundaries shared between the dispatcher's own discovery
 * (ci-scheduling) and the fleet gates that judge the same queue from outside
 * (observation) — moved out of `src/runners/queue-discovery.ts` (wave
 * clean-1 lane C/D, cut (iii)). `queue-discovery.ts` re-exports every name
 * here under its original path, so no existing importer changes.
 */

/**
 * Past this, a run is STUCK rather than starved and minting cannot help it.
 *
 * The pilot's first two mints went to runs queued since 2026-08-17 and
 * 2026-08-19 — ten and twelve days. Nothing will ever pick those up (a deleted
 * branch, a label no runner carries, a cancelled dependency), so a floor-only
 * gate mints for them every time the previous attempt TTLs out: a treadmill that
 * burns a slot an hour, forever, on work that does not exist.
 *
 * One hour is ~22x the fleet's measured queue p95 of 161 s. A run that has
 * genuinely waited that long in a 12-slot fleet is not waiting for capacity.
 */
export const MAX_QUEUED_MS = 3_600_000;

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
 * Past THIS, a stuck run is a ZOMBIE rather than merely stranded.
 *
 * ONE BOUNDARY, ONE NAME. `scripts/lib/queue-health.mjs` splits the same
 * population with `ZOMBIE_SECONDS`, and the two must agree or the gate reports
 * a run as recoverable that the dispatcher will never mint for —
 * `queue-discovery.test.ts` asserts the equality rather than trusting it.
 *
 * `MAX_QUEUED_MS` answers "is this still waiting for capacity". It is not the
 * same question as "could this ever run again", and conflating them is what
 * left six serviceable runs orphaned by the egress outage of 2026-09-07: the
 * control plane was down 2h04m, everything queued during it aged past the
 * one-hour ceiling, and the dispatcher then refused them FOREVER. They were not
 * stuck in the sense that constant means — nothing was wrong with them at all,
 * and each ran green the moment it was re-queued by hand.
 *
 * So a stuck run inside this window is offered the SAME jobs probe a mintable
 * run gets, and the answer decides it: a run with a queued job is STARVED and
 * gets minted for; a run with none is UNSERVABLE and is left alone. That is not
 * a new judgement, it is the one `runnableJobs` already makes for every
 * candidate — the bug was never asking.
 *
 * 24 hours, and the ceiling is what keeps the pilot's treadmill dead. The two
 * runs `MAX_QUEUED_MS` was written for (2026-08-17, 2026-08-19) are 488 h and
 * 457 h old, so they are excluded by AGE before any call is made for them —
 * they cost nothing to keep refusing. They are also excluded a second time on
 * the merits: both report `total_count: 0` jobs, which is why nothing was ever
 * going to pick them up and why minting for them burned a slot an hour.
 */
export const ZOMBIE_MS = 86_400_000;
