/**
 * The dispatcher's own verdict on a run past the stuck ceiling (#197).
 *
 * `stranded` is worded "the fleet stopped serving and these are the
 * casualties". On 2026-12-03 that wording ran 77 sweeps in a row for one
 * dataplatform vibeCheck run while the dispatcher placed 112 other jobs an
 * hour: every node refused that one job (a label two nodes carried, and a
 * repo floor neither could clear, #187). The dispatcher already knew. Its
 * decision log held `kind: unplaceable` for the run with a refusal from
 * every candidate. The gate never asked it.
 *
 * So a run past the ceiling is UNPLACEABLE, not stranded, when both hold:
 *
 *   - the dispatcher's latest row for the run says it looked and no node
 *     would take it (`unplaceable`, or `held`, the same refusal re-recorded
 *     under its probe backoff);
 *   - the dispatcher placed some OTHER run within {@link SERVING_WINDOW_MS}.
 *
 * Both are read, never assumed. A dispatcher that stopped writing, one
 * placing nothing, a run it never looked at, or a log that could not be read
 * all leave the run `stranded`: "I could not tell" keeps the outage wording.
 * Unplaceable is still a FINDING; a run that never starts is red. Only the
 * diagnosis changes: a placement rule or a label, not an outage.
 *
 * Reads the log through decision-log-storage (state), never the dispatcher.
 */
import { decisionLogDir, readDecisions } from '../../dist/runners/decision-log-storage.js';

/** How recently the dispatcher must have placed other work to count as serving. */
export const SERVING_WINDOW_MS = 15 * 60 * 1000;

/** A refusal reason past this many characters is cut, so a finding stays one line. */
const REASON_CHARS = 90;

/** The kinds that say "the dispatcher looked and no node would take it". */
const REFUSED_KINDS = new Set(['unplaceable', 'held']);

/**
 * Each run's verdict from decision rows, keyed by run id (string), set only
 * for a run the dispatcher refused while serving others. Pure.
 *
 * @param {Array<{at: string, kind: string, runId?: number, refused?: {node: string, reason: string}[]}>} records
 *   oldest first, as `readDecisions` returns them
 * @param {Iterable<string|number>} runIds
 * @returns {Map<string, {at: string, kind: string, refusals: string}>}
 */
export function dispatcherVerdicts(records, runIds, nowMs = Date.now()) {
	const wanted = new Set([...runIds].map(String));
	const latest = new Map();
	const placedRuns = new Set();
	for (const r of records) {
		const id = r.runId === undefined ? undefined : String(r.runId);
		if (id !== undefined && wanted.has(id)) latest.set(id, r);
		if (r.kind === 'placed' && nowMs - Date.parse(r.at) <= SERVING_WINDOW_MS && id !== undefined)
			placedRuns.add(id);
	}
	const out = new Map();
	for (const [id, r] of latest) {
		if (!REFUSED_KINDS.has(r.kind) || !r.refused?.length) continue;
		// Serving means placing a run OTHER than this one.
		if (![...placedRuns].some((p) => p !== id)) continue;
		out.set(id, { at: r.at, kind: r.kind, refusals: describeRefusals(r.refused) });
	}
	return out;
}

/**
 * The refusals, one clause per distinct reason, the most nodes first:
 * `8 nodes: does not carry avx2; claw-2: placement: …`.
 *
 * @param {{node: string, reason: string}[]} refused
 */
export function describeRefusals(refused) {
	const byReason = new Map();
	for (const { node, reason } of refused) {
		const key =
			reason.length > REASON_CHARS ? `${reason.slice(0, REASON_CHARS - 1).trimEnd()}…` : reason;
		if (!byReason.has(key)) byReason.set(key, []);
		byReason.get(key).push(node);
	}
	return [...byReason]
		.sort(([, a], [, b]) => b.length - a.length)
		.map(
			([reason, nodes]) =>
				`${nodes.length > 2 ? `${nodes.length} nodes` : nodes.join(', ')}: ${reason}`
		)
		.join('; ');
}

/**
 * Read the log and set `r.unplaceable` on each run in `candidates`. Reads
 * only when there is a candidate, from the oldest candidate's creation.
 * An unreadable log is logged with its reason and sets nothing, so every
 * candidate stays `stranded`.
 *
 * @param {Array<{id: string|number, createdAt: string}>} candidates
 * @param {{stateDir: string, log: (s: string) => void, nowMs?: number}} opts
 */
export function markUnplaceable(candidates, { stateDir, log, nowMs = Date.now() }) {
	if (!candidates.length) return;
	const oldest = Math.min(...candidates.map((r) => Date.parse(r.createdAt)));
	const sinceMs = Math.min(Number.isFinite(oldest) ? oldest : nowMs, nowMs - SERVING_WINDOW_MS);
	let read;
	try {
		read = readDecisions(decisionLogDir(stateDir), { sinceMs });
	} catch (err) {
		log(
			`  could not read the dispatcher's decision log: ${err instanceof Error ? err.message : String(err)} ` +
				'— past-ceiling runs stay stranded'
		);
		return;
	}
	for (const u of read.unreadable) log(`  decision log ${u.file} unreadable: ${u.why}`);
	const verdicts = dispatcherVerdicts(
		read.records,
		candidates.map((r) => r.id),
		nowMs
	);
	for (const r of candidates) {
		const v = verdicts.get(String(r.id));
		if (v) r.unplaceable = v;
	}
}

/** The human lines for the `unplaceable` band, as check-queue-health prints them. */
export function describeUnplaceable(list, log) {
	if (!list.length) return;
	log(
		`  unplaceable=${list.length} (past the stuck ceiling, and the dispatcher refused them on ` +
			'every node while placing other work — a placement rule or a label, not an outage)'
	);
	for (const u of list.slice(0, 5))
		log(`    ${u.repo}  run ${u.id}  ${Math.round(u.ageSec / 60)}m  ${u.refusals}`);
}
