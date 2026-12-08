import { readFileSync } from 'node:fs';

import { jitRoot } from './ephemeral.js';
import { ROOT_ZONE_DIR, ROOT_ZONE_RESERVE_FILE } from '../lib/capability-registry-storage.js';
import { nodeShell } from '../node-shell.js';
import { execFileOffLoop } from '../lib/spawner.js';
import { logger, manifest } from '../host.js';
import { isBackstopNode } from '../lib/node-role.js';
import { nodeOffer } from '../lib/capability-offer.js';
import { revokedFor, type WorkloadGateContext } from '../lib/workload-gate.js';
import type { UserBearingNode } from '../lib/node-users.js';
// Moved to `../workload-gate-store.ts` (wave clean-2 lane A, cut (iii)):
// `runner-health-mint.ts` (observation) read `loadWorkloadGateContext` from
// THIS file, which is ci-scheduling, and neither domain can host the other's
// import legally. Re-exported here under the original path, so no existing
// importer of this file changes.

/** The half of the fast loop's probe this needs. Declared locally, not imported,
 *  so the dependency stays one-directional. */
export interface ProbeLike {
	reachable: boolean;
	busyRepos: ReadonlyMap<string, number> | null;
	/**
	 * Runner.Worker processes running on this node right now — `ProbeResult.workers`
	 * (`fleet-loop.ts`), structurally the same field `NodeProbe` already carries, so
	 * the real caller needs no change to satisfy this (#102.1).
	 *
	 * Optional, and absent falls back to the PRE-#102 approximation (distinct
	 * busy REPOS, from `busyRepos`) rather than 0 — a caller that has not been
	 * touched for this wave (every test fixture written before it) still gets a
	 * real, if coarser, number instead of a node that silently reads idle.
	 */
	workers?: number;
}

export interface EphemeralTickInput {
	fleetProbe: ReadonlyMap<string, ProbeLike>;
	/** Nodes the manifest marks `ephemeral: true`. */
	ephemeral: ReadonlySet<string>;
	nodes: Record<
		string,
		{
			labels?: string[];
			maxConcurrent?: number;
			minFreeMb?: number;
			slice?: { unitMaxMb?: number; name?: string; maxMb?: number };
			/** See `ManifestNode.sharedCargoHome`. */
			sharedCargoHome?: boolean;
			/**
			 * `"on-demand"` on a backstop: mint for it, gated — see `mintsOnDemand`.
			 * Read through that function, never directly.
			 */
			mint?: string;
			/**
			 * The node's HAND-SET p95 job peak — admission's second answer, after
			 * the queued run's repo figure. See {@link jobReserve}.
			 */
			jobP95Mb?: number;
			/** See `ManifestNode.heavyThirdHoldSec`. */
			heavyThirdHoldSec?: number;
			/** `"claw"` | `"backstop"`. Read through `isBackstopNode`, never directly. */
			role?: string;
			/**
			 * `"excluded"` means the reconciler will not register this node for
			 * ANYTHING, standing or JIT (`reconcile-fleet-runners.mjs`'s
			 * `placementFor`/`mayRunRepo`). Any other value, or absent, means
			 * nothing — there is no second value this reads today.
			 */
			placement?: string;
			/**
			 * The manifest's per-repo refusals, reason included — #82. Carried
			 * through to `NodeState.excludedRepos` below (as a `Map`, so
			 * `refusalFor` in `placement.ts` gets O(1) lookup rather than an
			 * object-key scan). `undefined`/absent is "excludes nothing", which is
			 * every node the manifest declares no `excludeRepos` for.
			 */
			excludeRepos?: Record<string, string>;
			/** The node's users by role. Read through `nodeUser`/`nodeHome`, never directly. */
			users?: UserBearingNode['users'];
		}
	>;
	isSick: (node: string) => boolean;
	/** The poll and reap universe. */
	repos: string[];
	/**
	 * Non-ephemeral nodes carrying the eligibility label right now.
	 *
	 * EMPTY means nothing standing can take a queued job, which is the normal
	 * state of an all-JIT fleet. The age gate below is a proxy for "a standing
	 * runner would have taken this by now"; with this empty there is no runner to
	 * wait for and no slot that can free, so the proxy waits for an event that
	 * cannot occur.
	 *
	 * Optional, and ABSENT means "unknown, keep the gate" — a caller that does not
	 * pass it gets the old behaviour rather than a silent removal of the wait.
	 */
	standingEligible?: ReadonlySet<string>;
	/** A webhook-triggered pass — see `DispatchTickInput.triggered`. */
	triggered?: boolean;
}

