/**
 * Saturation the dispatcher can see and GitHub cannot (fleet-manager#214).
 *
 * `isSaturated` reads the repo's own runner listing: at least one matching
 * claw registration, every one busy. That held while claws carried standing
 * registrations. On the JIT fleet a runner exists only once the dispatcher
 * mints one for a job, so a repo whose jobs the dispatcher refuses at
 * admission ("no node can take N run(s)") has NO matching registration, and
 * the run counts as unsaturated however full the fleet is. On 2026-12-04 four
 * auto-update waves filled every node; the dispatcher placed 30-50 jobs every
 * ten minutes and refused the rest `at capacity`, and the gate paged @here
 * twice (p95 333-1361 s) that "the fleet is not serving work".
 *
 * So a run past the floor and under the stuck ceiling is SATURATED, out of the
 * p95, when the dispatcher's decision log says all of:
 *
 *   - every queued job's latest row refused it (`unplaceable`, or `held`, the
 *     same refusal under the probe backoff);
 *   - every refusal is LOAD (a node busy running work: `at capacity` with its
 *     slots full, or `memory`/`heavy hold` on a node running at least one job)
 *     or ELSEWHERE (a node that cannot take this job at all: a label it does
 *     not carry, a repo exclusion, a placement floor, a drain, a slow-node
 *     hold), and at least one is LOAD — the isSaturated shape, with the
 *     dispatcher's walk in place of a registration listing;
 *   - each LOAD node is still serving: running a job in the newest figures
 *     the log holds, or minted onto, both within {@link SNAPSHOT_FRESH_MS}. The
 *     refusal itself can be half an hour old (the probe backoff does not
 *     re-record while the node set looks unchanged), so it is not taken on
 *     trust after the node went idle. "Minted onto" because a full node is
 *     refilled within a tick: claw-8 read busy 0/2 at 20:00:18 and 20:01:09 on
 *     2026-12-04 and took a job in the same second both times;
 *   - the dispatcher MINTED for some other run within {@link SERVING_WINDOW_MS}:
 *     the pool is turning over.
 *
 * Anything else stays unsaturated: a refusal for a reason not named here
 * (unhealthy, space, memory on an idle node), a job the dispatcher never
 * looked at or has a mint in flight for, a dispatcher that placed nothing, or
 * a log that could not be read. Those are where an outage hides, and they
 * still fail at the 300 s floor.
 *
 * NOT A WAY OUT OF THE GATE, same as isSaturated: this only moves a run out
 * of the percentile while it is under the stuck ceiling. Past it, the run is
 * `unplaceable` or `stranded` (a finding) unless GitHub's own reads show the
 * claws turning over (`busyPool`, wedgedClaws). The dispatcher's word never
 * clears a run past the ceiling.
 *
 * Reads the log through decision-log-storage (state), never the dispatcher.
 */
import { decisionLogDir, readDecisions } from '../../dist/runners/decision-log-storage.js';
import { SERVING_WINDOW_MS, describeRefusals } from './queue-unplaceable.mjs';

export { SERVING_WINDOW_MS };

/**
 * How old the newest node figures may be. The dispatcher ticks every 15 s and
 * writes a row for every job it places or refuses, so a fleet turning over
 * writes many a minute (2026-12-04 19:50-23:10Z: 2,528 jit rows). Five minutes
 * of silence means it stopped looking, and its last figures say nothing now.
 */
export const SNAPSHOT_FRESH_MS = 5 * 60 * 1000;

/** The kinds that say "the dispatcher looked and no node would take it". */
const REFUSED_KINDS = new Set(['unplaceable', 'held']);

/**
 * Refusals that say this node cannot take this job at all, however idle it
 * is. Each is a prefix `refusalFor`/`admitMint` writes (placement-refusal.ts,
 * ephemeral-admission.ts); the test beside this file asserts them against the
 * real functions, so a reworded refusal fails there, not here, silently.
 */
