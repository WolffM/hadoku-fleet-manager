/**
 * The strict label floor (`label-floor-strict.ts`) run beside the live one, in
 * SHADOW: measured and recorded every runner-health tick, never paged on.
 *
 * Promoted only once a week of ticks has been read (from 2026-12-08), with the
 * count of disagreements that were real gaps and those that were not
 * (AGENTS.md: a new gate starts quiet). Until then `data.label_floor_strict`
 * carries every label's strict state, an info line names each label the two
 * disagree on every tick, and the alert ledger gets one quiet row when a
 * disagreement starts and one when it ends.
 */
import { logger } from './host.js';
import { quietRecorder } from './runner-health-label-floor-nodes.js';
import type { LabelFloorVerdict, MintView } from './label-floor.js';
import {
	judgeLabelFloorStrict,
	type DemandShapes,
	type StandingRunner,
} from './label-floor-strict.js';
import type { GhRunner } from './lib/github-client.js';
import { loadFleetManifestMachines } from './lib/manifest.js';
import { nodeIsSick } from './lib/sick-node.js';
import { readDrain } from './runners/drain.js';
import { nodeOf } from './runners/census.js';
import type { TickReport } from './runner-health-snapshot.js';

const served = (v: LabelFloorVerdict): boolean => v.state === 'standing' || v.state === 'minting';

/** Labels the two floors currently disagree on, so the ledger hears each change once. */
const disagreeing = new Map<string, string>();

/**
 * Why a node is out of service, or null. Read once per tick. An unreadable
 * drain file reads every node as drained, the same choice the mint view makes:
 * a node nobody can show is in service is not counted as serving.
 */
export function outOfServiceReader(): (node: string) => string | null {
	let drained: Set<string> | null = null;
	let drainProblem: string | null = null;
	try {
		drained = new Set(Object.keys(readDrain()));
	} catch (err) {
		drainProblem = `drain file unreadable (${err instanceof Error ? err.message : String(err)})`;
	}
	const machines = loadFleetManifestMachines() ?? {};
	return (node) => {
		if (drainProblem) return drainProblem;
		if (drained?.has(node)) return 'drained';
		if (nodeIsSick(node)) return 'sick';
		if ((machines[node] as { placement?: string } | undefined)?.placement === 'excluded')
			return 'placement excluded';
		return null;
	};
}

export function runStrictFloorShadow(input: {
	labels: readonly string[];
	verdicts: Readonly<Record<string, LabelFloorVerdict>>;
	online: readonly GhRunner[];
	fleetNodes: readonly string[];
	listingRepo: string;
	shapes: DemandShapes;
	mint: MintView | null;
	data: TickReport;
	outOfService?: (node: string) => string | null;
}): Record<string, LabelFloorVerdict> {
	const outOfService = input.outOfService ?? outOfServiceReader();
	const online: StandingRunner[] = input.online.map((r) => ({
		name: r.name,
		node: nodeOf(r.name, [...input.fleetNodes]),
		labels: (r.labels ?? []).map((l) => l.name),
	}));
	const strict: Record<string, LabelFloorVerdict> = {};
	for (const label of input.labels) {
		strict[label] = judgeLabelFloorStrict({
			label,
			listingRepo: input.listingRepo,
			online,
			outOfService,
			shapes: input.shapes,
			mint: input.mint,
		});
	}
	input.data.label_floor_strict = Object.fromEntries(
		Object.entries(strict).map(([l, v]) => [l, v.state])
	);

	for (const label of input.labels) {
		const live = input.verdicts[label];
		const s = strict[label];
		const differ =
			live &&
			s &&
			live.state !== 'unmeasured' &&
			s.state !== 'unmeasured' &&
			served(live) !== served(s);
		if (differ) {
			const line =
				`SHADOW strict floor: ${label} — the floor says ${live.state}, strict says ${s.state}` +
				(s.state === 'unserved' ? `: ${s.why}` : '');
			logger.info(`[label-floor] ${line}`);
			if (!disagreeing.has(label)) {
				disagreeing.set(label, s.state);
				quietRecorder(`🔬 ${line}`, 'label-floor-strict');
			}
		} else if (disagreeing.has(label)) {
			disagreeing.delete(label);
			quietRecorder(
				`🔬 SHADOW strict floor: ${label} — the two floors agree again (${s?.state ?? 'absent'})`,
				'label-floor-strict'
			);
		}
	}
	return strict;
}

export function __resetStrictFloorShadowForTesting(): void {
	disagreeing.clear();
}
