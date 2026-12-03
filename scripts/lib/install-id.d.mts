/**
 * TYPE companion for `install-id.mjs`, so `src/standalone.ts` can import it
 * (same arrangement as `gateway-status.d.mts`).
 */
export function installHeaders(): Record<string, string>;

export function resetInstallHeaders(): void;
