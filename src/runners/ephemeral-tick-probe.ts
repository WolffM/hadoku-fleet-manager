/**
 * THE PER-NODE MEMORY/SPACE PROBE — one `free -m` + `df` ssh per minting
 * node per tick, read once and shared by every consumer that needs it
 * (admission's free/ceiling figures, the shared-hosting held-back share,
 * disk-watch's early warning registry). Split out of `ephemeral-tick.ts`
 * (wave shrink-1 lane B, 800-line ceiling): this is the one place that
 * reaches the nodes; `dispatchEphemeral` itself only reads the maps back.
 */
import { logger } from '../host.js';
import { ciCeilingMb, takeTier1Min, TIER1_MIN_PROBE } from '../lib/node-resources.js';
import { recordDiskReadings } from './disk-watch.js';
import type { HostingHold } from './ephemeral-admission.js';
import {
	heldBackMb,
	sliceUsageProbe,
	takeSliceUsage,
	type SharedHosting,
} from './hosting-record.js';
import {
	LEARN_MIN_HOURS,
	hourKey,
	learnedHold,
	observeSliceUsage,
	sliceKey,
} from './hosting-usage.js';
import {
	SPACE_PROBE_DF_CMD,
	parseSpaceProbe,
	shellOnNode,
	type EphemeralTickInput,
} from './ephemeral-shared.js';
import { ciLineMb, ciLineProbe, takeCiLine } from './ci-line.js';

/** #101: which nodes have already had their `/tmp`/`_work` free space logged
 * once this process's lifetime — see `probeNodeMemory`'s own call below.
 * Module-level so "once" means once per mgmt-api process, not once per
 * 15 s tick; reset is never needed because a restart clears it along with
 * everything else in-memory here. */
const loggedSpaceProbeOnce = new Set<string>();

/** Which hour each slice's hold line was last logged for: one line per slice per hour. */
const holdLoggedHour = new Map<string, string>();

/** Test seam. Not part of the supported API. */
export function __resetSpaceProbeLogForTesting(): void {
	loggedSpaceProbeOnce.clear();
	holdLoggedHour.clear();
}

/**
 * Each shared slice's hold-back, learned from its own history when it has
 * enough (`hosting-usage.ts`), the declared rule (`heldBackMb`) until then.
 * This tick's readings are recorded first, so the learned value already
 * includes them. Logged once an hour per slice with both figures and which
 * decided. grep: "[hosting-usage] hold".
 */
function sliceHolds(
	node: string,
	hosted: readonly SharedHosting[],
	sliceCurrentMb: ReadonlyMap<string, number | null>,
	nowMs = Date.now()
): HostingHold[] {
	const stats = observeSliceUsage(
		hosted.map((h) => ({ node, tenant: h.tenant, mb: sliceCurrentMb.get(h.tenant) ?? null })),
		{
			nowMs,
			onUnreadable: (path) =>
				logger.warn(`[hosting-usage] ${path} does not parse; starting a fresh record`),
		}
	);
	return hosted.map((h) => {
		const key = sliceKey(node, h.tenant);
		const s = stats.get(key) ?? null;
		const currentMb = sliceCurrentMb.get(h.tenant) ?? null;
		const declared = heldBackMb({
			declaredMb: h.memoryMb,
			sliceCurrentMb: currentMb,
			since: h.since,
			nowMs,
			...(h.steadyMb !== undefined ? { steadyMb: h.steadyMb } : {}),
		});
		const learned = learnedHold({
			declaredMb: h.memoryMb,
			currentMb,
			since: h.since,
			stats: s,
			nowMs,
		});
		if (holdLoggedHour.get(key) !== hourKey(nowMs)) {
			holdLoggedHour.set(key, hourKey(nowMs));
			logger.info(
				`[hosting-usage] hold ${key}: ${learned ? `learned ${learned.holdMb}MB` : `declared ${declared}MB`} decides ` +
					(learned
						? `(declared rule ${declared}; envelope ${learned.envelopeMb}, up mark ${learned.upMarkMb}, `
						: `(learning, ${LEARN_MIN_HOURS}h needed; `) +
					`current ${currentMb ?? 'unread'}, declared ${h.memoryMb}` +
					(s
						? `, mean ${s.meanMb} sd ${s.sdMb} peak ${s.peakMb} idle ${s.idleMb} over ${s.hours}h)`
						: ', no readings)')
			);
		}
		return { tenant: h.tenant, mb: learned ? learned.holdMb : declared };
	});
}

