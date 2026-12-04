/**
 * job-metrics-harvest — each JIT job's SAMPLED unreclaimable peak, read from
 * the node's `runner-mem-harvest.py` output and joined onto its job-metrics
 * row, so a reserve can tell memory a job needed from cache it was allowed.
 *
 * WHY TWO FILES. `job-metrics.sh` reads the kernel once, at job completion:
 * `memory.peak` (the high-water of a CACHE-INCLUSIVE counter) and an
 * instantaneous `memory.stat`. The kernel keeps no anon high-water, so the
 * only peak of what a job could not give back is the harvester's, sampled
 * every few seconds into `samples.jsonl`. Measured 2026-12-04, bomberman's
 * `game-check` on claw-9: `peakBytes` 21,616 MB, sampled unreclaimable peak
 * 3,276 MB. Admission had been reading the first as the job's need.
 *
 * THE JOIN IS THE UNIT. A JIT mint is one transient unit, so the metrics
 * row's cgroup leaf and the harvest window's `unit` are the same name on the
 * same node: 22,367 of 22,367 JIT rows joined on 2026-12-04. A standing or
 * warm unit serves many jobs and its windows are not per job, so only JIT
 * rows are joined.
 *
 * A NODE WHOSE HARVEST CANNOT BE READ leaves its rows unjoined, and an
 * unjoined row is judged by the rule that held before (`isClippedRow`): the
 * same reserve as yesterday, never a smaller one. The caller still says how
 * many rows that was, so "could not look" is reported rather than absorbed.
 *
 * AND A KILLED JOB HAS NO ROW TO JOIN: {@link killedRows} makes it one from
 * its window.
 */

import { READ_END } from './job-metrics-read.mjs';

const MIB = 1024 * 1024;

/**
 * The node-side read: the harvest's JIT windows that STARTED at or after
 * `sinceSec`, ended by the same sentinel the metrics read prints, so
 * `readOutcome` tells a finished read from a truncated one the same way.
 *
 * `samples.jsonl` is never rotated (6.5 MB on claw-9, 2026-12-04, back to
 * September), so the window is cut node-side. `-a`-safe: awk reads a line
 * holding a NUL byte (claw-3 carries one, from a write a crash cut short) as
 * text, and the parser below counts it rather than dropping the whole file.
 *
 * @param {number} sinceSec epoch seconds
 */
export function harvestReadScript(sinceSec) {
	if (!Number.isInteger(sinceSec) || sinceSec <= 0) {
		throw new TypeError(`harvestReadScript: sinceSec must be a positive integer, got ${sinceSec}`);
	}
	return `f="\${XDG_STATE_HOME:-$HOME/.local/state}/hadoku/runner-mem/samples.jsonl"
if [ ! -e "$f" ]; then
	echo "${READ_END} kept=0 older=0 files=0"
	exit 0
fi
if [ ! -r "$f" ]; then
	echo "job-metrics-read: EACCES $f exists and is not readable" >&2
	exit 3
fi
LC_ALL=C awk -v since=${sinceSec} '
	!/"unit": "jit-/ { next }
	match($0, /"start": [0-9.]+/) {
		if (substr($0, RSTART + 9, RLENGTH - 9) + 0 < since) { older++; next }
	}
	{ print; kept++ }
	END { printf "${READ_END} kept=%d older=%d files=1\\n", kept, older }
' "$f"
rc=$?
if [ "$rc" -ne 0 ]; then
	echo "job-metrics-read: EIO awk exited $rc reading $f" >&2
	exit 3
fi
`;
}

/** The unit a metrics row ran in: its cgroup's leaf, `jit-…` for a mint. */
function unitOf(row) {
	const leaf = String(row?.cgroup ?? '')
		.split('/')
		.pop();
	return leaf || null;
}

