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
 * its new runs alone. Not built yet: handing a node a kind it has under
 * TRIAL_RUNS of (`trial` below only counts it), and the enforcement.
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

/**
 * PURE. Every (claw, kind) cell with a peer baseline: `trial` while the node
 * has fewer than TRIAL_RUNS runs of it, else `pass` or `fail`. A kind fewer
 * than TRIAL_PEERS other claws ran (or with fewer than TRIAL_RUNS runs among
 * them) has no baseline, and its cells are left out.
 */
export function judgeTrials(
	records: readonly JobRecord[],
	opts: { nowMs: number; nodeOf: (r: JobRecord) => string | null }
): TrialCell[] {
	const cutoffIso = new Date(opts.nowMs - WINDOW_DAYS * 86_400_000).toISOString();
	const kinds = new Map<string, { repo: string; job: string; runs: Map<string, number[]> }>();
	for (const r of records) {
		if (r.conclusion !== 'success' || r.probe || r.startedAt < cutoffIso) continue;
		if (typeof r.runSec !== 'number' || !Number.isFinite(r.runSec)) continue;
		const node = opts.nodeOf(r);
		if (!node || !CLAW_NODE.test(node)) continue;
		const split = jobSplit(r.name);
		const job = jobKind(r.name) + (split ? ` ${split}` : '');
		const key = `${r.repo}\u0000${job}`;
		let k = kinds.get(key);
		if (!k) kinds.set(key, (k = { repo: r.repo, job, runs: new Map() }));
		const runs = k.runs.get(node);
		if (runs) runs.push(r.runSec);
		else k.runs.set(node, [r.runSec]);
	}
	const out: TrialCell[] = [];
	for (const k of kinds.values()) {
		for (const [node, runs] of k.runs) {
			const peerNodes = [...k.runs].filter(([n]) => n !== node);
			const peerRuns = peerNodes.flatMap(([, rs]) => rs);
			if (peerNodes.length < TRIAL_PEERS || peerRuns.length < TRIAL_RUNS) continue;
			const cell: TrialCell = {
				node,
				repo: k.repo,
				job: k.job,
				verdict: 'trial',
				runs: runs.length,
			};
			if (runs.length >= TRIAL_RUNS) {
				cell.p50 = mark(runs, peerRuns, 50);
				cell.p80 = mark(runs, peerRuns, 80);
				cell.verdict = cell.p50.ok && cell.p80.ok ? 'pass' : 'fail';
			}
			out.push(cell);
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
