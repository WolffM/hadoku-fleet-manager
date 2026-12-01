/**
 * A fleet-wide outage, named as one (QUIET since 2026-12-01).
 *
 * WHY. On 2026-11-30 a power cut took the garage's six claws off the network
 * for ~45 minutes. The fast loop saw every one of them unreachable on every
 * pass, and what reached a person was per-node and per-label: offline-node
 * lines, label-floor lines, queued-job lines. Nothing said "most of the fleet
 * went dark at once", which points at the network or the power, not at six
 * separate machines. Nothing said whether the gateway still answered either,
 * which is the first thing to know when the cause is the LAN.
 *
 * THE RULE. A pass is DARK when at least `MIN_DARK` in-service claws are
 * unreachable AND they are at least half of the in-service claws. A claw is
 * in service when it is in the manifest, is not hokon (pm2-host), and is not
 * drained or `placement: "excluded"`, since an operator may have powered those
 * off on purpose. `RAISE_AFTER` dark passes in a row raise it once, with the
 * claws, their probe reasons, and the gateway's own diagnosis; the first pass
 * after that which is not dark records the recovery and how long it lasted.
 * One dark pass alone is not enough, so a probe blip does not raise it.
 *
 * QUIET. It goes to the alert ledger (`recordAlertQuietly`) and a warn line,
 * never Discord, until a week of it has been read (from 2026-12-08), as every
 * new alert does here.
 */
import { logger, recordAlertQuietly } from './host.js';
import { gatewayConfig, GATEWAY_PAGES, judgeGateway } from '../scripts/lib/gateway-status.mjs';

export const MIN_DARK = 3;
export const RAISE_AFTER = 2;
const GATEWAY_TIMEOUT_MS = 5_000;

export interface OutageProbe {
	reachable: boolean;
	unreachableWhy?: string;
}

/** The pure half: which in-service claws are dark this pass, and is it an outage. */
export function judgeOutagePass(
	inService: readonly string[],
	probe: ReadonlyMap<string, OutageProbe>
): { dark: string[]; total: number; outage: boolean } {
	// A claw the probe has no row for was not looked at, which is not dark.
	const dark = inService.filter((n) => probe.has(n) && probe.get(n)?.reachable === false).sort();
	const total = inService.length;
	return { dark, total, outage: dark.length >= MIN_DARK && dark.length * 2 >= total };
}

/** The gateway's diagnosis in one line. Never throws: a failed read IS the diagnosis. */
export type GatewayDiagnose = (manifest: unknown) => Promise<string>;

function transportError(err: unknown): string {
	if (!(err instanceof Error)) return String(err);
	const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause;
	const detail = cause?.code ?? cause?.message;
	return detail && !err.message.includes(detail) ? `${err.message} (${detail})` : err.message;
}

/**
 * Read the gateway's two no-login status pages and judge them with the same
 * code the nightly preflight uses. `origin` is a test seam (a loopback server);
 * production reads `http://<lan.gateway>`.
 */
export async function diagnoseGateway(manifest: unknown, origin?: string): Promise<string> {
	const cfg = gatewayConfig(manifest);
	if ('error' in cfg) return `not checked: ${cfg.error}`;
	const base = origin ?? `http://${cfg.gateway}`;
	const page = async (path: string): Promise<string | { error: string }> => {
		try {
			const resp = await fetch(`${base}${path}`, {
				signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
			});
			if (!resp.ok) return { error: `${path}: HTTP ${resp.status}` };
			return await resp.text();
		} catch (err) {
			return { error: `${path}: ${transportError(err)}` };
		}
	};
	const [radios, devices] = await Promise.all([
		page(GATEWAY_PAGES.radios),
		page(GATEWAY_PAGES.devices),
	]);
	const problems = judgeGateway({ radios, devices }, cfg);
	if (!problems.length)
		return 'it answers, the bridge is joined, and every node with a recorded address is at it';
	return problems.map((p) => p.why).join('; ');
}

let darkStreak = 0;
let raisedAt: number | null = null;
let raisedDark: string[] = [];

function reasons(dark: readonly string[], probe: ReadonlyMap<string, OutageProbe>): string {
	const byWhy = new Map<string, string[]>();
	for (const n of dark) {
		const why = probe.get(n)?.unreachableWhy ?? 'no ssh answer';
		byWhy.set(why, [...(byWhy.get(why) ?? []), n]);
	}
	return [...byWhy.entries()].map(([why, nodes]) => `${nodes.join(', ')}: ${why}`).join('; ');
}

/**
 * One fast-loop pass. Awaited by the tick, so the gateway read (only on the
 * pass that raises, at most `GATEWAY_TIMEOUT_MS`) lands in the same pass.
 * Returns what it recorded, for tests and the tick's own log.
 */
export async function observeFleetOutage(input: {
	manifest: unknown;
	inService: readonly string[];
	probe: ReadonlyMap<string, OutageProbe>;
	nowMs?: number;
	diagnose?: GatewayDiagnose;
}): Promise<string | null> {
	const now = input.nowMs ?? Date.now();
	const pass = judgeOutagePass(input.inService, input.probe);

	if (!pass.outage) {
		darkStreak = 0;
		if (raisedAt === null) return null;
		const mins = Math.max(1, Math.round((now - raisedAt) / 60_000));
		const line =
			`✅ FLEET OUTAGE over (quiet): ${pass.total - pass.dark.length} of ${pass.total} claws reachable ` +
			`again after ~${mins} min` +
			(pass.dark.length ? `; still dark: ${pass.dark.join(', ')}` : '') +
			` (dark at the start: ${raisedDark.join(', ')})`;
		raisedAt = null;
		raisedDark = [];
		logger.warn(`[fleet-outage] ${line}`);
		recordAlertQuietly(line, 'fleet-outage');
		return line;
	}

	darkStreak++;
	if (raisedAt !== null || darkStreak < RAISE_AFTER) return null;
	raisedAt = now;
	raisedDark = pass.dark;
	const gateway = await (input.diagnose ?? ((m) => diagnoseGateway(m)))(input.manifest);
	const line =
		`🌑 FLEET OUTAGE (quiet): ${pass.dark.length} of ${pass.total} in-service claws unreachable ` +
		`for ${darkStreak} passes in a row — at once, which is the network or the power, not ${pass.dark.length} ` +
		`separate machines. ${reasons(pass.dark, input.probe)}. Gateway: ${gateway}`;
	logger.warn(`[fleet-outage] ${line}`);
	recordAlertQuietly(line, 'fleet-outage');
	return line;
}

export function __resetFleetOutageForTesting(): void {
	darkStreak = 0;
	raisedAt = null;
	raisedDark = [];
}
