/**
 * `fleet bootcamp`'s label trial (claw resource plan, step 3): the active half
 * of `src/runners/label-trial.ts`. Operator, 2026-12-09: "ideally 'active
 * trial' is the same thing as the bootcamping process in fleet-manager".
 *
 * WHAT IT DOES
 *   - JUDGES, every run: each claw's trial on every workload-gated label's
 *     canary (`judgeProofTrial`: P50 and P80 of its canary runs against the
 *     other claws'), and per label how its CI kinds stand (`labelCounts`).
 *   - HANDS OUT, under `--prove`: a claw with fewer than TRIAL_RUNS canary runs
 *     in the window gets one more canary per round, the same drain-and-run as
 *     a proof (`runCanary`), with `--no-record`: a trial run never writes
 *     `$proof`, so one slow run among five cannot withdraw a label the monthly
 *     proof granted. Only where that proof passed: a failing node is not
 *     drained every night (the rule `--due` already keeps for a FAIL).
 *   - RECORDS, under `--prove`: a judged verdict in `label-trials.json`, so a
 *     judged label is re-trialled on the `--due` cadence, not every time its
 *     runs age out of the window.
 *
 * SHADOW. Nothing reads `label-trials.json` to route; a trial outcome is never
 * a finding (mgmt-api's `PROVE_FINDINGS` does not name `trial`). Enforcement
 * waits for the counts to be read.
 */
import { join } from 'node:path';
import { readFileSync } from 'node:fs';

import { stateDir } from '../../dist/lib/fleet-paths.js';
import { capability } from '../../dist/lib/capability-registry.js';
import { writeJsonAtomicSync } from '../../dist/lib/atomic-json.js';
import { nodeOf } from '../../dist/runners/census.js';
import {
	TRIAL_RUNS,
	isTrialRecordFresh,
	judgeProofTrial,
	judgeTrials,
	labelCounts,
	trialCanariesNeeded,
} from '../../dist/runners/label-trial.js';
import { readJobHistory } from './drain-progress.mjs';

export const TRIALS_FILE = 'label-trials.json';

const key = (node, cap) => `${node}\u0000${cap}`;

/**
 * The recorded verdicts. A missing file is none; an unreadable or malformed
 * one is `ok: false`, and then nothing is handed out or written: a write
 * would replace verdicts this run could not read.
 */
export function readTrialRecords(dir = stateDir()) {
	let raw;
	try {
		raw = readFileSync(join(dir, TRIALS_FILE), 'utf8');
	} catch (e) {
		if (e?.code === 'ENOENT') return { ok: true, records: {} };
		return { ok: false, reason: `${TRIALS_FILE}: ${e.message}` };
	}
	try {
		const doc = JSON.parse(raw);
		if (doc === null || typeof doc !== 'object' || Array.isArray(doc))
			throw new Error('not an object');
		return { ok: true, records: doc };
	} catch (e) {
		return { ok: false, reason: `${TRIALS_FILE} is malformed: ${e.message}` };
	}
}

/** Every workload-gated label's canary, as the trial names it. */
function canaries(ids) {
	const out = [];
	for (const id of ids) {
		const jp = capability(id)?.jobProof;
		if (jp?.repo && jp.job) out.push({ capability: id, repo: jp.repo, job: jp.job });
	}
	return out;
}

/**
 * The trial state of every claw in `nodes` (`[name, machine]` pairs, manifest
 * role `claw`) for every label in `ids`. PURE over its inputs: `history` is job-history's records.
 */
export function judgeLabelTrials({ nodes, allNames, ids, history, records, nowMs, dueDays }) {
	// Every manifest node, not only this run's: `--machine` judges one claw
	// against all the others, whose runners must still be read as theirs.
	const names = allNames ?? nodes.map(([n]) => n);
	const opts = { nowMs, nodeOf: (r) => (r.runner ? nodeOf(r.runner, names) : null) };
	const cells = judgeTrials(history, opts);
	const proof = [];
	const labels = {};
	for (const [name, m] of nodes) {
		if (m?.role !== 'claw') continue;
		for (const c of canaries(ids)) {
			const t = judgeProofTrial(history, opts, c, name);
			const recorded = records[key(name, c.capability)] ?? null;
			proof.push({
				...t,
				recorded,
				fresh: isTrialRecordFresh(recorded, nowMs, dueDays),
				need: trialCanariesNeeded(t, recorded, nowMs, dueDays),
			});
		}
		const counts = labelCounts(cells, name);
		if (counts.size)
			labels[name] = Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b)));
	}
	return { proof, labels };
}

