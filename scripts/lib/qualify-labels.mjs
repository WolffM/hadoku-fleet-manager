/**
 * `label-probes`: every label and required tool, EXECUTED on the node by
 * `fleet bootcamp --check-only`, which installs and seeds nothing. One probe
 * implementation: this reads bootcamp's own verdict. A label the probe sees
 * fail is revoked by bootcamp there, as on any run.
 */
import { WORKLOAD_PROOF_DUE_DAYS } from '../../dist/lib/workload-gate.js';

/** PURE. Bootcamp's document for one node, as a test result. */
export function judgeLabels({ doc, why }, node) {
	const r = doc?.report?.[node];
	if (!r)
		return {
			status: 'could-not-look',
			reason: `bootcamp reported nothing for ${node}: ${why ?? doc?.error ?? 'no report'}`,
			metrics: {},
		};
	const metrics = { earned: r.earned ?? [] };
	const broken = [
		...(r.blocked ?? []).map((b) => `required ${b.id}: ${b.detail}`),
		...(r.unearned ?? []).map((u) => `declared ${u.id}: ${u.detail}`),
	];
	if (broken.length) return { status: 'fail', reason: broken.join('; '), metrics };
	if (r.unprobed?.length)
		return {
			status: 'could-not-look',
			reason: `the probe never answered for ${r.unprobed.join(', ')}`,
			metrics,
		};
	return { status: 'pass', reason: `earned ${metrics.earned.join(', ') || 'nothing'}`, metrics };
}

export const test = {
	id: 'label-probes',
	group: 'labels',
	// Some probes are timed and only count on a quiet node (`measuredIdleOnly`).
	hold: 'ci',
	runsAs: 'ci',
	ttlDays: WORKLOAD_PROOF_DUE_DAYS,
	minutes: 15,
	async run(ctx) {
		const args = ['--machine', ctx.node, '--check-only', '--json'];
		return judgeLabels(await ctx.script('bootcamp.mjs', args), ctx.node);
	},
};
