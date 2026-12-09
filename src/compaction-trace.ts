/**
 * THE HOST-PRESSURE WARNING TRACES WHO STARTS COMPACTIONS, BY ITSELF.
 *
 * WHAT FAILURE IT CATCHES (hadoku_site#704, built by hadoku_site#807).
 * Production stalls on direct memory compaction while 20-33 GB is available:
 * 83% of prod's stall time on 2026-12-02 was compaction stalls, and 97% of
 * the host's compactions since boot fail (compact_fail 3,399,341 of
 * compact_stall 3,513,716 on 2026-12-09). The THP/defrag change that would
 * end it depends on WHICH task's high-order allocations start them. Only a
 * root tracefs read can say, the operator cannot run one by hand while the
 * warning fires, so the warning runs one: `scripts/compaction-trace.sh`,
 * installed once as `/usr/local/sbin/compaction-trace` with a sudo grant for
 * exactly `compaction-trace capture`.
 *
 * WHEN. On a warning's `enter` that has a memory line (prod or host memory
 * some). Compaction stalls are memory stalls; an io-only or throttle-only
 * episode is not what #704 asks about.
 *
 * BOUNDS. The helper enforces them as root (one capture at a time, at most one
 * start an hour, 90 s, read-only, every exit restores the tracepoints). This
 * side adds its own so it does not even call sudo more often: one call in
 * flight, at most one per {@link COMPACTION_TRACE_GAP_MS}, and a hard timeout.
 * The call is never awaited by the 2 s sampler.
 *
 * NOT INSTALLED YET. Without the helper it says so once per process and does
 * nothing else (a stat per trigger, no sudo). With the helper but no grant
 * (`sudo -n` asks for a password) it says so once and stops calling sudo for
 * the life of the process, so no auth-log noise repeats.
 *
 * WHO READS THE OUTPUT. Each capture is a file under /var/log/compaction-trace/
 * and a quiet ledger row, `alert.mgmt.host-pressure-trace`, naming the file
 * and the top tasks (its own source, so `alert.mgmt.host-pressure` counts stay
 * the warning's). The session working hadoku_site#704 reads them and takes the
 * THP/defrag choice back to the operator. Nothing here changes a setting.
 */
import { execFile } from 'node:child_process';
import { access, constants } from 'node:fs/promises';

import { logger, recordAlertQuietly } from './host.js';
import type { PressureFinding } from './host-pressure.js';

export const COMPACTION_TRACE_BIN = '/usr/local/sbin/compaction-trace';
/** Mirrors the helper's own MIN_GAP_S; the helper's is the one that binds. */
export const COMPACTION_TRACE_GAP_MS = 60 * 60_000;
/** The capture is 90 s; this is its ceiling, SIGTERM (the helper restores on it). */
export const COMPACTION_TRACE_TIMEOUT_MS = 3 * 60_000;
/** The helper's exit for "busy" or "rate-limited": nothing was traced. */
export const COMPACTION_TRACE_DECLINED = 75;
export const COMPACTION_TRACE_LEDGER_SOURCE = 'host-pressure-trace';

export interface TraceRun {
	/** Exit code; null when killed (the timeout) or never started. */
	code: number | null;
	stdout: string;
	stderr: string;
}

export interface TraceRunner {
	installed(): Promise<boolean>;
	run(): Promise<TraceRun>;
}

export const realTraceRunner: TraceRunner = {
	installed: () =>
		access(COMPACTION_TRACE_BIN, constants.X_OK).then(
			() => true,
			() => false
		),
	run: () =>
		new Promise((resolve) => {
			execFile(
				'sudo',
				['-n', COMPACTION_TRACE_BIN, 'capture'],
				{ timeout: COMPACTION_TRACE_TIMEOUT_MS, killSignal: 'SIGTERM', maxBuffer: 1 << 20 },
				(err, stdout, stderr) => {
					const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
					const why = err && code === null ? `${err.message}\n` : '';
					resolve({ code, stdout: String(stdout), stderr: why + String(stderr) });
				}
			);
		}),
};

/** PURE. Does this step of the warning start a capture? */
export function wantsCompactionTrace(step: {
	event: 'enter' | 'clear' | null;
	findings: PressureFinding[];
}): boolean {
	return (
		step.event === 'enter' &&
		step.findings.some((f) => f.line === 'prodMemSome' || f.line === 'hostMemSome')
	);
}

export interface TraceTask {
	direct: number;
	begin: number;
	orders: string;
	pid: number;
	comm: string;
	cgroup: string;
}

export interface TraceSummary {
	file: string | null;
	events: string | null;
	vmstat: string | null;
	tasks: TraceTask[];
}

