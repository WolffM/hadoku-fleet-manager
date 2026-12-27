/**
 * The CPU scores the speed model rates a thin-history claw by
 * (`speed-benchmark.ts`), read from `fleet benchmark`'s record, and the switch
 * that says whether placement acts on them.
 *
 * ONE READER FOR EVERY SPEED MODEL. Placement (`speed-heavy-cache.ts`) and the
 * scripts that report on or judge it (`traffic-status`, `check-warm-canary`,
 * `simulate`) each build a speed model. When only placement passed these
 * scores (fleet-manager#358), claw-5 was slow to placement and `unknown` to the
 * warm canary, which would then have demanded the listener placement withheld.
 */
import { readFacetFile } from '../lib/measured.js';

/**
 * Does placement act on a claw's BENCHMARK rating (`speed-benchmark.ts`)?
 * ENFORCED since 2026-12-27 (fleet-manager#358), after two days of shadow from
 * 12-25. Every one of its 239 `[speed-tier] shadow` lines named claw-5 alone,
 * always slow at 3.33-3.49x, and no other claw. Meanwhile the history-only
 * model read claw-5 `unknown` (1 qualifying kind), which places like
 * `normal`: it held warm listeners and JIT work, and ran a 9-minute e2e suite
 * into its 20-minute limit. Set this back to false to return placement, and
 * every script reading {@link speedModelScores}, to the history-only model.
 */
export const BENCHMARK_RATING_ENFORCED = true;

/**
 * node -> single-core `cpu.sha512SingleMBps` from `<dir>/benchmark.json`, the
 * one CPU score every claw has. A node without a score is null. An unreadable
 * record rates nobody, and `why` says so; the caller decides whether to log it.
 */
export function readCpuScores(dir: string): {
	scores: Record<string, number | null>;
	why: string | null;
} {
	const file = readFacetFile('benchmark', { dir });
	if (!file.ok) return { scores: {}, why: file.why };
	return {
		scores: Object.fromEntries(
			Object.entries(file.nodes).map(([node, rec]) => {
				const score = (rec.cpu as { sha512SingleMBps?: unknown } | undefined)?.sha512SingleMBps;
				return [node, typeof score === 'number' ? score : null];
			})
		),
		why: null,
	};
}

/**
 * The scores a speed model that must agree with placement is built with:
 * {@link readCpuScores} while {@link BENCHMARK_RATING_ENFORCED}, else none.
 */
export function speedModelScores(dir: string): Record<string, number | null> {
	return BENCHMARK_RATING_ENFORCED ? readCpuScores(dir).scores : {};
}