/**
 * Records each judged (pass/fail) proof trial with no fresh record, over
 * `records` as read: the caller passes them only when the read succeeded.
 * Returns what was written.
 */
export function recordTrials(proof, records, nowIso, dir = stateDir()) {
	const judged = proof.filter((t) => (t.verdict === 'pass' || t.verdict === 'fail') && !t.fresh);
	if (!judged.length) return [];
	const next = { ...records };
	for (const t of judged) {
		next[key(t.node, t.capability)] = {
			node: t.node,
			capability: t.capability,
			verdict: t.verdict,
			runs: t.runs,
			...(t.p50 ? { p50: t.p50 } : {}),
			...(t.p80 ? { p80: t.p80 } : {}),
			at: nowIso,
		};
	}
	writeJsonAtomicSync(join(dir, TRIALS_FILE), next, { space: 2 });
	return judged.map((t) => `${t.capability}@${t.node} ${t.verdict}`);
}

/**
 * The run's trial: judged from job-history and the record. Carries
 * `ok: false` and the reason when the record could not be read.
 */
export function readLabelTrials(ctx, ids) {
	const rec = readTrialRecords();
	const out = judgeLabelTrials({
		nodes: ctx.nodes,
		allNames: Object.keys(ctx.manifest?.machines ?? {}),
		ids,
		history: readJobHistory(),
		records: rec.ok ? rec.records : {},
		nowMs: Date.now(),
		dueDays: ctx.DUE_DAYS,
	});
	return { ...out, ok: rec.ok, reason: rec.reason, records: rec.ok ? rec.records : null };
}

const ms = (m) => `${Math.round(m.node)}s vs ${Math.round(m.peers)}s`;

/** One proof trial as words. */
export function describeProofTrial(t) {
	if (t.verdict === 'trial') return `${t.capability} trial ${t.runs}/${TRIAL_RUNS} runs`;
	if (t.verdict === 'no-baseline')
		return `${t.capability} ${t.runs} runs, the other claws too few to judge`;
	return `${t.capability} ${t.verdict.toUpperCase()} (P50 ${ms(t.p50)}, P80 ${ms(t.p80)})`;
}

/** The report section. Never a finding: the trial is shadow. */
export function printLabelTrials(ctx, trials) {
	const { log } = ctx;
	if (!trials) return;
	log('\n── label trials (shadow: P50/P80 against the other claws) ──');
	if (!trials.ok) log(`   ${trials.reason}; no trial canary handed out, nothing recorded`);
	const byNode = new Map();
	for (const t of trials.proof) byNode.set(t.node, [...(byNode.get(t.node) ?? []), t]);
	for (const n of new Set([...byNode.keys(), ...Object.keys(trials.labels)])) {
		const parts = (byNode.get(n) ?? []).map((t) => {
			const r = t.recorded;
			return t.fresh && t.verdict !== 'pass' && t.verdict !== 'fail'
				? `${t.capability} ${r.verdict.toUpperCase()} (recorded ${r.at.slice(0, 10)})`
				: describeProofTrial(t);
		});
		const ci = Object.entries(trials.labels[n] ?? {}).map(
			([l, c]) => `${l} ${c.pass}/${c.fail}/${c.trial}`
		);
		log(`   ${n}: ${parts.join(' · ') || 'no canary'}`);
		if (ci.length) log(`      CI kinds pass/fail/trial: ${ci.join(', ')}`);
	}
	for (const w of trials.recordedNow ?? []) log(`   recorded: ${w}`);
}
