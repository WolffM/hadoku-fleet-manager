/**
 * Admission math for `routes/fleet.ts` — a pure move out of that file (wave
 * 5r lane A), split off because the module crossed the 800-line source
 * ceiling: free capacity against the budget that actually gates a node
 * (`admission`), and the operator's `fleet backstop --force` switch, read
 * for the wire (`forcedForReport`).
 */
import type { NodeProbe } from '../lib/node-probe.js';
import { mintBudget } from '../runners/ephemeral.js';
import { LEDGER_FRESH_MS } from '../runners/capacity-ledger.js';
import { activeForces, readForce } from '../runners/backstop-force.js';
import type { FleetReport } from '../fleet-report-types.js';
import type {
	AdmissionBasis,
	AdmissionCaveat,
	FleetMachineLedger,
} from '../fleet-report-types-machines.js';
import type { ManifestNode } from './fleet-manifest.js';

/**
 * The green light, for the panel. `null` is "could not read the switch file",
 * never "off" — a corrupt switch rendered as nothing forced is the same
 * collapse this report refuses everywhere else.
 */
export function forcedForReport(): FleetReport['fleet']['backstopForced'] {
	try {
		return activeForces(readForce()).map((f) => ({
			node: f.node,
			since: f.record.since,
			until: f.record.until,
			remainingMin: f.remainingMin,
			reason: f.record.reason,
			by: f.record.by,
		}));
	} catch {
		return null;
	}
}

/**
 * Free capacity against the budget that really gates this node.
 *
 * Two different questions wear the word "capacity" in this payload, and the
 * panel has now printed the wrong one twice. See `FleetMachine.admissionFree`
 * for which is which and why the ladder's own numbers are left alone.
 */
export function admission(
	m: ManifestNode,
	p: NodeProbe | undefined,
	ledger: Pick<FleetMachineLedger, 'at' | 'budget' | 'inFlight'> | null = null,
	nowMs: number = Date.now()
): {
	admissionCapacity: number | null;
	admissionFree: number | null;
	admissionBasis: AdmissionBasis | null;
	admissionCaveat: AdmissionCaveat | null;
} {
	if (!p?.reachable) {
		// UNKNOWN, and it has to survive as unknown all the way to the rollup.
		// `admissionCaveat` is what carries it: the two nulls below are
		// indistinguishable from a node with no room once anything sums them.
		return {
			admissionCapacity: null,
			admissionFree: null,
			admissionBasis: null,
			admissionCaveat: 'unreachable',
		};
	}
	if (m.ephemeral) {
		// The DISPATCHER's budget, from the dispatcher's own function — see
		// `mintBudget`. Reading `m.maxConcurrent` directly here is what let this
		// report `null` for a node `ephemeral-tick` was actively minting on,
		// because the tick falls back and this did not.
		const budget = mintBudget(m);
		return {
			admissionCapacity: budget.slots,
			admissionFree:
				ledgerFree(ledger, budget.slots, nowMs) ?? Math.max(0, budget.slots - p.workers),
			admissionBasis: 'dispatcher',
			admissionCaveat: budget.basis === 'declared' ? null : 'undeclared',
		};
	}
	return {
		admissionCapacity: p.capacity,
		admissionFree: p.free,
		admissionBasis: 'standing',
		admissionCaveat: null,
	};
}

/**
 * FREE SLOTS AS THE DISPATCHER CHARGES THEM, from its own ledger
 * (`capacity-ledger.ts`): `budget` is `maxConcurrent` less the held warm
 * listeners, `inFlight` is `slotsInFlight`. The probe's guess beside it,
 * capacity less every Runner.Worker the probe counted, charges a held
 * listener's job against a slot already out of the budget, and on 2026-11-08
 * 03:41Z read free 1 on every jdk21 claw while the dispatcher refused each
 * one `at capacity: 1/1`. Until this moved here only the capacity sampler
 * corrected it, so the panel and the mintable total kept the guess.
 *
 * `null` (use the probe) without a ledger entry, which is every standing node
 * and every ephemeral node before this process's first pass, or with one older
 * than `LEDGER_FRESH_MS`. Capped by today's capacity: a fresh ledger can still
 * predate a `maxConcurrent` cut (2026-11-09 15:31:25Z, claw-1 cut 2 to 1, the
 * last pass still budget 2).
 */
export function ledgerFree(
	ledger: Pick<FleetMachineLedger, 'at' | 'budget' | 'inFlight'> | null,
	capacity: number,
	nowMs: number
): number | null {
	if (!ledger) return null;
	const at = Date.parse(ledger.at);
	if (!Number.isFinite(at) || nowMs - at > LEDGER_FRESH_MS) return null;
	return Math.min(capacity, Math.max(0, Math.min(ledger.budget, capacity) - ledger.inFlight));
}
