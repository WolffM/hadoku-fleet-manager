/**
 * A converger the controller runs on its own timer: ONE implementation of the
 * schedule, the paging policy and the on-disk state, for every subcommand that
 * repairs drift unattended. src/provisioning-converge.ts was the first (standing
 * runners, fleet-manager#1); the hosting converger (fleet-manager#16) is the
 * second. Each supplies its subcommand, its timings and its words; nothing else.
 *
 * THE WORK IS THE SUBCOMMAND'S. This module runs it, reads its `--json`
 * (`ConvergeDoc`), logs what changed and pages by one policy:
 *   - a (node, facet) the repair ran on and the re-check still disagrees with
 *     (`unconverged`) pages once, then again every `repageMs` while it stays;
 *   - a (node, facet) `deferred` for longer than `deferPageMs` pages;
 *   - the converger itself failing to report for `deferPageMs` pages;
 *   - whatever paged gets a recovery once it is read clean.
 * An UNREADABLE node is logged, not paged: "could not look" is never
 * "converged". It also feeds the job sink below, as `unavailable`, EXCEPT a
 * node runner-health's offline alert already pages or has on its page clock
 * (`lib/known-down.ts`): that node is named in the log and does not page a
 * second time from here (fleet-manager#256).
 *
 * STATE IS ON DISK. mgmt-api restarts many times a day, so the last run, the
 * deferral clocks and the open pages live in `<stateFile>` under stateDir. The
 * first pass after a boot is due one interval after the LAST pass on disk, and
 * never sooner than `firstPassMinMs` (boot is when the fast loop probes every
 * node).
 *
 * THIS MODULE IS NOW A THIN CONFIGURATION OVER `src/lib/job-runner.ts` (wave
 * 5e lane B): the clock, the paging ledger and the job-sink call are the
 * runner's; `createConverger` supplies only the (node, facet) entity loop —
 * `ConvergeDoc`'s `deferred`/`unconverged`/`unreadable`/`changed` arrays — and
 * the words. Its own exported shape (`Converger<R>`, `ConvergeTickSummary`,
 * `ConvergeDoc`/`ConvergeRow`/`ConvergeRunner`) is UNCHANGED: every existing
 * importer (`provisioning-converge.ts`, `hosting-converge.ts`, their tests)
 * needed no edit beyond a hermetic job-sink stub in their test host.
 */
import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { logger, manifestDir, postDiscord, recordAlertQuietly, stateDir } from './host.js';
import { writeJsonAtomic } from './lib/atomic-json.js';
import {
	classifyMissingDoc,
	computeFirstDelayMs,
	createOverlapGuard,
	createPager,
	finishTick,
	hours,
	scheduleRepeating,
	type Verdict,
} from './lib/job-runner.js';
import { assertRegisteredClock } from './lib/job-registry.js';
import { knownDownNodes, knownDownNote, type KnownDown } from './lib/known-down.js';
import { fleetOutageHold } from './fleet-outage-store.js';

/**
 * `ConvergeDoc`/`ConvergeRow` moved back here from `fleet-report-types.ts`
 * (wave clean-1 lane C, cut (iii)): this automation-layer module is their
 * real owner — `createConverger` below is what produces a `ConvergeDoc`'s
 * `deferred`/`unconverged`/`unreadable`/`changed` arrays, nothing in the
 * `GET /fleet` wire contract ever carries one — and `fleet-report-types.ts`
 * importing them from here (rather than this file importing them from
 * there) is the downward direction. `fleet-report-types-registry.ts`
 * re-exports them under their original path, beside `GateDoc`/`RecordDoc`,
 * so no existing importer of either path changes.
 */
export interface ConvergeRow {
	node: string;
	facet: string;
	before?: string;
	changed?: string;
	why?: string;
}

export interface ConvergeDoc<R extends ConvergeRow = ConvergeRow> {
	ok: boolean;
	planned: R[];
	converged: R[];
	deferred: R[];
	unconverged: R[];
	unreadable: { node: string; facet: string; why: string }[];
	changed: { node: string; facet: string; changed: string }[];
}

