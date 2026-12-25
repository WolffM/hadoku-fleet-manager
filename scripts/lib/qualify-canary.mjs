/**
 * The CANARY tests: one per capability that declares a real workload proof (a
 * `jobProof` CI job or a `nodeProof` rehearsal, capability-registry.ts). The
 * registry is the list, so a new canary is a registry entry and nothing here.
 *
 * ONE PATH (2026-12-25). `fleet bootcamp --prove`, the full first-benchmark
 * batch and `fleet qualify --only canary-jdk21` all run these same tests
 * through `runQualification`. Until then bootcamp had its own drain, wait and
 * undrain around `prove-job`, and only canaries with a budget could run at all.
 *
 * The proof script records `$proof` and the job-proof ledger itself; the
 * result here carries its verdict, never a second judgement.
 */
import { capability, CAPABILITIES } from '../../dist/lib/capability-registry.js';
import { BUILDER_LABEL } from '../../dist/lib/capability-registry-ids.js';
import {
	jobProofRepo,
	WORKLOAD_PROOF_DUE_DAYS,
	workloadProofOf,
} from '../../dist/lib/workload-gate.js';
import { qualifiesForCanary } from './toolchain-floor.mjs';

/** Does this node carry the label the canary proves? `earned` is its probe record. */
export function holdsLabel(cap, machine, earned) {
	if (cap.verify === 'probe') return earned.includes(cap.id);
	// General CI is every claw's work; the backstop's is not judged.
	if (cap.id === BUILDER_LABEL) return machine?.role !== 'backstop';
	return (machine?.labels ?? []).includes(cap.id);
}

/** Why a canary would say nothing about a node that holds the label, or null. */
export function canarySkip(id, machine, manifest) {
	// A node that declines the canary's own repo (`excludeRepos`) is never
	// routed the workload, so a proof there means nothing. An unnamed repo skips
	// nothing: prove-job refuses it with the reason.
	const named = jobProofRepo(id, manifest?.proofRepos);
	if (named.ok && named.repo in (machine?.excludeRepos ?? {}))
		return `${named.repo} is excluded on this node`;
	if (!qualifiesForCanary(id, machine))
		return `CPU floor not met for the canary (cores=${machine?.cores ?? 'unmeasured'})`;
	return null;
}

/**
 * A proof script's document as a test result. `metrics.outcome` keeps the two
 * could-not-looks apart: `error` (the script broke) and `inconclusive` (the
 * job never ran on the node, so nothing was recorded).
 */
export function canaryResult({ doc, why }, script) {
	const metrics = { runId: doc?.runId ?? null, durationSec: doc?.durationSec ?? null };
	const blind = (outcome, reason) => ({
		status: 'could-not-look',
		reason,
		metrics: { ...metrics, outcome },
	});
	if (!doc) return blind('error', `${script} did not produce JSON: ${why}`);
	if (doc.proofSkipped) return { status: 'skipped', reason: doc.proofSkipped, metrics };
	if (doc.proofInconclusive) return blind('inconclusive', doc.proofInconclusive);
	const said = doc.proofRecord?.why || (doc.findings ?? []).map((f) => f.message).join('; ');
	// `refused` ran nothing: it is not the node's failure.
	if (doc.verdict === 'refused') return blind('error', said || 'refused with no reason');
	const status = doc.proofRecord?.verdict ?? (doc.ok ? 'pass' : 'fail');
	return { status, reason: said || (doc.evidence ?? []).join('; ') || status, metrics };
}

/** The canary test of one capability. */
export function canaryTest(cap) {
	// A rehearsal holds a small shared slice beside CI for under a minute, as a
	// real tenant does, so it drains nothing. A job canary is timed: it gets a
	// quiet node.
	const script = cap.nodeProof?.script ?? 'prove-job.mjs';
	return {
		id: `canary-${cap.id}`,
		group: 'canary',
		capability: cap.id,
		hold: cap.nodeProof ? 'none' : 'ci',
		runsAs: 'ci',
		ttlDays: WORKLOAD_PROOF_DUE_DAYS,
		minutes: cap.nodeProof ? 5 : 20,
		onBackstop: true,
		appliesTo: ({ machine, manifest, earned }) =>
			holdsLabel(cap, machine, earned)
				? canarySkip(cap.id, machine, manifest)
				: `the node does not hold ${cap.id}`,
		async run(ctx) {
			const args = cap.nodeProof
				? ['--node', ctx.node, '--json']
				: ['--node', ctx.node, '--capability', cap.id, '--json', '--under-own-drain'];
			return canaryResult(await ctx.script(script, args), script);
		},
	};
}

export const canaryTests = Object.freeze(CAPABILITIES.filter(workloadProofOf).map(canaryTest));

/** The canary test that proves `id`. */
export const canaryFor = (id) => canaryTest(capability(id));