/**
 * THE GENERAL-CAPACITY MINT SET: the ephemeral set, with every backstop removed.
 *
 * `input.ephemeral` is general CI capacity, and both entry points
 * (`dispatchEphemeral`, `dispatchWarmCache`) read it that way: the warm cache
 * parks a listener on every member, and every member is ranked by load and
 * speed. Neither is true of a backstop — the production host is the last resort,
 * not a peer — so a backstop never enters this set, even when the manifest says
 * `ephemeral: true`. That is a manifest contradiction, logged every tick rather
 * than dropped quietly: a node that stops being minted for has to show up
 * somewhere.
 *
 * A backstop that mints says so with `mint: "on-demand"` instead, and reaches the
 * dispatcher through {@link onDemandBackstops}, placed last and gated — never
 * through this set.
 */
export function withoutBackstops(input: EphemeralTickInput): EphemeralTickInput {
	const backstops = [...input.ephemeral].filter((n) => isBackstopNode(input.nodes[n]));
	if (!backstops.length) return input;
	logger.warn(
		`[ephemeral-tick] ${backstops.join(', ')} ${backstops.length === 1 ? 'is' : 'are'} marked ephemeral ` +
			'but role: backstop — a backstop is not general capacity; declare `mint: "on-demand"` instead. ' +
			'Not minting there as ephemeral'
	);
	return {
		...input,
		ephemeral: new Set([...input.ephemeral].filter((n) => !backstops.includes(n))),
	};
}

/**
 * `RepoReserve`/`ReserveSource`/`jobReserve` moved to `src/lib/job-reserve.ts`
 * (wave clean-1 lane C/D, cut (iii)): `jobReserve` is pure and
 * `scripts/check-warm-canary.mjs` (observation) needs the same answer
 * `admitMint` (ci-scheduling) does. Re-exported here under their original
 * path for every existing importer.
 */
import { jobSplitOf, type RepoReserve } from '../lib/job-reserve.js';

/**
 * `facets[repo].jobP95Mb` for every covered repo, read fresh.
 *
 * AN UNREADABLE ROSTER IS NOT A FLEET OF ZERO-MEGABYTE JOBS. It returns an
 * empty map, which sends every job to the node's value — exactly what admission
 * reserved before this facet existed — and says so. Refusing every mint instead
 * would turn a missing file into a CI outage; guessing would be worse.
 */
export function loadRepoReserves(
	path: string = manifest('fleet-runner-coverage.json')
): ReadonlyMap<string, RepoReserve> {
	const out = new Map<string, RepoReserve>();
	let parsed: {
		facets?: Record<string, { jobP95Mb?: Partial<Record<keyof RepoReserve, unknown>> } | undefined>;
	};
	try {
		parsed = JSON.parse(readFileSync(path, 'utf8')) as typeof parsed;
	} catch (err) {
		logger.warn(
			`[ephemeral-tick] cannot read per-repo reserves from ${path} ` +
				`(${err instanceof Error ? err.message : String(err)}) — admission falls back to the node's value`
		);
		return out;
	}
	for (const [repo, f] of Object.entries(parsed.facets ?? {})) {
		const r = f?.jobP95Mb;
		if (typeof r?.mb !== 'number' || !(r.mb > 0)) continue;
		out.set(repo, {
			mb: r.mb,
			basis: r.basis === 'measured' ? 'measured' : 'fleet-p95',
			runs: typeof r.runs === 'number' ? r.runs : 0,
			// ADDITIVE (#76): absent on every roster written before this reads as
			// `false` here too, via `=== true` rather than a bare truthy check.
			lowerBound: r.lowerBound === true,
			...jobSplitOf(r),
		});
	}
	return out;
}