export type ConvergeRunner<R extends ConvergeRow = ConvergeRow> = () => Promise<{
	doc: ConvergeDoc<R> | null;
	why: string;
}>;

export interface ConvergeTickSummary {
	ran: boolean;
	changed: number;
	pages: number;
	recoveries: number;
}

/** What one converger is: its name, its file, its clock and its words. */
export interface ConvergerConfig<R extends ConvergeRow = ConvergeRow> {
	/** The log tag and alert source, e.g. `provisioning`. */
	name: string;
	/**
	 * Its `JOB_REGISTRY` row, e.g. `fleet:converge-provisioning`: the name the
	 * job sink, the liveness heartbeat and the run history know it by. Not
	 * `name`: monitoring-api refuses a job name that is not `worker:job`, and
	 * every record from these loops was refused for that from 0.34.236 until
	 * the registry name was used (fleet-manager#35).
	 */
	job: string;
	/** Its state file under stateDir. */
	stateFile: string;
	intervalMs: number;
	deferPageMs: number;
	repageMs: number;
	firstPassMinMs: number;
	/** Every page and recovery's text. `hours` is a rounded duration like `6h`. */
	words: {
		silent(hours: string, why: string): string;
		reporting: string;
		deferred(r: R, hours: string): string;
		unconverged(r: R): string;
		recovered(node: string, facet: string): string;
	};
}

export interface Converger<R extends ConvergeRow = ConvergeRow> {
	tick(run: ConvergeRunner<R>, now?: number): Promise<ConvergeTickSummary>;
	start(run: ConvergeRunner<R>): void;
	/** Test seam: clear the timers and the `started` guard. */
	stopForTesting(): void;
}

interface ConvergeState {
	lastRunAt: string | null;
	/** When each (node, facet) was first seen deferred, this streak. */
	deferredSince: Record<string, string>;
	/** When each key last paged. A key here has an open page and will get a recovery. */
	paged: Record<string, string>;
	/** When the converger first failed to report, this streak. */
	failingSince: string | null;
}

/** The key for "the converger itself did not report", beside the (node, facet) keys. */
const SELF_KEY = 'converger';
const key = (r: { node: string; facet: string }): string => `${r.node}|${r.facet}`;

/** How many rows a pass's reason spells out before it counts the rest. */
const WHY_ROWS = 4;
const TIMEOUT = /timed? ?out|timeout/i;

/**
 * Why a pass that DID report still is not `ok`, in one line: every node and
 * facet it could not read, could not converge or deferred, with the reason the
 * subcommand gave. A wait that ran out is named as a timeout on that node.
 *
 * Without it a pass whose report carried an unreadable node was recorded and
 * paged as a failure with an EMPTY error (fleet-manager#57: 2026-11-05 17:28Z,
 * 120102 ms, claw-1's apt-security read killed at 120 s). The report had the
 * answer, but only the log line saw it.
 */
export function reportWhy(doc: ConvergeDoc): string {
	const rows = [
		...doc.unreadable.map((r) =>
			TIMEOUT.test(r.why)
				? `timed out waiting on ${r.node} (${r.facet}): ${r.why}`
				: `could not read ${r.node} (${r.facet}): ${r.why}`
		),
		...doc.unconverged.map(
			(r) => `${r.node} ${r.facet} did not converge: ${r.why ?? r.before ?? ''}`
		),
		...doc.deferred.map((r) => `${r.node} ${r.facet} deferred: ${r.why ?? r.before ?? ''}`),
	];
	const more = rows.length - WHY_ROWS;
	return rows.slice(0, WHY_ROWS).join('; ') + (more > 0 ? `; and ${more} more` : '');
}

/** A subcommand of this package, beside this module's `dist/` in the installed package. */
export function packageScriptPath(script: string): string {
	return resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', script);
}

