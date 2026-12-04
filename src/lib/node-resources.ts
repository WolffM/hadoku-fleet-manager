/**
 * THE RESOURCE MANAGER'S ANSWERS, one function each (plan:
 * hadoku-fleet-manager-private/docs/planning/claw-resource-ranks-2026-12-02.md,
 * "The frame: one question, one answerer"). Operator, 2026-12-02: unify the
 * RAM/CPU/disk protections into "a single resource manager ... so that theres
 * only a single source of truth", deleting the old code as each piece moves in.
 *
 * A question answered here is answered nowhere else. Code that needs the
 * number calls the function; it does not repeat the arithmetic beside a
 * comment saying "the same call the dispatcher makes", because that comment is
 * how eleven copies of one subtraction drifted into three different answers.
 *
 * In so far: CI's memory ceiling, the room above the floor, the tenants' held
 * memory and the CI line below it.
 *
 * First in: CI's MEMORY CEILING on a node. Before this it was computed in the
 * dispatcher's probe, the warm cache (twice), the warm canary, the queue's
 * drain hold, the slice deployer, the slice installer's shell, the hosting
 * tool's CI-shaped test, the concurrency ramp and enrolment, with the default
 * floor spelled out in eight of them (six as 1536, two as 1024). Four disagreed: the drain hold and
 * the deployer ignored a declared `slice.maxMb` that the dispatcher honoured
 * (so the drain hold judged hokon against ~47 GB where its slice allows 16),
 * the dispatcher honoured it only on a backstop, and the concurrency ramp
 * defaulted a missing floor to 0, the hosting fit checks to 1024.
 */

/**
 * The floor a node keeps for itself when its manifest names none: what keeps
 * the box alive under CI, and the smallest floor enrolment ever derives.
 */
export const NODE_FLOOR_DEFAULT_MB = 1536;

/** The manifest fields the ceiling is made from, and nothing else. */
export interface CeilingInputs {
	/** The node's memory floor, in MB. */
	minFreeMb?: number | null;
	/** A declared allowance for CI's slice (hokon's 16384), when there is one. */
	slice?: { maxMb?: number | null } | null;
}

/** The node's memory floor: declared, or `NODE_FLOOR_DEFAULT_MB`. */
export function nodeFloorMb(node: CeilingInputs | null | undefined): number {
	const f = node?.minFreeMb;
	return typeof f === 'number' && Number.isFinite(f) ? f : NODE_FLOOR_DEFAULT_MB;
}

/** The slice allowance the manifest declares, or null when CI's ceiling is derived. */
export function declaredCeilingMb(node: CeilingInputs | null | undefined): number | null {
	const m = node?.slice?.maxMb;
	return typeof m === 'number' && Number.isFinite(m) && m > 0 ? m : null;
}

/**
 * THE NODE'S ROOM ABOVE ITS FLOOR: measured MemTotal less the floor, what
 * every consumer together (tenant slices, CI, Garage) may hold. `null` when
 * MemTotal was not measured; not clamped at zero (see `ciCeilingMb`).
 */
export function aboveFloorMb(
	node: CeilingInputs | null | undefined,
	memTotalMb: number | null | undefined
): number | null {
	if (typeof memTotalMb !== 'number' || !Number.isFinite(memTotalMb) || memTotalMb <= 0)
		return null;
	return memTotalMb - nodeFloorMb(node);
}

/**
 * CI'S MEMORY CEILING: everything CI may hold on this node at once, which is
 * what `runners.slice` (or hokon's `ci-runner.slice`) is capped at. Measured
 * MemTotal less the node's floor, and never more than a declared allowance:
 * a backstop's slice is a deliberate allowance far below what its memory
 * would give, because production runs beside it.
 *
 * `null` when MemTotal was not measured: a node nobody measured has no
 * ceiling, never a guessed one. The result is NOT clamped at zero. A node
 * whose total is under its own floor is a manifest error, and each caller
 * says so in its own words rather than receiving a quiet 0.
 */
export function ciCeilingMb(
	node: CeilingInputs | null | undefined,
	memTotalMb: number | null | undefined
): number | null {
	const derived = aboveFloorMb(node, memTotalMb);
	if (derived === null) return null;
	const allowance = declaredCeilingMb(node);
	return allowance === null ? derived : Math.min(derived, allowance);
}

/**
 * The memory the tenant slices on a node hold, summed. The caller passes every
 * slice still on the node (`slicesHeldOn` in runners/hosting-record.ts): a
 * slice past its `until` keeps its units and its MemoryMin until `--remove`,
 * so its memory is held until then.
 */
export function tenantMemoryMb(slices: readonly { memoryMb: number }[]): number {
	return slices.reduce((sum, s) => sum + s.memoryMb, 0);
}