/**
 * THE LABEL SET A JIT PATH ON THIS NODE PROJECTS — issue #19, through one door.
 *
 * Every JIT path in this file used `m.labels ?? []`, the manifest's DECLARED
 * array, three times: the mint's `labelsFor`, the warm listener's labels, and
 * the `NodeState.labels` that `placement.ts` refuses a node on. So the array
 * was the label WRITER for the whole ephemeral fleet, and the 2026-09-07
 * decision that capabilities are DERIVED and never declared could not be
 * carried out — emptying it minted `self-hosted,Linux,X64` while every covered
 * repo asks for `["self-hosted","hadoku-builder"]`, and `check-label-floor`
 * stayed green through it (proved by execution, Wave 2 closeout).
 *
 * `eligible: true` is not a guess. Under all-JIT no eligibility LABEL is
 * toggled on these nodes at all — `setTierEligibility` skips ephemeral ones —
 * so the dispatcher's decision to mint for a node IS the eligibility decision,
 * and it was already taken upstream: the ladder put the node in `ephemeral`,
 * `choosePlacement` still refuses it when `demoted`, `drained` or over its
 * admission cap. Re-deriving eligibility here would be a SECOND authority that
 * can disagree with the first, and it would disagree exactly when the demand
 * ledger is unreadable. See `nodeOffer`'s own docblock.
 *
 * `gate` (wave 4e follow-up, #102) IS THE PRODUCTION FIX for the defect the
 * manager's verification caught before landing: the lane's first draft had
 * every call here omit `nodeOffer`'s `workloadProofs`/`provenCounts`
 * entirely, which is the SAFE default for a caller that has not been wired
 * yet — but THIS is the mint's `labelsFor`, both warm-listener label sites
 * and placement's `labelsFor`, i.e. every real routing decision in the
 * fleet, and an omitted gate there would have meant claw-3's FAIL (or lane
 * B's STALE mark) withdrew NOTHING in production. `gate` is built ONCE per
 * tick by `loadWorkloadGateContext` (below), not once per node: it is a
 * single state-dir read reused for every node `offerFor` is asked about in
 * that pass.
 */
export function offerFor(
	nodes: EphemeralTickInput['nodes'],
	node: string,
	gate: WorkloadGateContext,
	/**
	 * Does this node offer the general CI label? Always for a claw: the
	 * dispatcher's decision to mint IS its eligibility decision. For an
	 * on-demand backstop, only while the backstop holds it (#120) — the backstop is
	 * still minted for the work only it can do, but `hadoku-builder` is the
	 * backstop's to grant, exactly as it was on the standing registrations.
	 */
	eligible = true
): string[] {
	return nodeOffer(nodes[node] ?? {}, {
		eligible,
		workloadProofs: gate.byNode[node] ?? {},
		provenCounts: gate.provenCounts,
		revoked: revokedFor(gate, node),
	});
}

/**
 * Run a command on a node and return its stdout, or null if it could not.
 *
 * `null` means UNREACHABLE and never "empty output" — the reaper refuses to
 * touch a node it cannot see, so collapsing the two would let a network blip
 * delete registrations whose listeners are mid-job.
 */
export function shellOnNode(node: string, cmd: string): Promise<string | null> {
	// The local branch. This function had NONE, which made it the fourth and
	// worst of the four answers to "is this node me?": hokon refuses ssh to
	// itself, so a local ephemeral node would come back `null` on every call —
	// and `null` is UNREACHABLE, which the reaper reads as "do not touch". It
	// would never have been reaped at all. Latent only because the one
	// `ephemeral: true` node today is claw-3 and this runs on hokon.
	// As ci: minting, the reap and the probe all act on CI's units and $HOME.
	let bin: string;
	let argv: string[];
	try {
		[bin, argv] = nodeShell(node, 'ci', cmd);
	} catch (err) {
		logger.warn(
			`[ephemeral] cannot reach ${node} as ci: ${err instanceof Error ? err.message : String(err)}`
		);
		return Promise.resolve(null);
	}
	// Off the event loop when this process is large: see `lib/spawner.ts`.
	return execFileOffLoop(bin, argv, { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }).then((r) =>
		r.ok ? r.stdout : null
	);
}

/**
 * #101: the `df -Pm` half of the space probe, shared VERBATIM between this
 * file's two ssh round-trips that read free space — `dispatchEphemeral`'s
 * node loop and `dispatchWarmCache`'s observation pass below — so the two
 * cannot drift into asking slightly different questions. Appended to
 * whichever `free -m` invocation each caller already makes; output is
 * always the free/total line(s) first, then exactly these two lines.
 */
