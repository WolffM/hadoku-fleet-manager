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
 * and are not refused by this. Disk-onboarding windows (burn-in, bench,
 * node-impact) are judged by {@link onboardingHoldOf} and
 * {@link judgeOnboardingProbe} instead: allowed on a shared-slice host whose
 * every tenant has a fallback host (claw-resource-ranks step 6).
 */

/**
 * Every process under `hosting.slice`, by the cgroup it sits in. `cgroup.procs`
 * of a unit's own cgroup can be empty while its children hold the processes,
 * so the whole subtree is walked. A directory the tenant delegated may be
 * unreadable to admin; that is counted, not hidden, and each one is named by
 * the top-level slice it sits in (`UNREADABLE-IN`), so an onboarding window can
 * tell a tenant's own delegated subtree from a stranger's.
 */
export const HOSTING_PROBE_SCRIPT = `d=/sys/fs/cgroup/hosting.slice
if [ ! -d "$d" ]; then echo "HOSTING-SLICE absent"; echo HOSTING-END; exit 0; fi
echo "HOSTING-SLICE present"
errs=$(LC_ALL=C find "$d" -name cgroup.procs 2>&1 >/dev/null)
echo "UNREADABLE-DIRS $(printf '%s\\n' "$errs" | grep -c .)"
printf '%s\\n' "$errs" | sed -n "s|^find: '$d/\\([^/']*\\).*|UNREADABLE-IN \\1|p"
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
 * @returns {{ ok: true, absent: boolean, live: {cgroup: string, procs: number}[], unreadable: number,
 *   unreadableIn?: string[] }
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
	const unreadableIn = [];
	let unreadable = 0;
	for (const l of lines) {
		const m = /^LIVE (\S+) (\d+)$/.exec(l);
		if (m) live.push({ cgroup: m[1].replace(/\/cgroup\.procs$/, ''), procs: Number(m[2]) });
		const u = /^UNREADABLE-DIRS (\d+)$/.exec(l);
		if (u) unreadable += Number(u[1]);
		const i = /^UNREADABLE-IN (\S+)$/.exec(l);
		if (i) unreadableIn.push(i[1]);
		if (l.startsWith('UNREADABLE-FILE ')) {
			unreadable += 1;
			unreadableIn.push(l.slice('UNREADABLE-FILE '.length).split('/')[0]);
		}
	}
	return { ok: true, absent: false, live, unreadable, unreadableIn };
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

/**
 * DISK ONBOARDING ON A HOSTING NODE (claw-resource-ranks step 6).
 *
 * The rule above keeps claw-4's and claw-8's disks out of the storage pool for
 * good: both host tenants, so their burn-in, bench and node-impact soak were
 * refused. Operator, 2026-12-02: "it's okay to drain these individually
 * because there is a fallback host. and i dont see why the disk being used for
 * the dataplatform should impede their prod host work". A disk-onboarding
 * window drains CI and loads ONE disk; it never touches `hosting.slice`, and it
 * never reboots.
 *
 * So for those windows only, a shared-slice host is allowed when EVERY tenant
 * on it is also hosted on another node that is serving: not drained (a
 * whole-box hosting drain for that same tenant is serving it), and with no
 * planned drain inside the window. A whole-box host is still refused (the box
 * IS the tenant), and so is a planned drain on the node itself. A lease is a
 * drain, which `refusal` refuses before this is read.
 *
 * PURE. `hostsOf(tenant)` is every node whose `hostingsOn` names the tenant.
 * @returns {{ hold: string | null, fallbacks: Record<string, string[]> }}
 */
export function onboardingHoldOf({ node, hostings, hostsOf, drains, planned, nowMs, windowMs }) {
	const fallbacks = {};
	const whole = (hostings ?? []).find((h) => h.mode === 'whole');
	if (whole)
		return {
			hold: `${node} is a whole-box host (${whole.tenant}): the box is the tenant, so it is never drained to onboard a disk`,
			fallbacks,
		};
	const own = prodHoldOf({ node, hostings: [], planned, nowMs, windowMs });
	if (own) return { hold: own, fallbacks };
	const serving = (n, tenant) => {
		const d = drains?.[n];
		if (d && !(d.kind === 'hosting' && d.hosting?.tenant === tenant)) return false;
		return !prodHoldOf({ node: n, hostings: [], planned, nowMs, windowMs });
	};
	for (const tenant of [...new Set((hostings ?? []).map((h) => h.tenant))]) {
		const others = (hostsOf(tenant) ?? []).filter((n) => n !== node);
		fallbacks[tenant] = others.filter((n) => serving(n, tenant));
		if (!fallbacks[tenant].length)
			return {
				hold:
					`${node} hosts ${tenant}, which has no fallback host` +
					(others.length
						? ` serving through this window (${others.join(', ')} drained or planned to be)`
						: ' (no other node hosts it)') +
					'; a disk is onboarded only where every tenant can be served elsewhere',
				fallbacks,
			};
	}
	return { hold: null, fallbacks };
}

/**
 * {@link judgeHostingProbe} for an onboarding window: live processes are
 * allowed only in the declared tenants' own slices (`hosting-<tenant>.slice`).
 * Anything else under `hosting.slice` is a tenant the record does not know,
 * which has no known fallback, so it refuses; could-not-look refuses as before.
 * @returns {{ prod: boolean | null, why: string }}
 */
export function judgeOnboardingProbe(node, res, tenants) {
	const seen = judgeHostingProbe(node, res);
	if (seen.prod === false) return seen;
	const p = parseHostingProbe(res?.stdout);
	if (!p.ok || p.absent) return seen;
	const allowed = new Set(tenants.map((t) => `hosting-${t}.slice`));
	const stray = [
		...new Set(p.live.map((l) => l.cgroup.split('/')[0]).filter((c) => !allowed.has(c))),
	];
	if (stray.length)
		return {
			prod: true,
			why: `${node}'s hosting.slice has live processes the record does not declare (${stray.join(', ')})`,
		};
	// A tenant delegates its own subtree, which admin cannot read (claw-9's two
	// dirs on 2026-11-29 were cardtable's). Each one must be named and inside a
	// declared tenant's slice; one the probe could not place refuses.
	const elsewhere = p.unreadableIn.filter((c) => !allowed.has(c));
	if (p.unreadableIn.length !== p.unreadable || elsewhere.length)
		return {
			prod: null,
			why:
				`${node}'s hosting.slice has ${p.unreadable} unreadable cgroup(s)` +
				(elsewhere.length
					? ` outside the declared tenants (${[...new Set(elsewhere)].join(', ')})`
					: ' the probe could not place') +
				'; refusing rather than guess whose they are',
		};
	return {
		prod: false,
		why: `${node}'s hosting.slice runs only its declared tenants (${tenants.join(', ')})`,
	};
}
