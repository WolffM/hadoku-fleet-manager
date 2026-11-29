/**
 * doctor-findings-offbooks — did work run on a node that the fleet's own
 * accounting cannot see? (fleet-manager#180)
 *
 * WHY THIS EXISTS. From 20:10Z on 2026-11-28 to 05:10Z the next day, a
 * session's `cargo test` ran on claw-1 as the ADMIN user, in a plain ssh
 * session. It drove the node's one rotational disk to 60-99 % io-PSI full.
 * It was no Runner.Worker and no dev-user `claude`, so `busyCount` read the
 * node idle, dispatch kept minting there, and the reboot cycle would have
 * drained it mid-run. The same day a peer session ran Forge out of
 * `~/lane-pre-failover` as admin on claw-4 and claw-5, for hours.
 *
 * Policy is settled: a session's work on a claw belongs to the `dev` role.
 * This check DETECTS work that skipped that rule; it is not a second rule.
 *
 * THE MEASUREMENT. A node-wide pressure reading cannot tell this apart. In a
 * 24-day backtest of "pressure while no CI job ran", 13 of 32 episodes were
 * off-books. The rest were qualify's disk tests, the Garage migration, or
 * unexplained, and any off-books run beside a CI job was missed. So the perf
 * probe reads the admin user's own session scopes from cgroupfs
 * (`adminSessions`, src/perf-probe.ts): the CPU and IO they used, and the
 * time their tasks stalled on IO. CI, dev, hosted tenants and Garage live in
 * other cgroups.
 *
 * Fleet tooling over ssh runs in those scopes too. Measured on 11-29 from the
 * counters since boot, on claws with no session scratch dirs, it averages
 * 0.4-1.5 CPU-hours a day, about 0.02-0.06 of a core. qualify's disk tests
 * run there as well, and that is the false positive this check cannot rule
 * out alone: the finding names any qualify result recorded on the node in
 * the window, and the top process.
 *
 * A tick is HOT when the admin sessions averaged at least
 * {@link OFFBOOKS_CORES} cores, or stalled on IO at least
 * {@link OFFBOOKS_IO_PCT} % of the interval. An episode is
 * {@link OFFBOOKS_MIN_TICKS} hot ticks in a row (15 min).
 *
 * ADVISORY, and it stays so until its false positives are counted. It holds
 * no mint, drains nothing and defers no reboot (fleet-manager#180: ship quiet
 * for 7 days, then promote with counts).
 *
 * COULD NOT LOOK is said, not skipped. The backstop is the exception: it is
 * the operator's workstation, its sessions are its own work, and the
 * controller samples it without ssh.
 */

import { ADVISORY } from './preflight.mjs';
import { f } from './doctor-findings-record.mjs';

/** Mean cores the admin sessions used over a tick, at or above which the tick is hot. */
export const OFFBOOKS_CORES = 0.5;
/** Percent of a tick some admin-session task stalled on IO, at or above which the tick is hot. */
export const OFFBOOKS_IO_PCT = 25;
/** Consecutive hot ticks (5 min each) that make an episode. */
export const OFFBOOKS_MIN_TICKS = 3;
/** The window judged; the same 24 h doctor already reads for `cpu-load`. */
export const OFFBOOKS_WINDOW_HOURS = 24;
/** Two rows further apart than this are not one interval: a missed tick breaks a run. */
const MAX_GAP_SEC = 900;

const r2 = (n) => Math.round(n * 100) / 100;

/**
 * One interval per consecutive pair of usable rows, within one boot. A
 * counter that went DOWN means the slice was recreated, so that pair is
 * dropped rather than read as negative work.
 */
function intervals(rows) {
	const out = [];
	for (let k = 1; k < rows.length; k++) {
		const a = rows[k - 1];
		const b = rows[k];
		const dt = (Date.parse(b.at) - Date.parse(a.at)) / 1000;
		if (!(dt > 0 && dt <= MAX_GAP_SEC) || a.bootId !== b.bootId) continue;
		const s0 = a.adminSessions;
		const s1 = b.adminSessions;
		const dCpu = s1.cpuUsec - s0.cpuUsec;
		const dIo = s1.ioSomeUsec - s0.ioSomeUsec;
		if (!(Number.isFinite(dCpu) && dCpu >= 0)) continue;
		out.push({
			from: a.at,
			at: b.at,
			cores: r2(dCpu / 1e6 / dt),
			ioPct: Number.isFinite(dIo) && dIo >= 0 ? r2((dIo / 1e6 / dt) * 100) : null,
			top: s1.top ?? null,
		});
	}
	return out;
}

/**
 * The off-books facet for one node: pure, from its perf rows. Joined onto
 * `$health` at run time and never stored (`healthRecord`).
 *
 * @param {object[]} rows the node's perf rows in the window, any order
 * @param {{unreadable?: string|null, backstop?: boolean, qualified?: {check: string, at: string}[]}} [opts]
 *   `qualified`: the qualify results recorded for this node in the window.
 */