/**
 * Run one of this package's subcommand scripts with the HOST's manifest and
 * state directories, and read its `--json`. Its stdout goes to a file, because
 * a pipe loses everything past 8 KB from a child that prints and exits (#33).
 *
 * THE F6 "ONE SHAPE" TWIN. `scripts/lib/spawn-json.mjs`'s `spawnJsonToFile`
 * (plan §4.1) is the same contract — file-backed capture, parseable stdout
 * winning over the exit code, a parse failure that never collapses to a bare
 * `null` with the reason dropped — built for `run-fleet-script.mjs` and
 * `bootcamp.mjs`'s prove-job canary, which had no such guarantee before. This
 * function is NOT re-implemented on top of it: `tsconfig.json` sets no
 * `allowJs`, so `src/` cannot statically import a `.mjs` sibling, and a
 * dynamic `import()` of it would have to run either eagerly at module load —
 * the exact shape `src/cli.ts`'s `domainFor` comment records as JUST fixed on
 * 2026-10-30, because one bad import there broke every subcommand, including
 * crons that never call this path — or lazily inside every tick, trading a
 * correct implementation for import() overhead and a second failure mode, for
 * no behavioural gain. This copy was already the most complete of the four F6
 * found (file-backed before any of the others, already carrying the reason,
 * with its own `NODE_TEST_CONTEXT` guard) and is kept as a verified-matching
 * TS twin rather than risked for the sake of one fewer file.
 */
export function spawnScriptJson<T>(
	script: string,
	args: string[],
	timeoutMs: number
): Promise<{ doc: T | null; why: string }> {
	// The real scripts act on the live fleet. A test that reaches one through
	// start() must get a refusal, not a repair, because a fixture HOME is not
	// isolation (10-06, 10-10). Tests inject a runner.
	if (process.env.NODE_TEST_CONTEXT) {
		return Promise.resolve({ doc: null, why: 'refused under node --test (inject a runner)' });
	}
	const dir = mkdtempSync(join(tmpdir(), 'fleet-controller-'));
	const out = join(dir, 'stdout.json');
	const fd = openSync(out, 'w');
	return new Promise((res) => {
		let stderr = '';
		let settled = false;
		const done = (why: string) => {
			if (settled) return;
			settled = true;
			closeSync(fd);
			const text = readFileSync(out, 'utf8');
			rmSync(dir, { recursive: true, force: true });
			let doc: T | null = null;
			let parseErr = '';
			try {
				doc = text.trim() ? (JSON.parse(text) as T) : null;
			} catch (err) {
				parseErr = err instanceof Error ? err.message : String(err);
			}
			const tail = stderr.trim().split('\n').slice(-2).join(' | ');
			res({
				doc,
				why: doc
					? ''
					: `${why}${parseErr ? `, unparseable (${parseErr})` : ', no report'}${tail ? ` — ${tail}` : ''}`,
			});
		};
		const child = spawn(process.execPath, [script, ...args], {
			env: {
				...process.env,
				FLEET_MANIFEST_DIR: manifestDir(),
				HADOKU_STATE_DIR: stateDir(),
				FLEET_NO_BANNER: '1',
			},
			stdio: ['ignore', fd, 'pipe'],
			timeout: timeoutMs,
		});
		child.stderr?.on('data', (d: Buffer) => {
			stderr = (stderr + d.toString()).slice(-2000);
		});
		child.on('error', (err) => done(`could not start: ${err.message}`));
		child.on('close', (code, signal) =>
			done(`exit ${code ?? 'none'}${signal ? ` (${signal})` : ''}`)
		);
	});
}