export interface NodeMemoryProbe {
	freeMbByNode: Map<string, number>;
	sliceCeilingMbByNode: Map<string, number>;
	tmpFreeMbByNode: Map<string, number | null>;
	tmpSizeMbByNode: Map<string, number | null>;
	workFreeMbByNode: Map<string, number | null>;
	/** Per node, each shared hosting slice's held-back share (fleet-manager#58). */
	heldBackByNode: Map<string, HostingHold[]>;
	/** Per hosting node with a CI line, the line in MiB (`ci-line.ts`, fleet-manager#191). */
	ciLineMbByNode: Map<string, number>;
}

/**
 * REAL free memory, in MB, read from the nodes.
 *
 * The tier probe's `free` is FREE SLOTS (`cap - workers`), not megabytes, and
 * passing it as `freeMb` made admission compute `3 - 4096` and refuse every
 * mint forever — a units mismatch that reads as a correctly-wired dispatcher
 * declining work. One ssh per EPHEMERAL node per tick, so the cost is
 * bounded by the pilot's size, not the fleet's.
 *
 * INSTALLED capacity rides the same call, in the same `free -m` line. It is
 * what the per-unit cap is derived from (`MemTotal − minFreeMb`, the slice's
 * own ceiling — see `unitMemoryMaxMb`), and adding a second ssh for a number
 * already on this line would have doubled the tick's per-node cost for
 * nothing. `$7` is available, `$2` is total; the warm half reads the same two
 * columns the same way.
 *
 * #101: SPACE, read on the SAME ssh call as `free -m` rather than a second
 * round-trip — the fleet already blacked itself out once on an
 * unconditional per-node call run too often (REAP_INTERVAL_MS,
 * 2026-09-06), and this one piggybacks on a call this tick already makes.
 * `df -Pm` (POSIX, MB) on `/tmp`, and on whichever of `~/.hadoku/jit`,
 * `~/.hadoku`, or `$HOME` exists — a node that has never minted has no
 * `jit` directory yet, and that absence is not "unreadable". ALWAYS set,
 * never left unset: `undefined` on `AdmissionInput.tmpFreeMb`/`workFreeMb`
 * means "this caller never looked" (prove-job's literal only) and the
 * live tick must never silently become that caller — see `AdmissionInput`.
 *
 * SHARED HOSTING (src/runners/hosting-record.ts): a hosting node's probe also
 * reads the tenant slice's usage, on the same ssh, so admission can hold back
 * exactly the part of the slice the tenant is not using yet: the part of its
 * LEARNED envelope once it has history, of its declaration until then
 * (`sliceHolds`).
 */