const ELSEWHERE = [
	'does not carry ',
	'repo excluded here',
	'placement:',
	'drained:',
	'reserved for work only ',
	'slow tier:',
	'slow kind:',
];

/**
 * One refusal, judged with the node's figures as the walk saw them.
 *
 * @param {string} reason
 * @param {{busy: number, max: number} | undefined} fig
 * @returns {'load' | 'elsewhere' | 'open'} `open`: nothing here says the node
 *   is full or unfit, so the job could be waiting on a fault.
 */
export function classifyRefusal(reason, fig) {
	const r = String(reason ?? '');
	if (ELSEWHERE.some((p) => r.startsWith(p))) return 'elsewhere';
	const busy = Number(fig?.busy);
	const max = Number(fig?.max);
	if (!Number.isFinite(busy)) return 'open';
	if (r.startsWith('at capacity:')) return busy > 0 && busy >= max ? 'load' : 'open';
	if (r.startsWith('memory:') || r.startsWith('heavy hold:')) return busy > 0 ? 'load' : 'open';
	return 'open';
}

/**
 * Each run's admission-full verdict, keyed by run id (string), set only for a
 * run every queued job of which the dispatcher refused on a full fleet. Pure.
 * {@link admissionFullJudgement} also says why the others were not.
 *
 * @param {Array<{at: string, kind: string, runId?: number|null, jobId?: number|null,
 *   jobName?: string|null, outcome?: string|null, refused?: {node: string, reason: string}[],
 *   capacity?: {node: string, busy: number, max: number}[]}>} records oldest first
 * @param {Map<string, Array<string|number>>} jobsByRun run id → its queued job ids
 * @returns {Map<string, {at: string, busyNodes: string[], refusals: string}>} `at` and
 *   `refusals` are the newest of the run's rows
 */
export function admissionFullVerdicts(records, jobsByRun, nowMs = Date.now()) {
	return admissionFullJudgement(records, jobsByRun, nowMs).full;
}

/** A job named for a reason: its name when the log has one, else its id. */
const jobLabel = (row, id) => (row?.jobName ? `${row.jobName} (${id})` : `job ${id}`);

/**
 * {@link admissionFullVerdicts}, plus WHY each other run was not called
 * saturated (fleet-manager#214). The gate paged on 2026-12-06 for runs a
 * replay called saturated, and nothing it retained said which condition the
 * live sweep saw fail: the run stayed in the p95 with no reason attached. The
 * reason is the first condition that failed, for the first job it failed on.
 *
 * @returns {{full: Map<string, {at: string, busyNodes: string[], refusals: string}>,
 *   why: Map<string, string>}}
 */
