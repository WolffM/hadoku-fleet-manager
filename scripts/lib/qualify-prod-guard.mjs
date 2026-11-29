/**
 * A NODE THAT CARRIES PROD WORK IS NEVER QUALIFIED (operator, via
 * hadoku-cardtable, 2026-11-29).
 *
 * That morning's scheduled `qualify --next` took claw-9, a cardtable Forge
 * host with a live prod JVM, into a 180-minute window whose last step reboots
 * the node, on the day of cardtable's tournament. Nothing in the pick looked at
 * tenants: `nextNode` skipped the backstop and nodes drained AT 08:00, and
 * claw-9's tournament lease was planned for 11:30, inside the window.
 *
 * Two answers, and either one refuses a draining window:
 *
 *   1. THE FLEET'S OWN DATA ({@link prodHoldOf}, pure). A tenant declared on
 *      the node (`hostingsOn`: a whole-box hosting drain or a shared slice in
 *      fleet-hosting.json), or a drain someone PLANNED that starts before the
 *      window could end. A lease already in force is a drain, which
 *      `refusal`/`nextNode` already refuse.
 *   2. THE NODE ITSELF ({@link HOSTING_PROBE_SCRIPT}). A live process anywhere
 *      under `hosting.slice`, read from the kernel's `cgroup.procs`, never from
 *      the record the first answer reads: a tenant the record lost is still a
 *      tenant (the reader may not read what the writer wrote).
 *
 * COULD NOT LOOK REFUSES. An ssh that fails, output that does not parse, or a
 * subtree the probe could not read with no live process found elsewhere: each
 * is `prod: null`, which every caller treats as "do not take this node".
 *
 * Read-only windows (the disk SMR/SMART checks, no `needsDrain`) load nothing
 * and are not refused by this.
 */

/**
 * Every process under `hosting.slice`, by the cgroup it sits in. `cgroup.procs`
 * of a unit's own cgroup can be empty while its children hold the processes,
 * so the whole subtree is walked. A directory the tenant delegated may be
 * unreadable to admin; that is counted, not hidden.
 */
export const HOSTING_PROBE_SCRIPT = `d=/sys/fs/cgroup/hosting.slice
if [ ! -d "$d" ]; then echo "HOSTING-SLICE absent"; echo HOSTING-END; exit 0; fi
echo "HOSTING-SLICE present"
echo "UNREADABLE-DIRS $(find "$d" -name cgroup.procs 2>&1 >/dev/null | wc -l)"
find "$d" -name cgroup.procs 2>/dev/null | while read -r f; do
  if n=$(wc -l < "$f" 2>/dev/null); then
    [ "$n" -gt 0 ] && echo "LIVE \${f#"$d"/} $n"
  else
    echo "UNREADABLE-FILE \${f#"$d"/}"
  fi
done
echo HOSTING-END
`;

/**
 * Parse {@link HOSTING_PROBE_SCRIPT}'s output.
 * @returns {{ ok: true, absent: boolean, live: {cgroup: string, procs: number}[], unreadable: number }
 *   | { ok: false, reason: string }}
 */
export function parseHostingProbe(stdout) {
	const lines = String(stdout ?? '')
		.split('\n')
		.map((l) => l.trim())
		.filter(Boolean);
	if (!lines.includes('HOSTING-END'))
		return { ok: false, reason: 'the hosting.slice probe did not finish (no HOSTING-END)' };
	if (lines.includes('HOSTING-SLICE absent'))
		return { ok: true, absent: true, live: [], unreadable: 0 };
	if (!lines.includes('HOSTING-SLICE present'))
		return { ok: false, reason: 'the hosting.slice probe printed no HOSTING-SLICE line' };
	const live = [];
	let unreadable = 0;
	for (const l of lines) {
		const m = /^LIVE (\S+) (\d+)$/.exec(l);
		if (m) live.push({ cgroup: m[1].replace(/\/cgroup\.procs$/, ''), procs: Number(m[2]) });
		const u = /^UNREADABLE-DIRS (\d+)$/.exec(l);
		if (u) unreadable += Number(u[1]);
		if (l.startsWith('UNREADABLE-FILE ')) unreadable += 1;
	}
	return { ok: true, absent: false, live, unreadable };
}