export function offbooksFacet(rows, { unreadable = null, backstop = false, qualified = [] } = {}) {
	if (backstop)
		return {
			judged: false,
			applies: false,
			why: "the backstop is the operator's workstation: work in its sessions is its own",
		};
	if (unreadable) return { judged: false, applies: true, why: unreadable };
	const usable = rows
		.filter(
			(r) => r.ok && r.adminSessions?.inSession === true && Number.isFinite(r.adminSessions.cpuUsec)
		)
		.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
	if (usable.length < 2) {
		const outside = rows.some((r) => r.adminSessions?.inSession === false);
		return {
			judged: false,
			applies: true,
			why: outside
				? 'the perf probe does not run in an ssh session on this node, so there are no admin sessions to read'
				: rows.length === 0
					? `no perf samples for this node in the last ${OFFBOOKS_WINDOW_HOURS} h; is fleet:perf-samples running?`
					: `${rows.length} perf sample(s) in the last ${OFFBOOKS_WINDOW_HOURS} h, ${usable.length} carrying the admin sessions' counters; two are needed for one interval`,
		};
	}
	const ticks = intervals(usable);
	const hot = (t) => t.cores >= OFFBOOKS_CORES || (t.ioPct ?? 0) >= OFFBOOKS_IO_PCT;
	const runs = [];
	let cur = [];
	for (const t of ticks) {
		const continues = cur.length > 0 && cur[cur.length - 1].at === t.from;
		if (hot(t) && (continues || cur.length === 0)) cur.push(t);
		else {
			if (cur.length) runs.push(cur);
			cur = hot(t) ? [t] : [];
		}
	}
	if (cur.length) runs.push(cur);
	const episodes = runs
		.filter((run) => run.length >= OFFBOOKS_MIN_TICKS)
		.map((run) => ({
			from: run[0].from,
			to: run[run.length - 1].at,
			ticks: run.length,
			peakCores: Math.max(...run.map((t) => t.cores)),
			peakIoPct: Math.max(...run.map((t) => t.ioPct ?? 0)),
			cpuHours: r2(
				run.reduce((s, t) => s + t.cores * ((Date.parse(t.at) - Date.parse(t.from)) / 3.6e6), 0)
			),
			top: run.findLast((t) => t.top)?.top ?? null,
		}));
	return {
		judged: true,
		applies: true,
		ticks: ticks.length,
		hotTicks: ticks.filter(hot).length,
		episodes,
		qualified,
	};
}

const hhmm = (iso) => `${iso.slice(5, 10)} ${iso.slice(11, 16)}Z`;

/** @param {{node: string|null, offbooksWork?: ReturnType<typeof offbooksFacet>}} health */
export function offbooksFindings(health) {
	const o = health.offbooksWork;
	if (!o || !o.applies) return [];
	if (!o.judged)
		return [
			f(
				health,
				'offbooks-work',
				ADVISORY,
				'unjudged',
				`could not judge whether work outside the fleet's accounting ran here: ${o.why}.`
			),
		];
	if (!o.episodes.length) return [];
	const longest = o.episodes.reduce((a, b) => (b.ticks > a.ticks ? b : a));
	const cpuHours = r2(o.episodes.reduce((s, e) => s + e.cpuHours, 0));
	const qualify = o.qualified.length
		? ` qualify recorded ${o.qualified.map((q) => `${q.check} at ${hhmm(q.at)}`).join(', ')} on this node in the window; if this is its own test, the work is the fleet's.`
		: '';
	return [
		f(
			health,
			'offbooks-work',
			ADVISORY,
			'offbooks-work',
			`${o.episodes.length} stretch(es) of work ran in the admin user's ssh sessions in the last ` +
				`${OFFBOOKS_WINDOW_HOURS} h: not CI, not a dev session, not a hosted tenant. The longest ran ` +
				`${hhmm(longest.from)} to ${hhmm(longest.to)} (${longest.ticks * 5} min) at up to ` +
				`${longest.peakCores} cores, with its IO stalled up to ${longest.peakIoPct} % of the time` +
				(longest.top ? `; top process ${longest.top.comm} (${longest.top.cpuSec} CPU-s)` : '') +
				`. ${cpuHours} CPU-hours in all. busyCount, dispatch and the reboot cycle cannot see this ` +
				'work. A session belongs to the dev role (`users.dev`, `fleet node-users --dev`).' +
				qualify +
				' Advisory while its false positives are counted (fleet-manager#180).',
			{
				episodes: o.episodes.length,
				cpuHours,
				longestMin: longest.ticks * 5,
				peakCores: Math.max(...o.episodes.map((e) => e.peakCores)),
				peakIoPct: Math.max(...o.episodes.map((e) => e.peakIoPct)),
				top: longest.top?.comm ?? null,
				qualified: o.qualified.length,
			}
		),
	];
}