const JIT_PROBE_DIR = jitRoot('~');
const JIT_PROBE_PARENT_DIR = JIT_PROBE_DIR.slice(0, JIT_PROBE_DIR.lastIndexOf('/'));
/**
 * The `_work` line, less a root-disk storage zone's quota when that zone sits
 * on the same filesystem (fleet-manager#141): the pool is a protected
 * consumer, so CI's floor and the disk watch never count its quota as free.
 * The whole quota is reserved, not quota minus what Garage holds: knowing the
 * difference takes a `du`, which this probe runs too often to afford, so it
 * errs on the side of the pool. No reserve file, a different filesystem, or a
 * reserve that is not digits: the plain free figure, as before. An empty `df`
 * still prints an empty line, which `parseSpaceProbe` reads as unreadable.
 *
 * A CI home on its own disk (`fleet storage-format --purpose ci-home`) is a
 * bind mount the node's fstab names. When fstab names the CI user's home and
 * nothing is mounted there (the disk failed to appear at boot: `nofail`), the
 * line reads `unmounted <home>`, which `parseSpaceProbe` reads as unreadable
 * and admission refuses. Without it the `df` fallbacks would read the root
 * disk's free space under the empty mount point and admit. The home is
 * `$HOME` when `cd ~` fails: the empty mount point is mode 0000, and an empty
 * `h` would match no fstab line and admit just the same.
 *
 * `rootZoneDir` and `fstab` are parameters only so a test can run it against
 * a temp dir.
 */
export function spaceProbeCmd(rootZoneDir: string, fstab = '/etc/fstab'): string {
	const reserve = `${rootZoneDir}/${ROOT_ZONE_RESERVE_FILE}`;
	return (
		"df -Pm /tmp | awk 'NR==2{print $4, $2}'; " +
		`w=$( (df -Pm ${JIT_PROBE_DIR} 2>/dev/null || df -Pm ${JIT_PROBE_PARENT_DIR} 2>/dev/null || df -Pm ~) | awk 'NR==2{print $6, $4}'); ` +
		`r=$(cat ${reserve} 2>/dev/null); rf=$(df -Pm ${rootZoneDir} 2>/dev/null | awk 'NR==2{print $6}'); ` +
		`h=$(cd ~ 2>/dev/null && pwd -P || echo "$HOME"); ` +
		`if awk -v h="$h" '$1 !~ /^#/ && $2 == h { f = 1 } END { exit !f }' ${fstab} 2>/dev/null && ! mountpoint -q "$h"; then echo "unmounted $h"; ` +
		`else echo "$w" | awk -v r="$r" -v rf="$rf" '{ f = $2; if (rf != "" && rf == $1 && r ~ /^[0-9]+$/) f = f - r; if (f < 0) f = 0; print f }'; fi`
	);
}
export const SPACE_PROBE_DF_CMD = spaceProbeCmd(ROOT_ZONE_DIR);

/**
 * #101: the other half of the shared probe — parses `shellOnNode`'s RAW
 * output (which always ends in a newline, the way `execFile`'s stdout does;
 * a prior version split an already-split array and read the last TWO
 * elements, which on a trailing newline is `['...', '<tmp>', '<work>', '']`
 * — the real shape captured off claw-4 — so it silently read the WORK figure
 * as `/tmp`'s and the trailing empty string as "unreadable" `/work`. This
 * version splits the raw string itself, on `\r?\n`, trims every line, and
 * DROPS empty ones before counting, so a trailing (or stray blank) line
 * never shifts anything.
 *
 * The exact shape required is three non-empty lines: line 1 is the caller's
 * own `free -m` figures, handed back verbatim as `first` for its existing
 * parse; line 2 is `/tmp` free MB, then its total size MB (#132 — the
 * disk-watch advisory is judged against what the tmpfs can hold; a line
 * carrying the free figure alone reads with `tmpSizeMb: null`); line 3 is the
 * jit filesystem's free MB. Digits only, not `Number()`, on lines 2–3: an empty string, a `df` error
 * message, or a negative number must all read as unreadable (`null`), never
 * as 0-as-a-number (which would refuse) and never as `NaN` silently
 * admitted. Any shape other than exactly three non-empty lines makes BOTH
 * figures `null` — a shifted line must never be read as the other
 * filesystem's figure — even though `first` is still handed back whenever a
 * first line exists, since the caller's own parse of it is independent of
 * whether the df probe came back intact.
 */
export function parseSpaceProbe(out: string | null): {
	first: string;
	tmpFreeMb: number | null;
	tmpSizeMb: number | null;
	workFreeMb: number | null;
} {
	const lines = String(out ?? '')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line.length > 0);
	const first = lines[0] ?? '';
	if (lines.length !== 3) {
		return { first, tmpFreeMb: null, tmpSizeMb: null, workFreeMb: null };
	}
	const tmp = /^(\d+)(?:\s+(\d+))?$/.exec(lines[1]);
	const workRaw = lines[2];
	return {
		first,
		tmpFreeMb: tmp ? Number(tmp[1]) : null,
		tmpSizeMb: tmp?.[2] !== undefined ? Number(tmp[2]) : null,
		workFreeMb: /^\d+$/.test(workRaw) ? Number(workRaw) : null,
	};
}
