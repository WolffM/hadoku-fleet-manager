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
 * THE RULE (`scripts/lib/fleet-dark.mjs`, shared with host-reliability). A
 * pass is DARK when at least `MIN_DARK` in-service claws are
 * unreachable AND they are at least half of the in-service claws. A claw is
 * in service when it is in the manifest, is not hokon (pm2-host), and is not
 * drained or `placement: "excluded"`, since an operator may have powered those
 * off on purpose. `RAISE_AFTER` dark passes in a row raise it once, with the
 * claws, their probe reasons, and the gateway's own diagnosis; the first pass
 * after that which is not dark records the recovery and how long it lasted.
 * One dark pass alone is not enough, so a probe blip does not raise it.
 *
 * POSTED since fleet-manager#327 (2026-12-22): once at the raise and once at
 * the recovery, per episode. It was quiet from 2026-12-01; the record read
 * before promoting it holds 9 raises (12-08, 12-17 x2, 12-21 x3, 12-22 x3),
 * every one a pass where the observer really could reach none of the dark
 * claws, and no false positive. While a pass is dark the per-node
 * could-not-look alerters hold their own posts (`fleetOutageHold`,
 * fleet-outage-store.ts), so this post is the one a person reads.
 *
 * THE EPISODE IS ON DISK (`fleet-outage.json` under stateDir). It lived in
 * memory, so every mgmt-api restart during an outage raised the same outage
 * again: three raises for the one 12-21 episode (01:37Z, then 04:56Z from the
 * other color's fresh process, then 05:16Z after a restart). Read once per
 * process; a raise recorded by the previous process is not raised again, and
 * its recovery is said by whichever process sees the fleet answer.
 */
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { logger, postDiscord, stateDir } from './host.js';
import { writeJsonAtomic } from './lib/atomic-json.js';
import { __resetFleetOutageStoreForTesting, setFleetOutage } from './fleet-outage-store.js';
import { gatewayConfig, GATEWAY_PAGES, judgeGateway } from '../scripts/lib/gateway-status.mjs';
import { isFleetDark, MIN_DARK } from '../scripts/lib/fleet-dark.mjs';

export { MIN_DARK };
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
	return { dark, total, outage: isFleetDark(dark.length, total) };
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

const EPISODE_FILE = 'fleet-outage.json';

let darkStreak = 0;
let darkSince: number | null = null;
let raisedAt: number | null = null;
let raisedDark: string[] = [];
let episodeLoaded = false;

function loadEpisode(): void {
	if (episodeLoaded) return;
	episodeLoaded = true;
	try {
		const raw = JSON.parse(readFileSync(join(stateDir(), EPISODE_FILE), 'utf8')) as {
			raisedAt?: unknown;
			raisedDark?: unknown;
		};
		const at = typeof raw.raisedAt === 'string' ? Date.parse(raw.raisedAt) : NaN;
		if (Number.isNaN(at)) return;
		raisedAt = at;
		raisedDark = Array.isArray(raw.raisedDark)
			? raw.raisedDark.filter((n): n is string => typeof n === 'string')
			: [];
	} catch (err) {
		// No file is the normal case: no episode open. Anything else is said, and
		// costs at most one repeated raise.
		if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
			logger.warn(
				`[fleet-outage] ${EPISODE_FILE} unreadable, no episode assumed open: ` +
					(err instanceof Error ? err.message : String(err))
			);
	}
}

async function saveEpisode(): Promise<void> {
	await writeJsonAtomic(
		join(stateDir(), EPISODE_FILE),
		raisedAt === null ? {} : { raisedAt: new Date(raisedAt).toISOString(), raisedDark }
	);
}

/** The host's post writes the ledger row too, so the digest and the site still read it back. */
async function say(line: string): Promise<void> {
	logger.warn(`[fleet-outage] ${line}`);
	await postDiscord(line, 'fleet-outage');
}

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
	loadEpisode();

	if (!pass.outage) {
		darkStreak = 0;
		darkSince = null;
		setFleetOutage({
			at: new Date(now).toISOString(),
			since: null,
			dark: pass.dark,
			total: pass.total,
			outage: false,
			raised: false,
		});
		if (raisedAt === null) return null;
		const mins = Math.max(1, Math.round((now - raisedAt) / 60_000));
		const line =
			`✅ FLEET OUTAGE over: ${pass.total - pass.dark.length} of ${pass.total} claws reachable ` +
			`again after ~${mins} min` +
			(pass.dark.length ? `; still dark: ${pass.dark.join(', ')}` : '') +
			` (dark at the start: ${raisedDark.join(', ')})`;
		raisedAt = null;
		raisedDark = [];
		await saveEpisode();
		await say(line);
		return line;
	}

	darkStreak++;
	darkSince ??= now;
	// Published BEFORE the raise decision and the gateway read, so an alerter
	// running while this pass awaits the gateway already holds.
	const verdict = {
		at: new Date(now).toISOString(),
		since: new Date(darkSince).toISOString(),
		dark: pass.dark,
		total: pass.total,
		outage: true,
		raised: raisedAt !== null,
	};
	setFleetOutage(verdict);
	if (raisedAt !== null || darkStreak < RAISE_AFTER) return null;
	raisedAt = now;
	raisedDark = pass.dark;
	setFleetOutage({ ...verdict, raised: true });
	await saveEpisode();
	const gateway = await (input.diagnose ?? ((m) => diagnoseGateway(m)))(input.manifest);
	const line =
		`🌑 FLEET OUTAGE: ${pass.dark.length} of ${pass.total} in-service claws unreachable ` +
		`for ${darkStreak} passes in a row — at once, which is the network or the power, not ${pass.dark.length} ` +
		`separate machines. Per-node "could not look" alerts are held to the ledger until it clears. ` +
		`${reasons(pass.dark, input.probe)}. Gateway: ${gateway}`;
	await say(line);
	return line;
}

/** Test seam. `keepEpisode` simulates a restart: memory gone, the episode file kept. */
export function __resetFleetOutageForTesting({ keepEpisode = false } = {}): void {
	darkStreak = 0;
	darkSince = null;
	raisedAt = null;
	raisedDark = [];
	episodeLoaded = false;
	__resetFleetOutageStoreForTesting();
	if (!keepEpisode) rmSync(join(stateDir(), EPISODE_FILE), { force: true });
}
