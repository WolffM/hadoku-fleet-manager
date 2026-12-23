/**
 * TYPE companion for `fleet-dark.mjs`, so `src/fleet-outage.ts` can import it
 * (same arrangement as `gateway-status.d.mts`).
 */
export const MIN_DARK: number;
export function isFleetDark(dark: number, total: number): boolean;