export async function probeNodeMemory(
	minting: readonly string[],
	input: EphemeralTickInput,
	sh: typeof shellOnNode,
	sharedHosting: Record<string, SharedHosting[]>
): Promise<NodeMemoryProbe> {
	const freeMbByNode = new Map<string, number>();
	const sliceCeilingMbByNode = new Map<string, number>();
	const tmpFreeMbByNode = new Map<string, number | null>();
	const tmpSizeMbByNode = new Map<string, number | null>();
	const workFreeMbByNode = new Map<string, number | null>();
	const heldBackByNode = new Map<string, HostingHold[]>();
	const ciLineMbByNode = new Map<string, number>();
	await Promise.all(
		minting.map(async (name) => {
			const hosted = sharedHosting[name] ?? [];
			const raw = await sh(
				name,
				"free -m | awk '/^Mem:/{print $7, $2}'; " +
					SPACE_PROBE_DF_CMD +
					`; ${TIER1_MIN_PROBE}` +
					(hosted.length
						? `; ${sliceUsageProbe(hosted.map((h) => h.tenant))}; ${ciLineProbe()}`
						: '')
			);
			const { rest: afterTier1, holds: tier1 } = takeTier1Min(raw);
			const { rest: afterLine, line } = takeCiLine(afterTier1);
			const { rest: out, sliceCurrentMb } = takeSliceUsage(afterLine);
			// Every tier-1 hold on the node: each tenant's unused share, and the
			// whole guarantee of a tier-1 system slice (Garage's) the kernel reports.
			const holds = [...(hosted.length ? sliceHolds(name, hosted, sliceCurrentMb) : []), ...tier1];
			if (holds.length) heldBackByNode.set(name, holds);
			const { first, tmpFreeMb, tmpSizeMb, workFreeMb } = parseSpaceProbe(out);
			const [free, total] = first.split(/\s+/).map(Number);
			if (Number.isFinite(free) && free > 0) freeMbByNode.set(name, free);
			// CI's ceiling, from the resource manager (`ciCeilingMb`): MemTotal less
			// the node's floor, no more than a declared allowance (the backstop's).
			// A node whose total is under its own floor is a manifest error and
			// must not become a cap of zero, so it gets no ceiling at all.
			const ceiling = ciCeilingMb(input.nodes[name], total);
			if (ceiling !== null && ceiling > 0) sliceCeilingMbByNode.set(name, ceiling);
			// THE CI LINE (fleet-manager#191): only a hosting node has one, and only
			// there does the probe ask. An unreadable line falls back to the one
			// CI_HEADROOM writes, so a reply without it never reads as no line.
			if (hosted.length && raw !== null) {
				const lineMb = ciLineMb({
					read: line,
					sliceCeilingMb: sliceCeilingMbByNode.get(name),
					heldSlices: [...hosted, ...tier1.map((h) => ({ memoryMb: h.mb }))],
				});
				if (lineMb !== undefined) ciLineMbByNode.set(name, lineMb);
			}
			tmpFreeMbByNode.set(name, tmpFreeMb);
			tmpSizeMbByNode.set(name, tmpSizeMb);
			workFreeMbByNode.set(name, workFreeMb);
			// LOGGED ONCE PER PROCESS LIFETIME PER NODE, not every 15 s tick —
			// `runner-health.ts`'s own tick, and any verdict CHANGE below, are the
			// other two places this is visible. grep: "space probe".
			if (!loggedSpaceProbeOnce.has(name)) {
				loggedSpaceProbeOnce.add(name);
				logger.info(
					`[ephemeral-tick] space probe ${name}: /tmp free=${tmpFreeMb ?? 'unreadable'}MB ` +
						`of ${tmpSizeMb ?? 'unknown'}MB, ` +
						`_work free=${workFreeMb ?? 'unreadable'}MB`
				);
			}
		})
	);
	// Wave 4c §F: hand the SAME per-node space-probe maps this tick already
	// built for admission's own space clause to the early-warning registry in
	// disk-watch.ts/runner-health.ts. No second probe, no second ssh — see
	// disk-watch.ts's own header for why this registry lives there instead of
	// beside the admission verdict snapshot here, and why WHOLESALE replace is the rule.
	recordDiskReadings(tmpFreeMbByNode, workFreeMbByNode, tmpSizeMbByNode);
	return {
		freeMbByNode,
		sliceCeilingMbByNode,
		tmpFreeMbByNode,
		tmpSizeMbByNode,
		workFreeMbByNode,
		heldBackByNode,
		ciLineMbByNode,
	};
}