/**
 * THE CI LINE on a hosting node (fleet-manager#191): CI's ceiling less every
 * tenant slice held there. `runners.slice` gets it as `MemoryHigh`, so CI
 * reclaims its own cache before the box does; admission counts heavy jobs
 * against it; the warm cache plans a listener inside it. On a node with no
 * tenant it equals the ceiling.
 */
export function ciLineMb(ceilingMb: number, tenantMb: number): number {
	return ceilingMb - tenantMb;
}

/**
 * TIER 1's CPU weight: what a node's prod work gets against CI (operator,
 * 2026-12-02: "anything that claws need to perform their duties as a service
 * host must come first"). `hosting.slice` and `garage.slice` carry it, both
 * top-level beside `user.slice`, where CI runs at systemd's default 100. A
 * weight set inside `system.slice` competes only with other system services,
 * never with CI, which is why Garage gets a slice of its own.
 */
export const TIER1_CPU_WEIGHT = 10000;

/**
 * TIER 1's IO weight, on the same two top-level slices, against CI's default
 * 100. INERT until a disk enforces weights (io.cost or BFQ, plan step 2): on
 * 2026-12-03 no zone did. Declared first so the A/B that decides io.cost
 * judges the weights tier 1 will really carry. 1000 is hokon's production
 * weight; the A/B may move it.
 */
export const TIER1_IO_WEIGHT = 1000;

/**
 * GARAGE ON A ZONE, tier 1: serving the pool is prod work for every tenant
 * that stores in it. Measured 2026-12-02 on the three zones: 8-31 MiB anon,
 * the rest page cache of the LMDB metadata (about 1.1 GB on each), peaks of
 * 350-1203 MiB during backfill. `memoryMinMb` keeps the metadata resident
 * under CI's pressure; `memoryMaxMb` bounds a leak, and since nearly all of
 * it is reclaimable cache, reaching it reclaims rather than kills.
 */
export const GARAGE_RESOURCES = {
	slice: 'garage.slice',
	cpuWeight: TIER1_CPU_WEIGHT,
	ioWeight: TIER1_IO_WEIGHT,
	memoryMinMb: 1536,
	memoryMaxMb: 4096,
} as const;

/**
 * TIER-1 SLICES OUTSIDE `hosting.slice` whose guaranteed memory CI must plan
 * around, by the name each is held under in a refusal. Garage's, today.
 */
export const TIER1_SYSTEM_SLICES: Readonly<Record<string, string>> = {
	garage: GARAGE_RESOURCES.slice,
};

/**
 * Shell: `$t1` is the memory the kernel GUARANTEES the tier-1 system slices
 * (`memory.min`), in BYTES, one `t1_<name>` per slice. Read from the node,
 * never assumed from the declaration: a node whose slice is not installed
 * (not a zone, or before the toolchain repair reached it) guarantees nothing,
 * so there is nothing to hold. The CI line on the node and the dispatcher's
 * probe both run it, so they cannot read two different guarantees.
 *
 * `|| true` IS LOAD-BEARING (fleet-manager#210). The hosting deploy script runs
 * this under `set -eu`, and an assignment whose substitution fails takes the
 * command's status: on a node with no Garage slice (claw-4, claw-6) the bare
 * `cat` killed the deploy right here, silently, since stderr went to
 * /dev/null. Both shared-tenant re-asserts paged on 2026-12-03 18:38Z with
 * nothing to say why.
 */
export const TIER1_MIN_SH = [
	't1=0',
	...Object.entries(TIER1_SYSTEM_SLICES).map(
		([name, slice]) =>
			`t1_${name}=$(cat /sys/fs/cgroup/${slice}/memory.min 2>/dev/null || true); ` +
			`case "$t1_${name}" in '' | *[!0-9]*) t1_${name}=0 ;; esac; t1=$((t1 + t1_${name}))`
	),
].join('; ');

/** Shell: {@link TIER1_MIN_SH}, then one `tier1-min <name> <bytes>` line per slice. */
export const TIER1_MIN_PROBE = [
	TIER1_MIN_SH,
	...Object.keys(TIER1_SYSTEM_SLICES).map((name) => `echo "tier1-min ${name} $t1_${name}"`),
].join('; ');

/** One tier-1 system slice's guarantee, in MiB, as admission holds it. */
export interface Tier1Hold {
	tenant: string;
	mb: number;
}

/**
 * Split {@link TIER1_MIN_PROBE}'s lines off probe output: the rest, and each
 * slice that holds a guarantee (a slice guaranteeing 0 is left out). The
 * WHOLE guarantee is held, not guarantee less use: Garage's memory is nearly
 * all page cache, which MemAvailable counts as free, so its use is not
 * already out of the free figure the way a tenant's anon memory is.
 */
