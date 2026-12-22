/**
 * TYPE companion for `gateway-status.mjs`, so `src/fleet-outage.ts` can import
 * it (same arrangement as `demand-derive.d.mts`; tsc type-checks against this
 * and leaves the `.mjs` out of the program). Only what `src/` reads.
 */
export const GATEWAY_PAGES: { radios: string; devices: string };

export interface GatewayConfig {
	gateway: string;
	bridge: { ssid: string; mac: string; ip: string | null; band: '2G' | '5G' | null };
	nodes: Record<string, { mac: string; ip: string }>;
}

export function gatewayConfig(manifest: unknown): GatewayConfig | { error: string };

export interface GatewayProblem {
	status: 'drift' | 'unreachable';
	why: string;
	node?: string;
}

export function judgeGateway(
	pages: { radios: string | { error: string }; devices: string | { error: string } },
	cfg: GatewayConfig
): GatewayProblem[];