/**
 * Judge one probe run (`{ok, stdout, stderr}` from `runOn`).
 * @returns {{ prod: boolean | null, why: string }} `null` = could not look
 */
export function judgeHostingProbe(node, res) {
	if (!res?.ok && !res?.stdout)
		return {
			prod: null,
			why: `could not look at ${node}'s hosting.slice: ${String(res?.stderr ?? 'no output').trim() || 'no output'}`,
		};
	const p = parseHostingProbe(res.stdout);
	if (!p.ok) return { prod: null, why: `could not read ${node}'s hosting.slice: ${p.reason}` };
	if (p.absent) return { prod: false, why: `${node} has no hosting.slice` };
	if (p.live.length) {
		const procs = p.live.reduce((s, l) => s + l.procs, 0);
		return {
			prod: true,
			why:
				`${node} runs prod work: ${procs} live process(es) under hosting.slice ` +
				`(${p.live
					.map((l) => l.cgroup.replace(/\/.*$/, ''))
					.filter((c, i, a) => a.indexOf(c) === i)
					.join(', ')})`,
		};
	}
	if (p.unreadable)
		return {
			prod: null,
			why: `${node}'s hosting.slice has ${p.unreadable} unreadable cgroup(s) and no live process the probe could see`,
		};
	return { prod: false, why: `${node}'s hosting.slice holds no live process` };
}

/**
 * PURE. Why the fleet's own data says `node` carries prod work through the
 * next `windowMs`, or null.
 *
 * @param {{ node: string, hostings: {tenant: string, mode: string}[],
 *   planned: {node: string, from: string, until?: string, kind?: string}[],
 *   nowMs: number, windowMs: number }} a
 *   `hostings` is `hostingsOn(node, …)` (src/runners/hosting-record.ts), the
 *   one answer to "which tenants are on this node".
 */
export function prodHoldOf({ node, hostings, planned, nowMs, windowMs }) {
	if (hostings?.length) {
		const tenants = [...new Set(hostings.map((h) => h.tenant))].join(', ');
		return `${node} hosts prod work (${tenants}; ${hostings[0].mode}); it is never drained, loaded or rebooted to measure it`;
	}
	const ends = nowMs + windowMs;
	for (const p of planned ?? []) {
		if (p?.node !== node) continue;
		const from = Date.parse(p.from);
		const until = Date.parse(p.until ?? '');
		if (Number.isFinite(until) && until <= nowMs) continue;
		// Unparseable `from` counts as inside the window: the fail-safe direction.
		if (Number.isFinite(from) && from >= ends) continue;
		return (
			`${node} has a planned ${p.kind ?? 'maintenance'} drain from ${p.from}, inside this ` +
			`window (ends by ${new Date(ends).toISOString()}): ${p.reason ?? 'no reason given'}`
		);
	}
	return null;
}

/**
 * THE ONE PREDICATE, for every reader that would load a node it borrowed
 * (`fleet qualify`, bootcamp's idle re-measure): why `node` carries prod work
 * through the next `windowMs`, or null when it is clear. A lease in force,
 * then the fleet's data ({@link prodHoldOf}), then the node itself
 * (`observe` → {@link judgeHostingProbe}'s `{prod, why}`); could-not-look is a
 * reason, never clear.
 *
 * @param {{ node: string, drains: Record<string, {kind?: string, reason?: string}>,
 *   hostings: {tenant: string, mode: string}[], planned: object[], nowMs: number,
 *   windowMs: number, observe: (node: string) => Promise<{prod: boolean|null, why: string}> }} a
 * @returns {Promise<string|null>}
 */
export async function prodWorkReason({
	node,
	drains,
	hostings,
	planned,
	nowMs,
	windowMs,
	observe,
}) {
	const held = drains?.[node];
	if (held?.kind === 'lease')
		return `${node} is leased (${held.reason ?? 'no reason given'}); a borrowed node is never loaded`;
	const data = prodHoldOf({ node, hostings, planned, nowMs, windowMs });
	if (data) return data;
	let seen;
	try {
		seen = await observe(node);
	} catch (e) {
		seen = {
			prod: null,
			why: `the hosting.slice read threw: ${e instanceof Error ? e.message : String(e)}`,
		};
	}
	return seen?.prod === false
		? null
		: (seen?.why ?? `${node}'s hosting.slice read returned nothing`);
}
