/**
 * The one way a fresh `$benchmark` measurement is kept: judged against the
 * stored record (`decideRecord` refuses one that measured less), then written.
 * `fleet benchmark --write`, its nightly cadence and the catalogue's
 * `benchmark` test all come through here.
 */
import { measuredFacets, writeFacet } from '../../dist/lib/measured.js';
import { decideRecord } from './benchmark-inventory.mjs';

/**
 * @param {Record<string, object>} results node → raw measurement
 * @param {{ machines: Record<string, object>, force?: boolean }} o a node not in `machines` is not kept
 * @returns {Promise<{ written: string[], degraded: {node: string, lost: string[], rooted: string|null}[],
 *   unsaved: string[], path?: string, logPath?: string }>}
 */
export async function keepBenchmarks(results, { machines, force = false }) {
	const stored = measuredFacets('benchmark', machines);
	const records = {};
	const extra = {};
	const degraded = [];
	for (const [node, raw] of Object.entries(results)) {
		if (!machines[node]) continue;
		const decided = decideRecord(node, raw, { stored, force });
		if (!decided.ok) {
			degraded.push({ node, lost: decided.lost, rooted: decided.rooted });
			continue;
		}
		records[node] = decided.record;
		extra[node] = { raw };
	}
	if (!Object.keys(records).length) return { written: [], degraded, unsaved: [] };
	const w = await writeFacet('benchmark', records, { extra });
	return w.ok
		? { written: w.written, degraded, unsaved: [], path: w.path, logPath: w.logPath }
		: { written: [], degraded, unsaved: [`${w.path}: ${w.reason} — ${w.why}`] };
}