/** PURE. The helper's stdout (its kept file) → the parts a reader needs. */
export function parseTraceSummary(out: string): TraceSummary {
	const meta = (k: string): string | null => {
		const m = new RegExp(`^# ${k} (.*)$`, 'm').exec(out);
		return m ? m[1] : null;
	};
	const tasks: TraceTask[] = [];
	for (const line of out.split('\n')) {
		if (!line || line.startsWith('#') || line.startsWith('direct\t')) continue;
		const [direct, begin, orders, pid, comm, cgroup] = line.split('\t');
		if (cgroup === undefined) continue;
		tasks.push({
			direct: Number(direct),
			begin: Number(begin),
			orders,
			pid: Number(pid),
			comm,
			cgroup,
		});
	}
	return { file: meta('file'), events: meta('events'), vmstat: meta('vmstat'), tasks };
}

/**
 * PURE. The ledger row: the ledger keeps a row's first 200 characters, so the
 * file comes first and the tasks are short; the log line carries the cgroups.
 */
export function traceLedgerLine(s: TraceSummary): string {
	const top = s.tasks
		.slice(0, 3)
		.map((t) => `${t.comm}-${t.pid} d${t.direct} o${t.orders}`)
		.join(', ');
	return `compaction trace ${s.file ?? '(no file)'} ${s.events ?? ''} | ${top || 'no compactions in the window'}`;
}

export type TraceOutcome =
	'busy' | 'rate-limited' | 'not-installed' | 'no-grant' | 'captured' | 'declined' | 'failed';

interface TraceState {
	inFlight: boolean;
	lastStartMs: number;
	noGrant: boolean;
	said: Set<'not-installed' | 'no-grant'>;
}

const fresh = (): TraceState => ({
	inFlight: false,
	lastStartMs: -Infinity,
	noGrant: false,
	said: new Set(),
});
let st = fresh();

const NOT_INSTALLED =
	`[compaction-trace] not installed (${COMPACTION_TRACE_BIN}), so memory-pressure warnings run no ` +
	'compaction trace. Install once, as root from a checkout of this package: ' +
	'sudo bash scripts/compaction-trace.sh install';
const NO_GRANT =
	`[compaction-trace] ${COMPACTION_TRACE_BIN} is installed but sudo -n refuses it (no grant for this ` +
	'user); not calling sudo again in this process. Re-run the install.';

/** `sudo -n` without a matching grant: exit 1 and sudo's own refusal. */
export function isNoGrant(r: TraceRun): boolean {
	return (
		r.code === 1 &&
		/^sudo: .*(password is required|not allowed to execute|may not run)/m.test(r.stderr)
	);
}

const firstLine = (s: string): string => s.trim().split('\n')[0]?.slice(0, 300) ?? '';

/**
 * Run one capture if every bound allows it. Never rejects; the caller does
 * not await it.
 */
export async function traceCompaction(
	nowMs: number = Date.now(),
	runner: TraceRunner = realTraceRunner
): Promise<TraceOutcome> {
	if (st.inFlight) return 'busy';
	if (st.noGrant) return 'no-grant';
	if (nowMs - st.lastStartMs < COMPACTION_TRACE_GAP_MS) return 'rate-limited';
	st.inFlight = true;
	try {
		if (!(await runner.installed())) {
			if (!st.said.has('not-installed')) {
				st.said.add('not-installed');
				logger.info(NOT_INSTALLED);
			}
			return 'not-installed';
		}
		st.lastStartMs = nowMs;
		const r = await runner.run();
		if (r.code === 0) {
			const s = parseTraceSummary(r.stdout);
			logger.info(
				`[compaction-trace] ${s.file ?? '(no file)'}: ${s.events ?? ''}; ${s.vmstat ?? ''}; top ` +
					(s.tasks
						.slice(0, 3)
						.map((t) => `${t.comm}-${t.pid} (${t.cgroup}) direct ${t.direct} orders ${t.orders}`)
						.join('; ') || 'none')
			);
			recordAlertQuietly(traceLedgerLine(s), COMPACTION_TRACE_LEDGER_SOURCE);
			return 'captured';
		}
		if (r.code === COMPACTION_TRACE_DECLINED) {
			logger.info(`[compaction-trace] helper declined: ${firstLine(r.stderr)}`);
			return 'declined';
		}
		if (isNoGrant(r)) {
			st.noGrant = true;
			if (!st.said.has('no-grant')) {
				st.said.add('no-grant');
				logger.warn(NO_GRANT);
			}
			return 'no-grant';
		}
		logger.warn(
			`[compaction-trace] capture failed (exit ${r.code ?? 'killed'}): ${firstLine(r.stderr)}`
		);
		return 'failed';
	} catch (err) {
		logger.warn(
			`[compaction-trace] capture failed: ${err instanceof Error ? err.message : String(err)}`
		);
		return 'failed';
	} finally {
		st.inFlight = false;
	}
}

/** Test seam. */
export function __resetCompactionTraceForTesting(): void {
	st = fresh();
}