export function takeTier1Min(out: string | null): { rest: string; holds: Tier1Hold[] } {
	const holds: Tier1Hold[] = [];
	const rest: string[] = [];
	for (const line of String(out ?? '').split(/\r?\n/)) {
		const m = /^tier1-min (\S+) (\d+)$/.exec(line.trim());
		if (!m) {
			rest.push(line);
			continue;
		}
		const mb = Math.round(Number(m[2]) / 1048576);
		if (mb > 0) holds.push({ tenant: m[1], mb });
	}
	return { rest: rest.join('\n'), holds };
}

/** The memory the tier-1 system slices on a node are guaranteed, summed. */
export const tier1HeldMb = (holds: readonly Tier1Hold[]): number =>
	holds.reduce((sum, h) => sum + h.mb, 0);

/**
 * Advisory categories a re-assert of the node's slice repairs. The CI line is
 * the NODE's, written by every tenant's re-assert, so one re-assert per node
 * clears it. hosting-verify re-asserts a guaranteed slice only for these.
 */
export const REASSERT_REPAIRS: ReadonlySet<string> = new Set([
	'hosting-ci-headroom-tier1',
	'hosting-io-weight',
]);

/** A finding about the tier-1 weights a node's parent `hosting.slice` carries. */
export interface WeightFinding {
	class: 'blocking' | 'advisory';
	category: 'hosting-cpu-weight' | 'hosting-io-weight';
	why: string;
}

/**
 * Does `slice` (the parent `hosting.slice`) carry tier 1's weights, as read
 * from the node? CPU at {@link TIER1_CPU_WEIGHT} is blocking: below it CI
 * contends as an equal. IO at {@link TIER1_IO_WEIGHT} is a NEW line, so it
 * advises, and the hourly hosting-verify's re-assert writes it
 * ({@link REASSERT_REPAIRS}); no disk enforces it yet either way.
 * `ioWeightRead` is the `io.weight` file's text (`default 1000`).
 */
export function tier1WeightFindings(
	slice: string,
	cpuWeight: number | null,
	ioWeightRead: string | null
): WeightFinding[] {
	const out: WeightFinding[] = [];
	if (cpuWeight !== TIER1_CPU_WEIGHT)
		out.push({
			class: 'blocking',
			category: 'hosting-cpu-weight',
			why: `${slice} cpu.weight is ${cpuWeight}, not ${TIER1_CPU_WEIGHT}: CI would contend as an equal`,
		});
	const io = /^default (\d+)$/m.exec(ioWeightRead ?? '');
	if (!io || Number(io[1]) !== TIER1_IO_WEIGHT)
		out.push({
			class: 'advisory',
			category: 'hosting-io-weight',
			why: `${slice} io.weight reads "${ioWeightRead ?? ''}", not default ${TIER1_IO_WEIGHT}: hosting-verify re-asserts it within the hour`,
		});
	return out;
}

/** A finding about the CI line a node's `runners.slice` carries. */
export interface CiLineFinding {
	class: 'blocking' | 'advisory';
	category: 'hosting-ci-headroom' | 'hosting-ci-headroom-tier1';
	why: string;
}

/**
 * Is the CI line the node's `runners.slice` carries the line this manager
 * answers? `memory.high` must sit at or under {@link ciLineMb} of its own
 * `memory.max`, less the tenants' slices (blocking: over it CI can push the box
 * into global reclaim) and less the tier-1 system slices' guarantee. That last
 * share is a NEW line, so it advises first (AGENTS.md, "ship a new check
 * quiet"): the tenant's own memory is held either way, and `fleet hosting
 * <node> --reassert` writes the line that leaves it. The hourly
 * hosting-verify runs that re-assert itself ({@link REASSERT_REPAIRS}), so a
 * tier-1 guarantee that changes moves the CI line within the hour.
 */
export function ciLineFindings(i: {
	maxRead: string | null;
	highRead: string | null;
	maxMb: number | null;
	highMb: number | null;
	tenantMb: number;
	tier1Mb: number;
}): CiLineFinding[] {
	if (i.maxMb === null)
		return [
			{
				class: 'blocking',
				category: 'hosting-ci-headroom',
				why: `runners.slice's memory.max reads "${i.maxRead}", so CI's headroom below the slice cannot be set or checked`,
			},
		];
	const line = ciLineMb(i.maxMb, i.tenantMb);
	if (i.highMb === null || i.highMb > line)
		return [
			{
				class: 'blocking',
				category: 'hosting-ci-headroom',
				why: `runners.slice's memory.high reads "${i.highRead}", not at most ${line} MiB (its max less the node's slices): CI can push the box into global reclaim`,
			},
		];
	const tier1Line = ciLineMb(i.maxMb, i.tenantMb + i.tier1Mb);
	if (i.highMb > tier1Line)
		return [
			{
				class: 'advisory',
				category: 'hosting-ci-headroom-tier1',
				why: `runners.slice's memory.high is ${i.highMb} MiB, over ${tier1Line} (less the tier-1 slices' ${i.tier1Mb} MiB guarantee too): hosting-verify re-asserts it within the hour, or fleet hosting <node> --reassert`,
			},
		];
	return [];
}

