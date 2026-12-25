/**
 * `benchmark`: the node measured by benchmark-node.sh and kept as `$benchmark`,
 * exactly as `fleet benchmark <node> --write` does. Its single-core score is
 * what rates a claw's speed when job history cannot (speed-benchmark.ts).
 */
import { fleetMachines, degradedFinding } from './benchmark-inventory.mjs';
import { measureOneNode } from './benchmark-measure.mjs';
import { keepBenchmarks } from './benchmark-record.mjs';

export function makeBenchmarkTest({
	measure = measureOneNode,
	keep = keepBenchmarks,
	machines = fleetMachines,
} = {}) {
	return {
		id: 'benchmark',
		group: 'speed',
		hold: 'ci',
		runsAs: 'admin',
		ttlDays: 30,
		minutes: 10,
		async run({ node }) {
			const m = measure(node, { jsonOut: true, passthru: [], timeoutMs: 4 * 60_000 });
			if (!m.ok) return { status: 'could-not-look', reason: m.reason, metrics: {} };
			const kept = await keep({ [node]: m.record }, { machines: machines() });
			const metrics = { sha512SingleMBps: Number(m.record['cpu.sha512SingleMBps']) || null };
			const lost = [...kept.unsaved, ...kept.degraded.map(degradedFinding)];
			if (lost.length || !kept.written.includes(node))
				return {
					status: 'could-not-look',
					reason: lost.join('; ') || `${node} is not a declared node, so nothing was kept`,
					metrics,
				};
			return { status: 'pass', reason: `measured and recorded in ${kept.path}`, metrics };
		},
	};
}

export const test = makeBenchmarkTest();
