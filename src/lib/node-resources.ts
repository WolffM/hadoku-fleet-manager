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
	memoryMinMb: 1536,
	memoryMaxMb: 4096,
} as const;
