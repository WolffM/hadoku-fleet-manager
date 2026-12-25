/**
 * speed-benchmark — a claw's speed read off its CPU benchmark, for when its job
 * history is too thin to rate it. PURE; `buildSpeedModel` is the only caller.
 *
 * WHY. The speed tier needs MIN_KINDS job kinds with MIN_SAMPLES runs each in
 * 14 days. A slow node is held off jobs, so it runs few, so it loses the very
 * history that held it: claw-5 was rated 2.7-3.2x until 2026-12-19, read
 * 'unknown' from 12-22 (which places like 'normal'), and ran two jobs into
 * their time limits on 12-23 and 12-25. A benchmark does not expire that way.
 *
 * THE CONVERSION IS MEASURED, NOT ASSUMED. For a rated claw, factor x score is
 * close to one constant for the whole fleet; the median of that product over
 * the rated claws, divided by this node's score, is its estimated factor.
 * Measured 2026-12-25 with `cpu.sha512SingleMBps` against the live factors of
 * seven claws: each one estimated from the other six came out 0.85-1.29x its
 * real factor, no normal claw above 1.36, and claw-5 at 3.45. The all-core
 * scores were rejected: they put claw-8 at half its real factor.
 */

/** Rated claws needed before their product is a constant and not one node's quirk. */
export const MIN_RATED_PEERS = 3;

export interface BenchmarkRating {
	/** Estimated {@link SpeedModel.factorOf}: 1.0 typical, higher slower. */
	factor: number;
	/** This node's score, MB/s. */
	score: number;
	/** How many rated claws the conversion came from. */
	peers: number;
}

const usable = (x: number | null | undefined): x is number =>
	typeof x === 'number' && Number.isFinite(x) && x > 0;

/**
 * An estimate for every scored node that `factors` does not rate. Empty when
 * fewer than {@link MIN_RATED_PEERS} nodes have both a score and a factor.
 */
export function benchmarkRatings(
	scores: Readonly<Record<string, number | null | undefined>>,
	factors: ReadonlyMap<string, number>
): Map<string, BenchmarkRating> {
	const products: number[] = [];
	for (const [node, factor] of factors) {
		const score = scores[node];
		if (usable(score) && usable(factor)) products.push(score * factor);
	}
	const out = new Map<string, BenchmarkRating>();
	if (products.length < MIN_RATED_PEERS) return out;
	products.sort((a, b) => a - b);
	const mid = products.length >> 1;
	const constant = products.length % 2 ? products[mid] : (products[mid - 1] + products[mid]) / 2;
	for (const [node, score] of Object.entries(scores)) {
		if (factors.has(node) || !usable(score)) continue;
		out.set(node, { factor: constant / score, score, peers: products.length });
	}
	return out;
}