export function createConverger<R extends ConvergeRow = ConvergeRow>(
	cfg: ConvergerConfig<R>
): Converger<R> {
	assertRegisteredClock(cfg.job, cfg.intervalMs);
	const tag = `[${cfg.name}]`;
	const statePath = (): string => join(stateDir(), cfg.stateFile);
	// Pages held while the fleet is dark (fleet-manager#327), by key: when each
	// was last recorded to the ledger. In memory: a restart records it once more.
	const heldSeen: Record<string, string> = {};

	function readState(): ConvergeState {
		const empty: ConvergeState = {
			lastRunAt: null,
			deferredSince: {},
			paged: {},
			failingSince: null,
		};
		if (!existsSync(statePath())) return empty;
		try {
			return {
				...empty,
				...(JSON.parse(readFileSync(statePath(), 'utf8')) as Partial<ConvergeState>),
			};
		} catch (err) {
			// A torn or hand-edited file must not stop the converger. It costs at
			// most one repeated page, and the reason is logged rather than swallowed.
			logger.warn(
				`${tag} ${statePath()} unreadable, starting from empty state: ` +
					(err instanceof Error ? err.message : String(err))
			);
			return empty;
		}
	}

	async function writeState(s: ConvergeState): Promise<void> {
		// Write-then-rename, fsync'd (F3, `lib/atomic-json.ts`). `readState` above
		// keeps its own corrupt-file-as-empty handling unchanged (recorded as a
		// divergence for 5c, not widened here).
		await writeJsonAtomic(statePath(), s, { space: 2 });
	}

	/**
	 * The job-sink verdict (job-runner.ts's classify step): `findings` for
	 * anything a human or a repair still needs to act on, `unavailable` for
	 * "read everything else fine, but could not look at this one", `ok`
	 * otherwise. A node in `down` (known down: runner-health pages it) is not
	 * this job's could-not-look. Orthogonal to the paging decision below, which
	 * keeps its own timers unchanged.
	 */
	/**
	 * The job sink's verdict. A node nobody else has paged as down and this pass
	 * could not read is `unavailable` even when another node has findings: a
	 * finding reports `succeeded` to the sink (its own page is the pager's), so
	 * ranking it first read a dark node as a recovered job, and the streak began
	 * again the pass that node's neighbour converged (fleet-manager#257).
	 */
	function classify(doc: ConvergeDoc<R>, down: ReadonlyMap<string, KnownDown>): Verdict {
		if (doc.unreadable.some((u) => !down.has(u.node))) return 'unavailable';
		if (doc.unconverged.length > 0 || doc.deferred.length > 0) return 'findings';
		return 'ok';
	}

	/** One pass. Never throws: a broken pass is logged and retried next interval. */
	async function tick(
		run: ConvergeRunner<R>,
		now: number = Date.now()
	): Promise<ConvergeTickSummary> {
		const startedAt = Date.now();
		const state = readState();
		state.lastRunAt = new Date(now).toISOString();
		const summary: ConvergeTickSummary = { ran: false, changed: 0, pages: 0, recoveries: 0 };
		const pager = createPager({
			paged: state.paged,
			now,
			repageMs: cfg.repageMs,
			post: postDiscord,
			// A recovery says the converger fixed it, or it fixed itself: the ledger
			// and the digest, not the channel (#61). The failure half still pages.
			recoverPost: recordAlertQuietly,
			source: cfg.name,
			persist: () => writeState(state),
			// A converger's page during a fleet outage is "could not reach <node>"
			// in its own words (hosting:cardtable "claw-1: did not answer", 12-21
			// 01:37Z). The outage is posted once by fleet-outage.ts; these wait.
			hold: {
				reason: () => fleetOutageHold(Date.now(), { since: startedAt }),
				record: recordAlertQuietly,
				seen: heldSeen,
			},
		});

		const { doc, why } = await run();
		if (!doc) {
			state.failingSince ??= state.lastRunAt;
			const failingFor = now - Date.parse(state.failingSince);
			logger.warn(`${tag} the converger produced no report: ${why}`);
			if (failingFor >= cfg.deferPageMs)
				await pager.page(SELF_KEY, cfg.words.silent(hours(failingFor), why));
			summary.pages = pager.counts.pages;
			summary.recoveries = pager.counts.recoveries;
			await writeState(state);
			await finishTick({
				intervalMs: cfg.intervalMs,
				jobName: cfg.job,
				now,
				verdict: classifyMissingDoc(why),
				durationMs: Date.now() - startedAt,
				why,
			});
			return summary;
		}
		summary.ran = true;
		state.failingSince = null;
		await pager.recover(SELF_KEY, cfg.words.reporting);

		for (const c of doc.changed) {
			summary.changed++;
			logger.info(`${tag} ${c.node} ${c.facet}: ${c.changed}`);
		}

		const open = new Set<string>();
		for (const r of doc.deferred) {
			const k = key(r);
			open.add(k);
			state.deferredSince[k] ??= state.lastRunAt;
			const deferredFor = now - Date.parse(state.deferredSince[k]);
			logger.info(`${tag} ${r.node} ${r.facet} deferred ${hours(deferredFor)}: ${r.why ?? ''}`);
			if (deferredFor >= cfg.deferPageMs)
				await pager.page(k, cfg.words.deferred(r, hours(deferredFor)));
		}
		for (const r of doc.unconverged) {
			const k = key(r);
			open.add(k);
			delete state.deferredSince[k];
			logger.warn(`${tag} ${r.node} ${r.facet} did NOT converge: ${r.why ?? ''}`);
			await pager.page(k, cfg.words.unconverged(r));
		}
		const down = knownDownNodes({ dir: stateDir(), now });
		for (const u of doc.unreadable) {
			const known = down.get(u.node);
			if (known) logger.info(`${tag} ${u.node} ${u.facet}: ${knownDownNote(known)}`);
			else logger.warn(`${tag} ${u.node} ${u.facet} could not be read: ${u.why}`);
		}

		// Anything that had a clock or a page and is neither open nor unreadable
		// this pass was read and found clean.
		const unread = new Set(doc.unreadable.map((u) => u.node));
		const closed = [
			...new Set([...Object.keys(state.deferredSince), ...Object.keys(state.paged)]),
		].filter(
			(k) => k !== SELF_KEY && !open.has(k) && !unread.has(k.split('|')[0]) && !unread.has('*')
		);
		for (const k of closed) {
			delete state.deferredSince[k];
			const [node, facet] = k.split('|');
			await pager.recover(k, cfg.words.recovered(node, facet));
		}

		summary.pages = pager.counts.pages;
		summary.recoveries = pager.counts.recoveries;
		await writeState(state);
		await finishTick({
			intervalMs: cfg.intervalMs,
			jobName: cfg.job,
			now,
			verdict: classify(doc, down),
			durationMs: Date.now() - startedAt,
			why: reportWhy(doc) || undefined,
		});
		return summary;
	}

	let started = false;
	let guard = createOverlapGuard();
	let scheduled: ReturnType<typeof scheduleRepeating> | null = null;

	function start(run: ConvergeRunner<R>): void {
		if (started) return;
		started = true;
		const pass = () =>
			guard.run(() =>
				tick(run)
					.then((s) => {
						if (s.changed || s.pages || s.recoveries) {
							logger.info(
								`${tag} pass: ${s.changed} change(s), ${s.pages} page(s), ${s.recoveries} recovery(ies)`
							);
						}
					})
					.catch((err: unknown) => {
						logger.warn(`${tag} pass threw: ${err instanceof Error ? err.message : String(err)}`);
					})
			);
		const firstIn = computeFirstDelayMs(cfg, readState().lastRunAt);
		logger.info(
			`${tag} converger every ${cfg.intervalMs / 60_000} min, next in ${Math.round(firstIn / 60_000)} min`
		);
		scheduled = scheduleRepeating(firstIn, cfg.intervalMs, pass, cfg.job);
	}

	function stopForTesting(): void {
		scheduled?.stop();
		scheduled = null;
		started = false;
		// A fresh guard, not a reset flag: the previous one's `inFlight` closure
		// cannot be reached from outside, so a new object is the only way to
		// clear it (mirrors the original module-level `inFlight = false`).
		guard = createOverlapGuard();
	}

	return { tick, start, stopForTesting };
}
