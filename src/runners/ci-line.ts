/**
 * THE CI LINE: the `memory.high` a shared hosting node puts on its CI slice
 * (fleet-manager#191).
 *
 * On a node that hosts a tenant, `scripts/lib/hosting.mjs` (`CI_HEADROOM`)
 * sets runners.slice's MemoryHigh to its MemoryMax less every slice declared
 * there, so CI reclaims and throttles itself before it can push the box into
 * the global reclaim that stalls the tenant. Admission never read that line.
 * It budgets against host MemAvailable less the tenants' LEARNED holds, and the
 * learned hold of a tenant already using its slice is small (claw-8's
 * cardtable: 246 MB of a 4,096 MB slice), so admission saw room the CI slice
 * did not have.
 *
 * Minted units run with no swap (`ciUnitProperties`), so CI anon memory above
 * the line cannot go anywhere: the kernel throttles every task in the slice
 * and keeps reclaiming the jobs' own code pages. On claw-8 (line 8,235 MB on a
 * 15.9 GB node, against 13-24 GB on every other hosting claw) that is what the
 * "freezes" were. runners.slice's memory stall since boot was 27,438 s against
 * 27,428 s for the whole host over 41.7 h of uptime, with 674,580,787 high
 * events. Every 20-51 min window in which every job on the node stopped logging
 * (12-01/12-02) is a window of memory PSI full 75-95%, with ~3 GB still
 * available on the host and swap flat. Each one began once two cardtable heavy
 * jobs shared the node, and their peaks are 4.3-7.2 GB apiece.
 *
 * So placement asks how many heavy reserves the line holds. A lone heavy job is
 * never refused here, because the clause is about pairing. The pairing rule
 * (`HEAVY_PAIR_MIN_SLOTS`) states that "memory is checked before this hold";
 * this is the check that makes that true on a node with a line.
 *
 * LIGHT JOBS COUNT TOO (fleet-manager#191 reopened, 2026-12-03). The heavy
 * clause alone let two light jobs, or a light one beside a heavy one, cross
 * the line, and the line fell to 6,699 MiB on claw-8 once Garage's guarantee
 * came off it (5bee404). Two hadoku_site jobs (a mgmt-api vitest at 4.5 GB
 * anon, a hermetic Playwright run at 2.9 GB) then sat at memory PSI full 99%
 * for over two hours, and cardtable unit shards hit their 25-min limit five
 * times after the heavy clause shipped. So every job in flight is charged the
 * node's reserve against the line ({@link jobsFitOnLine}), with no margin:
 * that reserve is the node's p95 over every job, already the high side for a
 * light one. claw-10 has run pairs under an 8,235 MiB line with memory PSI
 * full under 0.4% for an hour, and two reserves fit that line, so it keeps them.
 */
import { floorWithHeadroom } from '../lib/job-reserve.js';
import { ciLineMb as lineBelow, tenantMemoryMb } from '../lib/node-resources.js';

/** The probe line's tag, as `sliceUsageProbe`'s is `hosting-slice`. */
const TAG = 'ci-line';

/**
 * Shell that prints `ci-line <memory.high>` for the CI slice of the user the
 * probe runs as (the tick's probe runs as `ci`): bytes, `max`, or `-` when the
 * file cannot be read. Rides on the probe's existing ssh call.
 */
export function ciLineProbe(): string {
	return (
		'u=$(id -u); ' +
		`echo "${TAG} $(cat /sys/fs/cgroup/user.slice/user-$u.slice/user@$u.service/runners.slice/memory.high 2>/dev/null || echo -)"`
	);
}

/** What the probe read: a line in MiB, `none` (no line is set), or `unread`. */
export type CiLineRead = { mb: number } | 'none' | 'unread';

/**
 * Split {@link ciLineProbe}'s line off probe output. Absent from the output
 * (an older probe or a truncated reply) is `unread`, never `none`: a line the
 * probe could not see is not a line that is absent.
 */
export function takeCiLine(out: string | null): { rest: string; line: CiLineRead } {
	let line: CiLineRead = 'unread';
	const rest: string[] = [];
	for (const l of String(out ?? '').split(/\r?\n/)) {
		const m = new RegExp(`^${TAG} (.*)$`).exec(l);
		if (!m) {
			rest.push(l);
			continue;
		}
		const v = m[1].trim();
		if (v === 'max') line = 'none';
		else if (/^\d+$/.test(v) && Number(v) > 0) line = { mb: Math.floor(Number(v) / 1048576) };
		else line = 'unread';
	}
	return { rest: rest.join('\n'), line };
}

/**
 * The line admission holds a node to, in MiB, or undefined when it has none.
 *
 * READ, NOT DERIVED, while it can be read: the kernel's value is what
 * throttles. When it cannot be read, the line is what `CI_HEADROOM` writes:
 * the slice ceiling less every declared slice. "Could not look" holds the node
 * to the line it most likely has, never to no line at all.
 */
export function ciLineMb(o: {
	read: CiLineRead;
	sliceCeilingMb: number | undefined;
	heldSlices: readonly { memoryMb: number }[];
}): number | undefined {
	if (o.read === 'none') return undefined;
	if (o.read !== 'unread') return o.read.mb;
	if (o.sliceCeilingMb === undefined || !o.heldSlices.length) return undefined;
	const derived = lineBelow(o.sliceCeilingMb, tenantMemoryMb(o.heldSlices));
	return derived > 0 ? derived : undefined;
}

/**
 * How many heavy jobs a CI line holds: whole heavy reserves, each with
 * {@link floorWithHeadroom}'s margin, because the line also holds the page cache
 * the jobs run from. At least one: this clause never refuses a lone heavy job.
 */
export function heavyFitOnLine(lineMb: number, reserveMb: number): number {
	const per = floorWithHeadroom(reserveMb);
	return Math.max(1, Math.floor(lineMb / per));
}

/**
 * How many jobs of any kind a CI line holds: whole reserves, no margin (see
 * the module note for why a light job gets none). At least one, so the line
 * never refuses a node its first job.
 */
export function jobsFitOnLine(lineMb: number, reserveMb: number): number {
	if (!(reserveMb > 0)) return 1;
	return Math.max(1, Math.floor(lineMb / reserveMb));
}
