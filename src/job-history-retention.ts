/**
 * job-history's retention window, as a LEAF module: it imports nothing.
 *
 * Split out of `job-history-store.ts` (fleet-manager#228) because both the
 * store and the probe ledger (`job-history-probe-ledger.ts`) cut by it, and
 * the store also imports the ledger: while the cutoff lived in the store, the
 * ledger importing it closed a runtime import cycle. `job-history-store.ts`
 * still re-exports {@link RETENTION_DAYS}, so its many readers (src/, and the
 * scripts that import it from `dist/`) are unchanged.
 */

/**
 * THE RETENTION RULE. Records are kept by AGE, and this is the only rule that
 * decides what the window holds. The panel is about trend, so it wants days,
 * not job count.
 */
export const RETENTION_DAYS = 14;

/** The oldest `startedAt` the window keeps, as an ISO string. */
export function cutoffIso(now = Date.now()): string {
	return new Date(now - RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
}