/** A node's jobs as the dispatcher counts them (`NodeState`'s three fields). */
export interface JobCounts {
	/** Live JIT units, this pass's earlier placements included. */
	liveUnits: number;
	/** Jobs on standing registrations, and on warm listeners the node holds no slot for. */
	standingBusy: number;
	/** Held warm listeners seen running a job: their slot is out of the budget already. */
	warmBusy?: number;
}

/**
 * THE JOBS CHARGED AGAINST A NODE'S MINT BUDGET: live units plus standing
 * jobs. A busy held warm listener is not among them, because its slot left
 * `maxConcurrent` when the node took the listener (`mintBudget`). Admission's
 * "at capacity" refusal, the ledger and the backstop's reserve all read this.
 */
export const slotsInFlight = (m: JobCounts): number => m.liveUnits + m.standingBusy;

/**
 * THE JOBS RUNNING ON A NODE, for ranking by load: {@link slotsInFlight} plus
 * busy held warm listeners, which run work whatever slot they came from.
 * The decision log records this number as `busy` (#102.4: the number the walk
 * ranked on, never a second formula), so a reader of the log must not add
 * `warmBusy` to it again.
 */
export const jobsRunning = (m: JobCounts): number => slotsInFlight(m) + (m.warmBusy ?? 0);

// ── Disk ──────────────────────────────────────────────────────────────────

/**
 * Free-MB floor on `/tmp` below which a node is refused a mint (#101).
 *
 * #101: claw-4's tmpfs filled 03:22-04:14Z and failed 4 jobs while memory
 * admission still passed — a dataplatform pytest run plus a site build wrote
 * GBs onto a 7.8 GB tmpfs. Chosen to refuse a node observed at 300 MB free
 * and admit one observed at 3 GB free (the two reference points the wave that
 * added this clause measured against), and to refuse NO claw on the fleet as
 * measured 2026-10-06 (claw-4 itself sat at ~4.7 GB free that day). 2,048 MB:
 * comfortably under the 3 GB admit case, comfortably over the 300 MB refuse
 * case, round enough to reason about.
 */
export const TMP_FREE_FLOOR_MB = 2048;

/**
 * Free-MB floor on the filesystem holding `~/.hadoku/jit` below which a node
 * is refused a mint (#101) — same reasoning and same value as
 * {@link TMP_FREE_FLOOR_MB}: JIT payloads and job workspaces land here, and a
 * node that cannot give a job `/tmp` space is no safer here.
 */
export const WORK_FREE_FLOOR_MB = 2048;

/**
 * THE FILL LINE A ROOT-DISK STORAGE ZONE IS SIZED UNDER, in percent used:
 * `garage-layout` gives the pool what is left below it after everything else
 * on `/`, and the doctor's `root-over-ceiling` finding fires when `/` crosses
 * it (the rest of the system has grown into the room the quota assumed). One
 * number, so the sizing and the alarm cannot drift apart.
 */
export const POOL_FILL_CEILING_PCT = 80;

// ── Alert lines ────────────────────────────────────────────────────────────

/** Free space on a node's `/` or `_work` below which the doctor is BLOCKING (the `node-disk` gate fails). */
export const DISK_BLOCKING_FREE_PCT = 10;
/** Free space on a node's `/` or `_work` below which the doctor is ADVISORY. */
export const DISK_ADVISORY_FREE_PCT = 20;

/**
 * A pool member's share of the pool at which it is worth a look (WARN), and the
 * one at which it pages (`ci:storage-pool`, #142): Garage is close to refusing
 * writes to it. Agreed with the operator for the gate; the doctor judges by
 * the same two numbers.
 */
export const POOL_FILL_ADVISORY_PCT = 75;
export const POOL_FILL_FULL_PCT = 85;

/**
 * CPU pressure (avg300 `cpu some`, %) at or above which every job on a node runs
 * measurably slower. The doctor's oversubscription finding judges the median at
 * the job limit against it; qualify's ramp judges each step's p90.
 */
export const CPU_PRESSURE_LINE_PCT = 20;
