/**
 * label-trial — the step-3 trial (claw resource plan, operator 2026-12-04):
 * a node earns a job kind by running it at the other claws' pace, judged on
 * P50 AND P80 against theirs. "in order to earn the label to do a high job a
 * claw should enter a trial period in which they are handed this type of job
 * and then we check if they have similar P50 and P80 performance to the other
 * claws ... we already have a lot of data for the existing jobs".
 *
 * WHAT IT JUDGES. One (node, kind) cell at a time, from the job history the
 * speed model reads: the node's successful runs of the kind against every
 * other claw's. A kind is (repo, `jobKind`, `jobSplit`), the speed model's
 * key, so shards of one split fold and a different split is different work.
 * Successes only: a failed run's duration is how far it got, not its pace
 * (`speed-tier.ts` `isUsable`). Claws only, on both sides: the backstop is
 * not a claw and never sets the pace (`CLAW_NODE`, as in `speed-tier.ts`).
 *
 * THE NUMBERS, each an existing one reused (job inventory 2026-12-07, its
 * questions 4 and 5, answered from data rather than waited on):
 *   - {@link TRIAL_RUNS} = `MIN_SAMPLES` (5). At five runs P80 is the fourth,
 *     so one slow run cannot fail a node on P80; it takes two.
 *   - {@link TRIAL_PEERS} = `MIN_OTHER_NODES` (2). Against one other claw the
 *     trial measures that claw, not the fleet.
 *   - {@link TRIAL_TOLERANCE} = 1.5, the bar `fleet qualify`'s ramp and the
 *     jdk21 workload proof already use (`capability-registry-label.ts`).
 *   - {@link TRIAL_FLOOR_SEC} = 60. Under a minute, one wait inside a run
 *     decides a P80 (bomberman `game-check`: 2 s P50, 915 s P80 on claw-6),
 *     and a minute is not worth holding a job for.
 *   - The window is `WINDOW_DAYS` (14), all that job-history keeps.
 *
 * Measured on the live history 2026-12-08 with these numbers: claw-5 failed
 * 20 of the 51 kinds it could be judged on, every one substantial work
 * (`hadoku_site` update 524 s P50 against 121 s); the 31 it passed cost it
 * under a minute. Every other claw failed 1-5, mostly a single kind's P80
 * outlier (`hadoku_site` notify, 282 s against 13 s).
 *
 * SHADOW. Logged by the speed-model rebuild and acted on by nothing (AGENTS.md
 * "A new gate starts quiet"). The operator's ruling for claw-5 (2026-12-08):
 * judged like the rest, so it fails, and it re-earns once its BIOS/VRM fix
 * lands. Because the window moves, a node that gets faster passes again from
 * its new runs alone. Not built yet: the enforcement.
 *
 * THE ACTIVE TRIAL IS BOOTCAMP (operator, 2026-12-09: "ideally 'active trial'
 * is the same thing as the bootcamping process in fleet-manager"). CI history
 * cannot trial a label a node does not carry: a claw without `jdk21` is never
 * routed a jdk21 job. Bootcamp already hands a node a label's real job, the
 * workload canary (`fleet bootcamp --prove`, `jobProof`). So a workload-gated
 * label's trial is judged on its CANARY runs ({@link judgeProofTrial}), and
 * `--prove` hands a claw one more canary, unrecorded as `$proof`, while it has
 * fewer than TRIAL_RUNS of them in the window ({@link trialCanariesNeeded};
 * `scripts/lib/bootcamp-trial.mjs`). Canary runs are their own kind
 * ({@link isProofRun}): jdk21's canary runs two forge specs, so it is not
 * the CI forge-e2e it is named after. Every other label is judged on its CI
 * kinds as they come ({@link labelCounts}). The operator chose this on
 * 2026-12-09 over a canary for every kind, which would have cost about 98
 * runner-hours to fill the cells open that day.
 */
import type { JobRecord } from '../job-history-store.js';
import { percentile } from '../job-history-stats.js';
import { jobKind, jobSplit } from '../lib/job-kind.js';
import { MIN_OTHER_NODES, MIN_SAMPLES, WINDOW_DAYS } from './speed-tier.js';

export const TRIAL_RUNS = MIN_SAMPLES;
export const TRIAL_PEERS = MIN_OTHER_NODES;
export const TRIAL_TOLERANCE = 1.5;
export const TRIAL_FLOOR_SEC = 60;

const CLAW_NODE = /^claw-\d+$/;

/** Labels every job asks for, or that name one run, not a resource: never a trial's label. */
const NOT_A_RESOURCE = /^(?:self-hosted|ubuntu-.*|jit-canary|proof-.*|.*-by-hand)$/;

/**
 * A bootcamp workload canary (`fleet prove-job`): its runner is
 * `jit-<node>-proof-<repo>-...` and its runs-on carries `proof-<stamp>`.
 */