export function admissionFullJudgement(records, jobsByRun, nowMs = Date.now()) {
	const wantedJobs = new Set();
	for (const ids of jobsByRun.values()) for (const id of ids) wantedJobs.add(String(id));
	const latestByJob = new Map();
	/** node → its newest figures, from rows inside SNAPSHOT_FRESH_MS. */
	const current = new Map();
	/** Runs minted for within SERVING_WINDOW_MS. */
	const minted = new Set();
	/** Nodes minted onto within SNAPSHOT_FRESH_MS. */
	const mintedOnto = new Set();
	for (const r of records) {
		const t = Date.parse(r.at);
		const job = r.jobId == null ? undefined : String(r.jobId);
		if (job !== undefined && wantedJobs.has(job)) latestByJob.set(job, r);
		const fresh = nowMs - t <= SNAPSHOT_FRESH_MS;
		if (fresh) for (const f of r.capacity ?? []) current.set(f.node, f);
		if (r.kind !== 'placed' || r.outcome !== 'minted' || nowMs - t > SERVING_WINDOW_MS) continue;
		if (r.runId != null) minted.add(String(r.runId));
		if (fresh && r.winner) mintedOnto.add(r.winner);
	}
	const serving = (node) => Number(current.get(node)?.busy) > 0 || mintedOnto.has(node);
	const full = new Map();
	const why = new Map();
	const servingMin = Math.round(SERVING_WINDOW_MS / 60_000);
	const freshMin = Math.round(SNAPSHOT_FRESH_MS / 60_000);
	for (const [run, jobIds] of jobsByRun) {
		if (!jobIds.length) continue;
		if (![...minted].some((m) => m !== String(run))) {
			why.set(run, `the dispatcher minted for no other run in ${servingMin} min`);
			continue;
		}
		const busyNodes = new Set();
		let newest = null;
		let miss = null;
		for (const id of jobIds) {
			const row = latestByJob.get(String(id));
			const job = jobLabel(row, id);
			if (!row) {
				miss = `${job}: no dispatcher row`;
				break;
			}
			if (!REFUSED_KINDS.has(row.kind) || !row.refused?.length) {
				miss = `${job}: latest row \`${row.kind}\` at ${row.at}`;
				break;
			}
			const figs = new Map((row.capacity ?? []).map((f) => [f.node, f]));
			let load = 0;
			for (const { node, reason } of row.refused) {
				const verdict = classifyRefusal(reason, figs.get(node));
				if (verdict === 'open') {
					miss = `${job}: ${node} refused it for neither load nor fit (${String(reason).slice(0, 60)})`;
					break;
				}
				if (verdict === 'load') {
					if (!serving(node)) {
						miss = `${job}: ${node} refused it for load but ran nothing and took no mint in ${freshMin} min`;
						break;
					}
					load++;
					busyNodes.add(node);
				}
			}
			if (miss) break;
			if (!load) {
				miss = `${job}: no node refused it for load`;
				break;
			}
			if (!newest || Date.parse(row.at) > Date.parse(newest.at)) newest = row;
		}
		if (miss) why.set(run, miss);
		else
			full.set(String(run), {
				at: newest.at,
				busyNodes: [...busyNodes].sort(),
				refusals: describeRefusals(newest.refused),
			});
	}
	return { full, why };
}

/**
 * Read the log and set `r.admissionFull` on each run in `candidates` whose
 * queued jobs the dispatcher refused on a full fleet, and `r.notFullWhy` on
 * every other one. Reads only when there is a candidate. An unreadable log is
 * logged with its reason, which every candidate carries as its `notFullWhy`,
 * and every candidate stays in the p95.
 *
 * @param {Array<{id: string|number, createdAt: string, queuedJobs?: {id: number}[]}>} candidates
 * @param {{stateDir: string, log: (s: string) => void, nowMs?: number}} opts
 */
export function markAdmissionFull(candidates, { stateDir, log, nowMs = Date.now() }) {
	const runs = candidates.filter((r) => Array.isArray(r.queuedJobs) && r.queuedJobs.length);
	if (!runs.length) return;
	const oldest = Math.min(...runs.map((r) => Date.parse(r.createdAt)));
	const sinceMs = Math.min(Number.isFinite(oldest) ? oldest : nowMs, nowMs - SERVING_WINDOW_MS);
	let read;
	try {
		read = readDecisions(decisionLogDir(stateDir), { sinceMs });
	} catch (err) {
		const reason = err instanceof Error ? err.message : String(err);
		log(
			`  could not read the dispatcher's decision log: ${reason} — no run is called saturated from it`
		);
		for (const r of runs) r.notFullWhy = `the decision log could not be read: ${reason}`;
		return;
	}
	for (const u of read.unreadable) log(`  decision log ${u.file} unreadable: ${u.why}`);
	const { full, why } = admissionFullJudgement(
		read.records,
		new Map(runs.map((r) => [String(r.id), r.queuedJobs.map((j) => j.id)])),
		nowMs
	);
	for (const r of runs) {
		const v = full.get(String(r.id));
		if (v) r.admissionFull = v;
		else r.notFullWhy = why.get(String(r.id));
	}
}
