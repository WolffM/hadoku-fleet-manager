/**
 * FINISHED RUNNERS ON DISK: every `workflow_job` `completed` delivery that
 * named a JIT runner, kept where BOTH mgmt-api processes of the HA pair can
 * read it (fleet-manager#203).
 *
 * The reap that stops a unit outliving its job (`stopFinishedUnits`,
 * ephemeral-exec-reap.ts) waits FINISHED_UNIT_GRACE_MS (10 min) after the
 * delivery, and runs on whichever process holds the leader lock. The record
 * of the delivery lived only in the memory of the process that received it.
 * On 2026-12-03 instance a held the lock and took every delivery from
 * 18:14:38Z; GitHub closed claw-8's two lane-stolen site-tests jobs at
 * 18:19:46Z and 18:21:55Z; a got SIGINT for a deploy at 18:24:55Z, five
 * minutes before the first was due, and b took the lock at 18:25:15Z with
 * nothing recorded. Both units ran on until ~20:58Z, holding claw-8's two
 * slots at memory PSI full 99%. Leadership changed hands 12 times that day,
 * so every deploy dropped up to ten minutes of these deliveries.
 *
 * STORAGE: one JSONL file per UTC day, `<stateDir>/finished-runners/finished-<day>.jsonl`,
 * one row per delivery, appended by the receiving process. O_APPEND keeps
 * two writers' rows whole. The reader keeps the EARLIEST delivery per runner
 * (a redelivery cannot make a job look more recently closed than it was) and
 * drops anything older than `ttlMs`. Two days are kept: the record is
 * consulted for at most FINISHED_TTL_MS (24 h).
 *
 * A row says only "GitHub said this runner's job is over". It cannot stop
 * anything on its own: the reap still finds the unit LIVE on its node before
 * it stops it, and a JIT name is minted once, so a stale row never matches a
 * new unit.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

import { stateDir } from '../host.js';
import { listDayFilesSince, readDayFiles } from '../day-file-list.js';

export const FINISHED_RUNNERS_DIR = 'finished-runners';
/** Today and yesterday: the record is read back for at most 24 h. */
export const FINISHED_RUNNERS_RETENTION_DAYS = 2;

const DAY_MS = 86_400_000;
const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
/** `finished-<day>.jsonl` — this file's own regex SOURCE text; see `day-file-list.ts`. */
const FINISHED_DAY_FILE = /^finished-(\d{4}-\d{2}-\d{2})\.jsonl$/;

export function finishedRunnersDir(root: string): string {
	return join(root, FINISHED_RUNNERS_DIR);
}

export interface FinishedRunnerRow {
	/** The JIT runner (and unit) name GitHub reported on the completed job. */
	name: string;
	/** Receipt of the `completed` delivery, ISO. */
	at: string;
}

let prunedDay: string | null = null;

/** Test seam: forget which day was last pruned. */
export function __resetFinishedRunnerLogForTesting(): void {
	prunedDay = null;
}

function pruneFinishedRunnerLog(dir: string, nowMs: number): void {
	if (!existsSync(dir)) return;
	const keepFrom = utcDay(nowMs - (FINISHED_RUNNERS_RETENTION_DAYS - 1) * DAY_MS);
	for (const f of readdirSync(dir)) {
		const m = FINISHED_DAY_FILE.exec(f);
		if (m && m[1] < keepFrom) unlinkSync(join(dir, f));
	}
}

/** Append one delivery's row; prunes old days on the first append of a day. */
export function appendFinishedRunner(
	row: { name: string; receivedAtMs: number },
	root: string = stateDir()
): void {
	const dir = finishedRunnersDir(root);
	const day = utcDay(row.receivedAtMs);
	if (prunedDay !== day) {
		pruneFinishedRunnerLog(dir, row.receivedAtMs);
		prunedDay = day;
	}
	mkdirSync(dir, { recursive: true });
	const rec: FinishedRunnerRow = { name: row.name, at: new Date(row.receivedAtMs).toISOString() };
	appendFileSync(join(dir, `finished-${day}.jsonl`), JSON.stringify(rec) + '\n');
}

export interface FinishedRunnerRead {
	/** Runner name -> earliest delivery within `ttlMs` of now, epoch ms. */
	finished: Map<string, number>;
	/** Lines that did not parse into a row (a torn tail): counted, skipped. */
	torn: number;
	/** Files that could not be read, with the reason. */
	unreadable: string[];
}

/** Every recorded delivery younger than `ttlMs`. A missing directory is no rows. */
export function readFinishedRunners(
	nowMs: number,
	ttlMs: number,
	root: string = stateDir()
): FinishedRunnerRead {
	const dir = finishedRunnersDir(root);
	const res: FinishedRunnerRead = { finished: new Map(), torn: 0, unreadable: [] };
	if (!existsSync(dir)) return res;
	const since = utcDay(nowMs - (FINISHED_RUNNERS_RETENTION_DAYS - 1) * DAY_MS);
	const files = listDayFilesSince(dir, FINISHED_DAY_FILE, since);
	const read = readDayFiles(dir, files, (line) => {
		let row: Partial<FinishedRunnerRow>;
		try {
			row = JSON.parse(line) as Partial<FinishedRunnerRow>;
		} catch {
			res.torn++;
			return;
		}
		const at = typeof row.at === 'string' ? Date.parse(row.at) : NaN;
		if (typeof row.name !== 'string' || !Number.isFinite(at)) {
			res.torn++;
			return;
		}
		if (nowMs - at > ttlMs) return;
		const prev = res.finished.get(row.name);
		if (prev === undefined || at < prev) res.finished.set(row.name, at);
	});
	res.unreadable = read.unreadable.map((u) => `${u.file}: ${u.why}`);
	return res;
}
