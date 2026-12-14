/**
 * THE MATRIX CAPS THE DISPATCHER HAS LEARNED (#294): which family of which run
 * GitHub held back behind its own `strategy.max-parallel`, and at what cap.
 *
 * One writer, `matrix-cap.ts`, which learns a cap only from a runner of ours
 * GitHub left idle beside a queued leg while the family ran at its peak. Two
 * readers: the dispatcher itself after a restart (so a restart does not cost
 * another idle runner per family), and job history, which measures a leg of a
 * capped family from its release rather than its creation. Without this, one
 * nightly Forge run (49096075604, 2026-12-13) recorded 41,601 s of queue across
 * its 12 capped legs, all of it the run waiting on itself.
 *
 * STORAGE: `<stateDir>/matrix-caps.jsonl`, one row per learned cap (and one
 * more when a cap is seen to grow). Both mgmt-api processes may append; O_APPEND
 * keeps rows whole and the reader keeps the largest cap per key. Rows older
 * than {@link MATRIX_CAP_RETENTION_MS} are ignored, and dropped when the file
 * is rewritten past {@link MATRIX_CAP_COMPACT_ROWS} rows. A missing or torn
 * file only forgets caps: the dispatcher then mints as it did before #294, and
 * job history ages a leg from its creation. Neither direction hides a wait.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { stateDir } from '../host.js';
import { writeFileAtomic } from '../lib/atomic-json.js';

export const MATRIX_CAPS_FILE = 'matrix-caps.jsonl';
/** A run whose cap matters is at most a day old; three covers a late ingest. */
export const MATRIX_CAP_RETENTION_MS = 3 * 86_400_000;
const MATRIX_CAP_COMPACT_ROWS = 2_000;

export interface MatrixCapRow {
	repo: string;
	runId: number;
	/** `matrixFamily`'s key: `base|labels`. */
	family: string;
	cap: number;
	/** When it was learned, ISO. */
	at: string;
}

const pathOf = (root: string): string => join(root, MATRIX_CAPS_FILE);
export const matrixCapKey = (repo: string, runId: number, family: string): string =>
	`${repo}#${runId}#${family}`;

/** Every live cap, by {@link matrixCapKey}; the largest per key. */
export function readMatrixCaps(
	nowMs: number,
	root: string = stateDir()
): { caps: Map<string, MatrixCapRow>; rows: number; torn: number } {
	const caps = new Map<string, MatrixCapRow>();
	const path = pathOf(root);
	if (!existsSync(path)) return { caps, rows: 0, torn: 0 };
	let rows = 0;
	let torn = 0;
	for (const line of readFileSync(path, 'utf8').split('\n')) {
		if (!line.trim()) continue;
		rows++;
		let r: MatrixCapRow;
		try {
			r = JSON.parse(line) as MatrixCapRow;
		} catch {
			torn++;
			continue;
		}
		const at = Date.parse(r?.at);
		if (
			typeof r?.repo !== 'string' ||
			typeof r.runId !== 'number' ||
			typeof r.family !== 'string' ||
			typeof r.cap !== 'number' ||
			!Number.isFinite(at)
		) {
			torn++;
			continue;
		}
		if (nowMs - at > MATRIX_CAP_RETENTION_MS) continue;
		const k = matrixCapKey(r.repo, r.runId, r.family);
		const had = caps.get(k);
		if (!had || r.cap > had.cap) caps.set(k, r);
	}
	return { caps, rows, torn };
}

/**
 * Append one learned cap; compact the file once it has grown past its bound.
 * The compaction is the async atomic writer, its body read when it writes. A
 * row appended between that read and the rename is lost, which only forgets a
 * cap: the strict direction (see the header).
 */
export function appendMatrixCap(
	row: MatrixCapRow,
	nowMs: number,
	root: string = stateDir()
): Promise<void> | null {
	const path = pathOf(root);
	mkdirSync(dirname(path), { recursive: true });
	appendFileSync(path, `${JSON.stringify(row)}\n`);
	if (readMatrixCaps(nowMs, root).rows <= MATRIX_CAP_COMPACT_ROWS) return null;
	return writeFileAtomic(path, () =>
		[...readMatrixCaps(nowMs, root).caps.values()].map((r) => `${JSON.stringify(r)}\n`).join('')
	);
}