export function isProofRun(r: Pick<JobRecord, 'runner' | 'labels'>): boolean {
	return (
		/^jit-.+?-proof-/.test(r.runner ?? '') || (r.labels ?? []).some((l) => l.startsWith('proof-'))
	);
}

/**
 * A kind's readable name: `jobKind` and its split, or for a canary `jobKind`
 * and `[proof]`. A canary is one job, never shards, and its run is named as a
 * matrix entry (`forge-e2e (1)`) where its `jobProof` says `forge-e2e`.
 */
function kindName(name: string, proof: boolean): string {
	if (proof) return `${jobKind(name)} [proof]`;
	const split = jobSplit(name);
	return jobKind(name) + (split ? ` ${split}` : '');
}

/** One percentile's comparison: the node's and the other claws'. */
export interface TrialMark {
	node: number;
	peers: number;
	ok: boolean;
}

export interface TrialCell {
	node: string;
	repo: string;
	/** `jobKind` plus its split, as one readable name. */
	job: string;
	verdict: 'pass' | 'fail' | 'trial';
	runs: number;
	/** The resources the kind's runs asked for (runs-on, less `self-hosted` and one-run names). */
	labels: string[];
	/** Present when judged (not `trial`). */
	p50?: TrialMark;
	p80?: TrialMark;
}

/** The bar one percentile must clear: within the tolerance, or within the floor. */
export function trialBar(peers: number): number {
	return Math.max(peers * TRIAL_TOLERANCE, peers + TRIAL_FLOOR_SEC);
}

function mark(nodeRuns: number[], peerRuns: number[], p: number): TrialMark {
	const node = percentile(nodeRuns, p) ?? 0;
	const peers = percentile(peerRuns, p) ?? 0;
	return { node, peers, ok: node <= trialBar(peers) };
}

interface KindRuns {
	repo: string;
	job: string;
	labels: Set<string>;
	runs: Map<string, number[]>;
}

interface TrialOpts {
	nowMs: number;
	nodeOf: (r: JobRecord) => string | null;
}

/** Each kind's successful claw runs in the window, per node. */
function collectKinds(records: readonly JobRecord[], opts: TrialOpts): Map<string, KindRuns> {
	const cutoffIso = new Date(opts.nowMs - WINDOW_DAYS * 86_400_000).toISOString();
	const kinds = new Map<string, KindRuns>();
	for (const r of records) {
		if (r.conclusion !== 'success' || r.probe || r.startedAt < cutoffIso) continue;
		if (typeof r.runSec !== 'number' || !Number.isFinite(r.runSec)) continue;
		const node = opts.nodeOf(r);
		if (!node || !CLAW_NODE.test(node)) continue;
		const job = kindName(r.name, isProofRun(r));
		const key = `${r.repo}\u0000${job}`;
		let k = kinds.get(key);
		if (!k) kinds.set(key, (k = { repo: r.repo, job, labels: new Set(), runs: new Map() }));
		for (const l of r.labels ?? []) if (!NOT_A_RESOURCE.test(l)) k.labels.add(l);
		const runs = k.runs.get(node);
		if (runs) runs.push(r.runSec);
		else k.runs.set(node, [r.runSec]);
	}
	return kinds;
}

/** One node's cell of one kind; `baseline` false when the other claws are too few to judge it. */
function judgeCell(k: KindRuns, node: string): { cell: TrialCell; baseline: boolean } {
	const runs = k.runs.get(node) ?? [];
	const peerNodes = [...k.runs].filter(([n]) => n !== node);
	const peerRuns = peerNodes.flatMap(([, rs]) => rs);
	const baseline = peerNodes.length >= TRIAL_PEERS && peerRuns.length >= TRIAL_RUNS;
	const cell: TrialCell = {
		node,
		repo: k.repo,
		job: k.job,
		verdict: 'trial',
		runs: runs.length,
		labels: [...k.labels].sort(),
	};
	if (baseline && runs.length >= TRIAL_RUNS) {
		cell.p50 = mark(runs, peerRuns, 50);
		cell.p80 = mark(runs, peerRuns, 80);
		cell.verdict = cell.p50.ok && cell.p80.ok ? 'pass' : 'fail';
	}
	return { cell, baseline };
}

/**
 * PURE. Every (claw, kind) cell with a peer baseline: `trial` while the node
 * has fewer than TRIAL_RUNS runs of it, else `pass` or `fail`. A kind fewer
 * than TRIAL_PEERS other claws ran (or with fewer than TRIAL_RUNS runs among
 * them) has no baseline, and its cells are left out.
 */
export function judgeTrials(records: readonly JobRecord[], opts: TrialOpts): TrialCell[] {
	const out: TrialCell[] = [];
	for (const k of collectKinds(records, opts).values()) {
		for (const node of k.runs.keys()) {
			const { cell, baseline } = judgeCell(k, node);
			if (baseline) out.push(cell);
		}
	}
	return out;
}

