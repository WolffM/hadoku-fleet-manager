/**
 * WHEN IS THE FLEET DARK, rather than one claw down? One rule, two readers.
 *
 * At least `MIN_DARK` in-service claws are unreachable AND they are at least
 * half of the in-service claws. That points at the observer, the network or
 * the power, never at the claws one by one.
 *
 *   - `src/fleet-outage.ts` raises one fleet-outage post on it, from the fast
 *     loop's probe (2026-11-30 power cut; posted since fleet-manager#327).
 *   - `host-reliability.mjs` does not charge a claw for a sample taken while
 *     the fleet was dark (fleet-manager#329): on 12-17, 12-21 and 12-22 the
 *     observer lost 7 or 8 claws at the same tick, and every claw was charged
 *     the same windows to the minute, so none of them could hold a standby.
 *
 * Pure and zero-import.
 */
export const MIN_DARK = 3;

/**
 * @param {number} dark   in-service claws unreachable this pass
 * @param {number} total  in-service claws this pass
 */
export function isFleetDark(dark, total) {
	return dark >= MIN_DARK && dark * 2 >= total;
}