/**
 * Attach each JIT row's harvest window, in place: `unreclaimablePeakBytes`
 * (the sampled anon + shmem peak) and `harvestClipped` (the harvester saw an
 * OOM kill or a reset). Rows of a node absent from `windowsByNode` are left
 * as they are.
 *
 * @param {Array<object>} rows   metrics rows, each carrying `node`
 * @param {Map<string, Array<object>>} windowsByNode  node -> harvest windows
 * @returns {{joined: number, unjoined: number}} over JIT rows only
 */
export function joinHarvest(rows, windowsByNode) {
	const byKey = new Map();
	for (const [node, windows] of windowsByNode) {
		for (const w of windows) {
			if (typeof w?.unit === 'string') byKey.set(`${node}\t${w.unit}`, w);
		}
	}
	let joined = 0;
	let unjoined = 0;
	for (const r of rows) {
		if (r?.kind !== 'jit') continue;
		const w = byKey.get(`${r.node}\t${unitOf(r)}`);
		const u = w?.peak_unreclaimable_mb;
		if (typeof u !== 'number' || !Number.isFinite(u)) {
			unjoined += 1;
			continue;
		}
		r.unreclaimablePeakBytes = Math.round(u * MIB);
		r.harvestClipped = w.clipped === true;
		joined += 1;
	}
	return { joined, unjoined };
}

/**
 * A capped row for each job the harvest saw KILLED and job-metrics never
 * recorded.
 *
 * An OOM kill takes the runner down with the job, so its job-completed hook
 * never runs and the job writes no metrics row. Over the 14 days to
 * 2026-12-04 the harvest held 24 JIT windows with an `oom_kill` and not one
 * of them had a row: the only runs that ever proved a floor left no trace
 * where floors are derived. dataplatform's `train` was killed at hokon's
 * 8,192 MB; its floor stood above that only because cache-inclusive peaks
 * happened to put it there.
 *
 * The row is named from job history by runner (the unit is the runner's name
 * plus `.service`), so a window job history no longer holds cannot be given a
 * repo or a job and is counted in `unnamed` instead. Its `peakBytes` is the
 * cap the job was killed at, the same figure a capped metrics row carries.
 *
 * @param {Array<object>} rows  metrics rows, each carrying `node`
 * @param {Map<string, Array<object>>} windowsByNode
 * @param {Map<string, {repo: string, name: string}>} jobsByRunner  job history
 * @param {(repo: string, name: string) => string} jobIdOf  display name -> `GITHUB_JOB`
 * @returns {{rows: Array<object>, unnamed: number}}
 */
export function killedRows(rows, windowsByNode, jobsByRunner, jobIdOf) {
	const recorded = new Set(rows.map((r) => `${r.node}\t${unitOf(r)}`));
	const out = [];
	let unnamed = 0;
	for (const [node, windows] of windowsByNode) {
		for (const w of windows) {
			if (w?.clipped !== true || typeof w.unit !== 'string') continue;
			if (recorded.has(`${node}\t${w.unit}`)) continue;
			const runner = w.unit.replace(/\.service$/, '');
			const job = jobsByRunner.get(runner);
			const capMb = typeof w.cap_mb === 'number' && w.cap_mb > 0 ? w.cap_mb : null;
			const peakMb = capMb ?? w.peak_current_mb;
			if (!job || typeof peakMb !== 'number' || !Number.isFinite(w.end)) {
				unnamed += 1;
				continue;
			}
			out.push({
				ts: new Date(w.end * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z'),
				node,
				kind: 'jit',
				source: 'harvest',
				repo: job.repo,
				name: job.name,
				job: jobIdOf(job.repo, job.name),
				runner,
				peakBytes: Math.round(peakMb * MIB),
				limitBytes: capMb === null ? null : Math.round(capMb * MIB),
				oomKill: w.oom_kills,
				harvestClipped: true,
				...(typeof w.peak_unreclaimable_mb === 'number'
					? { unreclaimablePeakBytes: Math.round(w.peak_unreclaimable_mb * MIB) }
					: {}),
			});
		}
	}
	return { rows: out, unnamed };
}