/** A label's trial on its workload canary, for one claw. */
export interface ProofTrial {
	node: string;
	capability: string;
	/**
	 * `trial` under TRIAL_RUNS canary runs; `no-baseline` with them, while the
	 * other claws have too few to judge against; else `pass` or `fail`.
	 */
	verdict: 'pass' | 'fail' | 'trial' | 'no-baseline';
	runs: number;
	p50?: TrialMark;
	p80?: TrialMark;
}

/**
 * PURE. One claw's trial on a capability's canary (`jobProof`: its repo and
 * job): its successful canary runs in the window against every other claw's.
 * A claw with none is a trial at 0 runs.
 */
export function judgeProofTrial(
	records: readonly JobRecord[],
	opts: TrialOpts,
	canary: { capability: string; repo: string; job: string },
	node: string
): ProofTrial {
	const k = collectKinds(records, opts).get(`${canary.repo}\u0000${kindName(canary.job, true)}`);
	const base = { node, capability: canary.capability };
	if (!k) return { ...base, verdict: 'trial', runs: 0 };
	const { cell, baseline } = judgeCell(k, node);
	if (cell.runs < TRIAL_RUNS) return { ...base, verdict: 'trial', runs: cell.runs };
	if (!baseline) return { ...base, verdict: 'no-baseline', runs: cell.runs };
	return {
		...base,
		verdict: cell.verdict as 'pass' | 'fail',
		runs: cell.runs,
		p50: cell.p50,
		p80: cell.p80,
	};
}

/** A recorded trial verdict (`label-trials.json`), by the writer in `scripts/lib/bootcamp-trial.mjs`. */
export interface TrialRecord {
	node: string;
	capability: string;
	verdict: 'pass' | 'fail';
	runs: number;
	p50?: TrialMark;
	p80?: TrialMark;
	at: string;
}

/**
 * PURE. How many more canaries bootcamp hands this claw for this label in
 * this run. None while a recorded verdict is younger than `dueDays` (the
 * cadence `--prove` re-proves on): a judged label is not re-trialled every
 * time its runs age out of the window. Otherwise what the trial still lacks.
 */
export function trialCanariesNeeded(
	trial: ProofTrial,
	recorded: TrialRecord | null,
	nowMs: number,
	dueDays: number
): number {
	if (isTrialRecordFresh(recorded, nowMs, dueDays)) return 0;
	return trial.verdict === 'trial' ? TRIAL_RUNS - trial.runs : 0;
}

/** Is a recorded verdict younger than `dueDays`? None, or an unreadable date, is not. */
export function isTrialRecordFresh(
	recorded: TrialRecord | null,
	nowMs: number,
	dueDays: number
): boolean {
	if (!recorded) return false;
	const ageDays = (nowMs - Date.parse(recorded.at)) / 86_400_000;
	return Number.isFinite(ageDays) && ageDays >= 0 && ageDays <= dueDays;
}

/** Per label, how many of a node's kinds pass, fail and are still in trial. */
export function labelCounts(
	cells: readonly TrialCell[],
	node: string
): Map<string, { pass: number; fail: number; trial: number }> {
	const out = new Map<string, { pass: number; fail: number; trial: number }>();
	for (const c of cells) {
		if (c.node !== node) continue;
		for (const l of c.labels) {
			let n = out.get(l);
			if (!n) out.set(l, (n = { pass: 0, fail: 0, trial: 0 }));
			n[c.verdict]++;
		}
	}
	return out;
}

/** For logs: each node with a failed kind, its counts and its worst failures by extra seconds. */
export function describeTrials(cells: readonly TrialCell[], worst = 3): string {
	const byNode = new Map<string, TrialCell[]>();
	for (const c of cells) {
		const list = byNode.get(c.node);
		if (list) list.push(c);
		else byNode.set(c.node, [c]);
	}
	const extra = (c: TrialCell) =>
		Math.max((c.p50?.node ?? 0) - (c.p50?.peers ?? 0), (c.p80?.node ?? 0) - (c.p80?.peers ?? 0));
	const parts: string[] = [];
	for (const node of [...byNode.keys()].sort((a, b) => Number(a.slice(5)) - Number(b.slice(5)))) {
		const list = byNode.get(node) ?? [];
		const failed = list.filter((c) => c.verdict === 'fail').sort((a, b) => extra(b) - extra(a));
		if (!failed.length) continue;
		const judged = list.filter((c) => c.verdict !== 'trial').length;
		const shown = failed.slice(0, worst).map((c) => {
			const m = c.p50 && !c.p50.ok ? ['P50', c.p50] : ['P80', c.p80];
			const [p, v] = m as [string, TrialMark];
			return `${c.repo.replace(/^[^/]+\//, '')}/${c.job} ${p} ${Math.round(v.node)}s vs ${Math.round(v.peers)}s`;
		});
		parts.push(`${node} fails ${failed.length} of ${judged} judged kind(s) (${shown.join(', ')})`);
	}
	return parts.length ? parts.join('; ') : 'every judged claw matches the others on P50 and P80';
}
