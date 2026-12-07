/**
 * The KIND of a job: its name with a numeric matrix suffix removed, so the
 * shards of one job — `forge-e2e (1)`, `forge-e2e (2)`, `forge-e2e (3)` — are
 * one kind to every model keyed on (repo, job name).
 *
 * WHY (2026-10-08). cardtable sharded `forge-e2e` three ways. GitHub names a
 * matrix job `<name> (<value>)`, so each shard arrived under a name nothing
 * in the fleet had seen: the heavy-kind model read them as light (no history),
 * the speed model as unmeasured, lane B's regression check as not gated, and
 * `prove-job` could not find its canary's job at all.
 *
 * A shard written as INDEX/TOTAL folds the same way: cardtable's `unit (1/2)`
 * and `unit (2/2)` are two halves of one suite. Until 2026-10-29 they were two
 * kinds, so each model met them with half the history they had between them.
 *
 * A shard written as `part INDEX/TOTAL` folds too. tsunami-surfer names its
 * nightly legs `nightly ppe part 3/6`; on 2026-11-23 it went from three parts
 * to six, every leg arrived under a name with no history, the heavy model
 * read 40-90 minute browser legs as light, and four of them landed on claw-9
 * at once and timed out together.
 *
 * ONLY a numeric suffix. `test (ubuntu, 20)` is a different job from
 * `test (windows, 20)` and stays distinct; a shard index is a slice of the
 * same work.
 */
export function jobKind(name: string): string {
	return name.replace(/ \(\d+(?:\/\d+)?\)$/, '').replace(/ part \d+\/\d+$/, '');
}

/**
 * The SPLIT a shard was cut in, the part of its name {@link jobKind} folds
 * away: `/6` for `browser (2/6)` or `nightly ppe part 2/6`, `(n)` for a matrix
 * index with no total (`forge-e2e (2)`), and `''` for a job that is not a
 * shard.
 *
 * A model that compares RUNTIMES keys on the kind AND its split, because a
 * shard of a six-way split does a sixth of the work of the whole job.
 * tsunami-surfer ran `browser` five ways on 2026-11-23, six ways until 11-25
 * and unsharded from 11-26: 900-4,500 s a leg, then about 300 s a run. The
 * speed model folded all three, so claw-9, 25 of whose 26 `browser` runs
 * were legs, read 3.25x slower than the claws that ran the new 300-second
 * job, and was held off it on 12-06. A model that only asks
 * whether a kind is heavy, or which job a canary is, keeps folding with
 * `jobKind` alone.
 */
export function jobSplit(name: string): string {
	const total = / \(\d+\/(\d+)\)$/.exec(name) ?? / part \d+\/(\d+)$/.exec(name);
	if (total) return `/${total[1]}`;
	return / \(\d+\)$/.test(name) ? '(n)' : '';
}
