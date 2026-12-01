/**
 * The label floor's standing arm, asked the way GitHub places a job (SHADOW
 * since 2026-12-01; the floor still pages on `judgeLabelFloor`).
 *
 * WHY. Through the 2026-11-30 power cut (six of nine claws dark for ~45 min)
 * runner-health logged `jdk21=1` and the floor said `jdk21` was served, while
 * runner-health's own queued-job check said "NO online runner carries jdk21,
 * lane-forge" for cardtable's Forge jobs. The one runner it counted was
 * hokon's standing registration, and it could not have taken any of them:
 *
 *   - it is registered to hadoku_site (the listing is SELF_REPO's), and a
 *     repo-level runner takes only its own repo's jobs. Over the 14 days to
 *     2026-12-01 every job asking for a capability label came from another
 *     repo (cardtable 1,928 on jdk21, tsunami-surfer 1,330 on cargo-bevy, ...),
 *     none from hadoku_site;
 *   - those jobs ask for `[self-hosted, hadoku-builder, jdk21, lane-forge]`,
 *     and hokon's standing runner carries no `hadoku-builder`. GitHub places a
 *     job on a runner carrying EVERY label it asks for, not one of them;
 *   - hokon was drained.
 *
 * THE RULE. A standing online runner serves label L for repo R only when R is
 * the repo the listing belongs to, the runner's node is in service (not
 * drained, sick or `placement: "excluded"`), and the runner carries every
 * label of some job shape R was seen asking for with L. L is served when the
 * minting arm serves it (mints are per repo), or when every repo seen asking
 * for L has a standing runner that serves it. A label no job asked for in the
 * window (only the static workflow scan names it) has no shape to match, so it
 * keeps the label-only count, in-service nodes only.
 *
 * Pure: runner-health does the reading.
 */
import { IMPLICIT_LABELS } from './lib/capability-labels.js';
import {
	isFloorDemandLabel,
	judgeLabelFloor,
	judgeMintingArm,
	PROOF_LABEL_RE,
	type DemandJobRecord,
	type LabelFloorVerdict,
	type MintView,
} from './label-floor.js';

/** label -> repo -> the label sets (lower-cased, implicit labels dropped) jobs asked for. */
export type DemandShapes = Map<string, Map<string, string[][]>>;

const IMPLICIT = new Set(IMPLICIT_LABELS.map((l) => l.toLowerCase()));

function shapeOf(labels: readonly string[]): string[] {
	return [...new Set(labels.map((l) => l.toLowerCase()).filter((l) => !IMPLICIT.has(l)))].sort();
}

/**
 * Who asked for each floor label, with what full label set, since `sinceIso`.
 * Proof canaries are excluded the same way `observedFloorDemand` excludes them.
 */
export function observedDemandShapes(
	records: readonly (DemandJobRecord & { repo?: string })[],
	opts: { sinceIso: string; isProof: (runner: string) => boolean }
): DemandShapes {
	const out: DemandShapes = new Map();
	const seen = new Set<string>();
	for (const r of records) {
		if (typeof r.startedAt !== 'string' || r.startedAt < opts.sinceIso) continue;
		if (typeof r.repo !== 'string' || !r.repo) continue;
		if (typeof r.runner === 'string' && opts.isProof(r.runner)) continue;
		const labels = r.labels ?? [];
		if (labels.some((l) => PROOF_LABEL_RE.test(l))) continue;
		const shape = shapeOf(labels);
		const key = `${r.repo}\0${shape.join(',')}`;
		if (seen.has(key)) continue;
		seen.add(key);
		for (const l of labels) {
			if (!isFloorDemandLabel(l)) continue;
			const byRepo = out.get(l) ?? new Map<string, string[][]>();
			const shapes = byRepo.get(r.repo) ?? [];
			shapes.push(shape);
			byRepo.set(r.repo, shapes);
			out.set(l, byRepo);
		}
	}
	return out;
}

/** A standing runner as the strict arm needs it. */
export interface StandingRunner {
	name: string;
	node: string;
	labels: readonly string[];
}

export interface StrictInput {
	label: string;
	/** The repo the runner listing belongs to: the only repo its runners serve. */
	listingRepo: string;
	/** ONLINE runners from that listing. */
	online: readonly StandingRunner[];
	/** Is this node out of service: drained, sick, or placement-excluded? Returns why, or null. */
	outOfService: (node: string) => string | null;
	shapes: DemandShapes;
	mint: MintView | null;
}

function carriesAll(r: StandingRunner, shape: readonly string[]): boolean {
	const has = new Set(r.labels.map((l) => l.toLowerCase()));
	return shape.every((l) => has.has(l));
}

/**
 * The strict verdict for one label. Same four states as `judgeLabelFloor`, so
 * the two can be compared and, once the shadow has earned it, swapped.
 */
export function judgeLabelFloorStrict(input: StrictInput): LabelFloorVerdict {
	const { label, listingRepo, online, outOfService, shapes, mint } = input;
	const inService = online.filter((r) => outOfService(r.node) === null);
	const demand = shapes.get(label);

	// No job asked for it in the window: only the label itself can be matched.
	if (!demand || demand.size === 0) {
		const carriers = inService.filter((r) => r.labels.some((l) => l === label));
		if (carriers.length) return { state: 'standing', count: carriers.length };
		if (!mint) return { state: 'unmeasured', nodes: [] };
		return judgeLabelFloor(label, 0, mint);
	}

	const lacking: string[] = [];
	let count = 0;
	for (const [repo, repoShapes] of [...demand.entries()].sort(([a], [b]) => a.localeCompare(b))) {
		const serving =
			repo === listingRepo ? inService.filter((r) => repoShapes.some((s) => carriesAll(r, s))) : [];
		if (serving.length) count += serving.length;
		else lacking.push(repo);
	}
	if (!lacking.length) return { state: 'standing', count };
	if (!mint) return { state: 'unmeasured', nodes: [] };

	const carriers = online.filter((r) => r.labels.some((l) => l === label));
	const who = lacking.join(', ');
	const standingWhy = carriers.length
		? `${who} ${lacking.length > 1 ? 'have' : 'has'} no standing runner that can take its jobs ` +
			`(carrying it: ${carriers
				.map((r) => {
					const out = outOfService(r.node);
					return `${r.name}${out ? ` — ${out}` : ''}`;
				})
				.join(', ')}; the listing is ${listingRepo}'s, and a job needs every label it asks for)`
		: `no standing runner carries it for ${who}`;
	return judgeMintingArm(label, mint, standingWhy);
}
