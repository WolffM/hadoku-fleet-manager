/**
 * DRAIN — take a node out of service without killing what it is doing.
 *
 * "Stop giving this box new work, let it finish what it has, tell me when it is
 * idle." That is what you want before a stress test, a reseat, a disk swap, or
 * a kernel that needs a reboot.
 *
 * IT NEEDS TWO ENFORCEMENT POINTS, BECAUSE THE FLEET HAS TWO WAYS OF ASSIGNING
 * WORK, and a drain that only implements one is worse than none — it reports
 * success while the node keeps building.
 *
 *   ephemeral nodes (claw-1, claw-3): the DISPATCHER mints a runner per job, so
 *     placement can simply refuse. Clean, immediate, and nothing external has to
 *     agree.
 *
 *   standing registrations (claw-2, claw-4, claw-5, claw-6, hokon): GITHUB
 *     assigns straight to the runner by label. The dispatcher never sees those
 *     jobs and cannot gate them. The ONLY lever is the `hadoku-builder` label —
 *     "a runner with no haduku-builder label is INVISIBLE to GitHub"
 *     (fleet-loop.ts) — so a drain has to strip it.
 *
 * Five of the seven nodes are the second kind, including claw-2, which is tier0
 * and the busiest box in the fleet. A placement-only drain would have looked
 * like it worked on every one of them.
 *
 * WHY THIS IS PERSISTED AND backstop-hold IS NOT
 * ----------------------------------------------
 * runners/backstop-hold.ts is deliberately in-memory, and its reasoning is
 * sound for what it holds: it is "a statement about what this process did a few
 * seconds ago", so a restarted process correctly believes it has promoted
 * nothing.
 *
 * A drain is the opposite kind of fact. It is an OPERATOR'S INTENTION about a
 * physical machine — somebody is about to open the case — and it must outlive
 * an mgmt-api restart, a deploy, and a crash. A drain that quietly lapsed
 * because a process bounced would put jobs back on a box with its lid off.
 * So it lives on disk, in the manifest directory, beside the other operator
 * state.
 *
 * DRAINING IS NOT DRAINED. `draining` means no new work is being accepted;
 * `drained` means that AND nothing is still running. Only the second one is
 * safe to start maintenance on, and the difference is the entire point of the
 * word "soft" — so the two are never collapsed into one boolean.
 */
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { manifest, stateDir } from '../host.js';
import { writeFileAtomic } from '../lib/atomic-json.js';
import { OUT_OF_SERVICE_DRAINS } from '../lib/tenant-usable.js';
import { effectiveSlices, type HostingDoc } from './hosting-record.js';

/**
 * What a drain is FOR, which decides how it ends.
 *
 *   maintenance  a human took it out and a human puts it back (the default).
 *   training     bootcamp holds it while the node earns its labels.
 *   lease        lent to a tenant's measurement for a fixed window; ends by the
 *                clock (`until`), not by anybody remembering.
 *   hosting      lent to a tenant's RESIDENT service (a hosting node, see
 *                docs/VOCABULARY.md). CI stays off for as long as it lasts, and
 *                the record carries the resources the fleet promised to serve.
 */
/**
 * `reboot` is the reboot cycle's own drain (scripts/lib/reboot-cycle.mjs): a
 * claw being drained, rebooted onto a staged kernel and verified. Its own kind
 * so every reader (traffic, node-status, GET /fleet) can say "rebooting"
 * instead of reading it as a tenant `lease`, which is what it was written as
 * until 2026-10-25. Like a lease it always carries an end, so a cycle that dies
 * outright gives the node back by the clock.
 */
export type DrainKind = 'maintenance' | 'training' | 'lease' | 'hosting' | 'reboot';

/** What a hosting node promises its tenant. Verified against the cgroup, never this record. */
export interface HostingResources {
	tenant: string;
	memoryMb: number;
	cores: number;
	port: number;
	/**
	 * `standby`: a hot standby of a fenced singleton (`availability.standby`,
	 * docs/service-state.md). It runs and waits on the tenant's lease, so it is
	 * never counted as serving, nor as a second writer. Absent: the primary,
	 * which keeps every record written before the field byte-identical.
	 */
	role?: 'standby';
	/**
	 * The fencing token this primary slice was declared with (fleet-manager#16).
	 * Issued by `fleet hosting` from the app's counter in `fleet-hosting.json`
	 * (`issueEpoch` in hosting-record.ts) each time the app is placed on a node
	 * that did not hold it. Absent on a record written before
	 * epochs were kept, which reads as epoch 0. Never on a standby.
	 */
	epoch?: number;
	/**
	 * The tenant's idle footprint, from its registered `slices.unit.steadyMb`,
	 * stamped by `fleet hosting` at declare. Below `AGENT_UP_MIN_MB` it
	 * is the usage at which the agent counts as up (`heldBackMb`), so an
	 * idle agent smaller than that is not held back as though it had not
	 * started (fleet-manager#83). Absent: the tenant declares none.
	 */
	steadyMb?: number;
}

/** One node's drain record. Reasons are required; a drain nobody can explain gets undone. */
export interface DrainRecord {
	since: string;
	reason: string;
	by: string;
	kind?: DrainKind;
	/**
	 * When the drain lapses by itself. Absent: it lasts until somebody undoes it.
	 * A lease that needs a person to end it is a lease that runs a week over, so
	 * every reader treats a record past `until` as not there at all.
	 */
	until?: string;
	/** Present only on `kind: 'hosting'`. */
	hosting?: HostingResources;
}

export type DrainState = Record<string, DrainRecord>;

/**
 * A drain that has not started yet. Kept apart from `nodes` because a node can
 * hold one of each: a hosting node keeps its hosting record while a maintenance
 * window is scheduled on top of it, and the window must not erase the promise.
 */
export interface PlannedDrain extends DrainRecord {
	node: string;
	/** When it takes effect. Its `since` is when it was SCHEDULED. */
	from: string;
}

/** The file, whole. `readDrain()` is the effective view of it at one instant. */
export interface DrainDoc {
	nodes: DrainState;
	planned: PlannedDrain[];
}

/**
 * The least notice a tenant gets before its hosting node is taken away.
 * Cardtable asked for 15 minutes so it can move live matches first
 * (hadoku-cardtable docs/requests/FLEET_MANAGER_FORGE_HOSTING.md §4).
 */
export const HOSTING_NOTICE_MS = 15 * 60_000;

const lapsed = (rec: { until?: string }, nowMs: number): boolean => {
	if (!rec.until) return false;
	const t = Date.parse(rec.until);
	// An unparseable `until` is NOT a lapse. Reading garbage as "it ended" would
	// put CI back on a box somebody leased; reading it as "still held" fails safe.
	return Number.isFinite(t) && t <= nowMs;
};

/**
 * Parse the file's text. Empty text is an empty doc; malformed text THROWS
 * (see `readDrain`). The pre-lease file has no `planned` key and reads as none.
 */
export function parseDrainDoc(raw: string): DrainDoc {
	if (!raw.trim()) return { nodes: {}, planned: [] };
	const parsed = JSON.parse(raw) as { nodes?: DrainState; planned?: PlannedDrain[] };
	return {
		nodes: parsed.nodes ?? {},
		planned: Array.isArray(parsed.planned) ? parsed.planned : [],
	};
}

/**
 * THE ONE ANSWER TO "IS THIS NODE HELD RIGHT NOW", for every reader.
 *
 * A current record counts until its `until`. A planned record counts from its
 * `from` until its own `until`, and while it does it wins over the current one:
 * it is the newer intention, and both hold CI off equally. A planned record
 * shows `since: from`, so a reader asking "did work start after the drain"
 * measures from when it actually took effect.
 */
export function effectiveDrains(doc: DrainDoc, nowMs: number = Date.now()): DrainState {
	const out: DrainState = {};
	for (const [node, rec] of Object.entries(doc.nodes)) {
		if (!lapsed(rec, nowMs)) out[node] = rec;
	}
	for (const p of doc.planned) {
		const from = Date.parse(p.from);
		// Unparseable `from` is in force NOW — the fail-safe direction again.
		if (Number.isFinite(from) && from > nowMs) continue;
		if (lapsed(p, nowMs)) continue;
		const { node, from: _, ...rec } = p;
		out[node] = { ...rec, since: p.from };
	}
	return out;
}

/** A change to a node's availability that has not happened yet. */
export interface DrainNotice {
	node: string;
	/** `starts`: CI (or a tenant) loses the node. `ends`: a drain lapses on its own. */
	event: 'starts' | 'ends';
	at: string;
	kind: DrainKind;
	reason: string;
	/** A shared slice's end that is a SHRINK: it goes on serving at this size. */
	shrinkTo?: { memoryMb: number; cores: number };
}

/** Every scheduled start and every scheduled end still ahead of `nowMs`, soonest first. */
export function drainNotices(doc: DrainDoc, nowMs: number = Date.now()): DrainNotice[] {
	const out: DrainNotice[] = [];
	const ahead = (iso: string | undefined): iso is string => {
		const t = Date.parse(iso ?? '');
		return Number.isFinite(t) && t > nowMs;
	};
	for (const [node, rec] of Object.entries(doc.nodes)) {
		if (ahead(rec.until)) {
			out.push({
				node,
				event: 'ends',
				at: rec.until,
				kind: rec.kind ?? 'maintenance',
				reason: rec.reason,
			});
		}
	}
	for (const p of doc.planned) {
		if (lapsed(p, nowMs)) continue;
		const kind = p.kind ?? 'maintenance';
		if (ahead(p.from))
			out.push({ node: p.node, event: 'starts', at: p.from, kind, reason: p.reason });
		if (ahead(p.until))
			out.push({ node: p.node, event: 'ends', at: p.until, kind, reason: p.reason });
	}
	return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/**
 * A moment named on the command line: an ISO timestamp, or a duration from
 * `nowMs` (`20m`, `48h`, `2d`). Garbage THROWS — a typo must never become
 * "now" or "forever" on a box somebody leased.
 */
export function parseWhen(spec: string, nowMs: number = Date.now()): number {
	const d = /^(\d+(?:\.\d+)?)\s*(m|min|h|hr|d)$/i.exec(spec.trim());
	if (d) {
		const unit = d[2].toLowerCase();
		const perUnit = unit.startsWith('d') ? 86_400_000 : unit.startsWith('h') ? 3_600_000 : 60_000;
		return nowMs + Number(d[1]) * perUnit;
	}
	// A bare date-time with no zone would be read in this box's local time,
	// which is not the time anybody on another box meant. Require the zone.
	if (/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/.test(spec.trim())) {
		const t = Date.parse(spec);
		if (Number.isFinite(t)) return t;
	}
	throw new Error(
		`cannot read "${spec}" as a time — use a duration (20m, 48h, 2d) or an ISO timestamp with a zone`
	);
}

/** The doc with every lapsed record removed — what a writer persists. */
export function pruneDrainDoc(doc: DrainDoc, nowMs: number = Date.now()): DrainDoc {
	return {
		nodes: Object.fromEntries(Object.entries(doc.nodes).filter(([, r]) => !lapsed(r, nowMs))),
		planned: doc.planned.filter((p) => !lapsed(p, nowMs)),
	};
}

/**
 * Must this change wait for notice? A node with a tenant on it is owed
 * {@link HOSTING_NOTICE_MS} before anything takes the node away from that
 * tenant. Returns why it may not happen at `atMs`, or null when it may.
 *
 * Whole-box hosting (a `kind: 'hosting'` record) loses the node to ANY new
 * drain. A shared slice (`hostingDoc`) loses it only to a `reboot` or to its
 * own `end`: a maintenance drain takes CI off and leaves the slice serving.
 */
export function noticeRefusal(
	node: string,
	atMs: number,
	doc: DrainDoc,
	nowMs: number = Date.now(),
	shared?: { hostingDoc: HostingDoc; kind: DrainKind | 'end' }
): string | null {
	const rec = doc.nodes[node];
	const whole = rec?.kind === 'hosting' && !lapsed(rec, nowMs);
	const slices =
		!whole && shared && (shared.kind === 'reboot' || shared.kind === 'end')
			? (effectiveSlices(shared.hostingDoc, nowMs)[node] ?? [])
			: [];
	if (!whole && !slices.length) return null;
	if (atMs - nowMs >= HOSTING_NOTICE_MS) return null;
	const tenant =
		(whole ? rec.hosting?.tenant : slices.map((r) => r.tenant).join(' and ')) ?? 'its tenant';
	return (
		`${node} is hosting for ${tenant}, which is owed ${HOSTING_NOTICE_MS / 60_000} min notice ` +
		`before the node is taken away; this would take effect in ${Math.max(0, Math.round((atMs - nowMs) / 60_000))} min.`
	);
}

/**
 * How far ahead a tenant stops placing on a node with a drain coming:
 * hadoku-cardtable's `NOTICE_HORIZON_MS` (placement/rules.ts). Any drain's
 * `starts` or `ends` notice closer than this keeps the coordinator off the
 * claw, whatever the kind. Its own log, 2026-11-29: the tournament leases on
 * claw-8/9/10 put every match on hokon from 11:00Z, when their 11:30Z start
 * came inside it, and gave the claws back at 11:30Z when the leases began
 * ("3 claws can take matches again"); the ends at 11-30 08:00Z did the same
 * from 07:30Z. Applied to every tenant: only cardtable has more than one
 * primary, and a tenant with one is never refused (TENANT_OUT_MAX).
 */
export const TENANT_NOTICE_HORIZON_MS = 30 * 60_000;

/**
 * How many of one tenant's primary nodes may be out at once. The operator,
 * 2026-12-10 (fleet-manager#265): "one claw down with hokon up as backstop is
 * acceptable; two at once is not." Every tenant runs at the fleet floor of
 * three claws plus hokon, so one is the line for all of them.
 */
export const TENANT_OUT_MAX = 1;

type Window = { from: number; to: number };

/**
 * When a drain keeps its tenant off the node, the TENANT'S reading
 * (fleet-manager#265): the horizon before its start and before its end,
 * where the tenant has a notice in hand; and its whole body when the kind
 * takes the node out of service (`OUT_OF_SERVICE_DRAINS`, the backstop
 * predicate's own set). A lease's body is not in it: cardtable placed on all
 * three leased claws through the 11-29 tournament. A 20 min lease is inside
 * its own end's horizon from the moment it starts, which is why the three on
 * 12-11 took all three claws at once.
 */
export function tenantOutWindows(startMs: number, endMs: number | null, kind: DrainKind): Window[] {
	if (kind === 'hosting') return [];
	const h = TENANT_NOTICE_HORIZON_MS;
	const out: Window[] = [{ from: startMs - h, to: startMs }];
	if (OUT_OF_SERVICE_DRAINS.has(kind)) out.push({ from: startMs, to: endMs ?? Infinity });
	if (endMs !== null) out.push({ from: endMs - h, to: endMs });
	return out;
}

/** Each tenant with a PRIMARY on each node: shared slices, and whole-box hosting. A standby never serves. */
function primariesByTenant(
	doc: DrainDoc,
	hostingDoc: HostingDoc,
	nowMs: number
): Map<string, Set<string>> {
	const out = new Map<string, Set<string>>();
	const add = (tenant: string, node: string): void => {
		if (!out.has(tenant)) out.set(tenant, new Set());
		out.get(tenant)!.add(node);
	};
	for (const [node, recs] of Object.entries(effectiveSlices(hostingDoc, nowMs)))
		for (const r of recs) if (r.role !== 'standby') add(r.tenant, node);
	for (const [node, rec] of Object.entries(doc.nodes))
		if (
			rec.kind === 'hosting' &&
			rec.hosting &&
			rec.hosting.role !== 'standby' &&
			!lapsed(rec, nowMs)
		)
			add(rec.hosting.tenant, node);
	return out;
}

/** Every drain on `node`, current and planned, as the windows its tenant is kept off it. */
function heldWindows(node: string, doc: DrainDoc, nowMs: number): (Window & { what: string })[] {
	const recs: { start: number; rec: DrainRecord }[] = [];
	const cur = doc.nodes[node];
	if (cur && !lapsed(cur, nowMs)) {
		const since = Date.parse(cur.since);
		recs.push({ start: Number.isFinite(since) ? since : nowMs, rec: cur });
	}
	for (const p of doc.planned) {
		if (p.node !== node || lapsed(p, nowMs)) continue;
		const from = Date.parse(p.from);
		recs.push({ start: Number.isFinite(from) ? from : nowMs, rec: p });
	}
	return recs.flatMap(({ start, rec }) => {
		const end = rec.until ? Date.parse(rec.until) : NaN;
		const kind = rec.kind ?? 'maintenance';
		const what = `${kind}${rec.until ? ` until ${rec.until.slice(0, 16)}Z` : ''}`;
		return tenantOutWindows(start, Number.isFinite(end) ? end : null, kind).map((w) => ({
			...w,
			what,
		}));
	});
}

/**
 * What a tenant refusal from `fleet drain` says first, on stderr. An automated
 * cycle (reboot, refresh) that meets it DEFERS: the node is fine, the moment
 * is not, and the next pass tries again. Anything else stays a finding.
 */
export const TENANT_REFUSAL = 'drain: tenant-capacity:';

/**
 * An error's text as the drain wrote it: a string as is, an Error by its
 * message, anything else as JSON, never `[object Object]` (which could not
 * carry the refusal and so would read as some other failure).
 */
function errorText(text: unknown): string {
	if (text == null) return '';
	if (typeof text === 'string') return text;
	if (text instanceof Error) return text.message;
	return JSON.stringify(text) ?? '';
}

/**
 * The refusal's own line when this error text is `fleet drain`'s tenant
 * refusal, without terminal colour; null for any other failure.
 */
export function tenantRefusalLine(text: unknown): string | null {
	// eslint-disable-next-line no-control-regex
	const plain = errorText(text).replace(/\x1b\[[0-9;]*m/g, '');
	const at = plain.indexOf(TENANT_REFUSAL);
	return at < 0 ? null : plain.slice(at).split('\n')[0];
}

/**
 * Would this drain put more of a tenant's primary nodes out at once than
 * {@link TENANT_OUT_MAX}? Counts every drain on the tenant's other nodes,
 * in force or planned, by when the tenant is kept off each one
 * ({@link tenantOutWindows}). Returns why it may not go in, or null.
 *
 * fleet-manager#265: three 20 min leases one minute apart, each one checked
 * alone and each one let through, kept cardtable on hokon for 19 min.
 */
export function tenantCapacityRefusal(
	node: string,
	startMs: number,
	endMs: number | null,
	kind: DrainKind,
	doc: DrainDoc,
	hostingDoc: HostingDoc,
	nowMs: number = Date.now()
): string | null {
	const mine = tenantOutWindows(startMs, endMs, kind)
		.map((w) => ({ from: Math.max(w.from, nowMs), to: w.to }))
		.filter((w) => w.to > w.from);
	if (!mine.length) return null;
	for (const [tenant, nodes] of primariesByTenant(doc, hostingDoc, nowMs)) {
		if (!nodes.has(node)) continue;
		const others = [...nodes]
			.filter((n) => n !== node)
			.sort()
			.map((n) => ({ node: n, windows: heldWindows(n, doc, nowMs) }));
		for (const w of mine) {
			// The count can only rise where a window opens, so those are the moments to look.
			const moments = [
				w.from,
				...others
					.flatMap((o) => o.windows.map((x) => x.from))
					.filter((t) => t > w.from && t < w.to),
			];
			for (const t of moments) {
				const out = others.flatMap((o) => {
					const hit = o.windows.find((x) => x.from <= t && t < x.to);
					return hit ? [`${o.node} (${hit.what})`] : [];
				});
				if (out.length + 1 <= TENANT_OUT_MAX) continue;
				return (
					`${node} serves ${tenant}, and ${out.join(', ')} ${out.length === 1 ? 'is' : 'are'} already out for it ` +
					`at ${new Date(t).toISOString().slice(0, 16)}Z. This would keep ${out.length + 1} of its ${nodes.size} nodes ` +
					`out at once; it may lose ${TENANT_OUT_MAX} at a time (fleet-manager#265).`
				);
			}
		}
	}
	return null;
}

const FILE = 'fleet-drain.json';

/**
 * A drain lives in the STATE directory, not the manifest directory.
 *
 * The distinction is the whole bug. `manifestDir` is a path INSIDE a git
 * checkout, and there are two of those: the operator works in
 * ~/repos/hadoku_site and mgmt-api reads ~/srv/hadoku_site. So `fleet drain`
 * run by a human wrote its file into the operator's checkout and the dispatcher
 * — which resolves the other one — never saw it. Measured 2026-09-04: claw-5
 * had been drained since 21:58Z the previous evening for a DRAM fault, the file
 * existed only under ~/repos, and claw-5 went on serving jobs the entire time.
 * A drain that does not reach the dispatcher is not a soft close, it is a note
 * to nobody.
 *
 * `stateDir` is a single absolute location (~/.hadoku-mgmt) that does not depend
 * on which checkout a command was invoked from, so the CLI writes exactly where
 * the dispatcher reads. It is also where every other fact of this kind already
 * lives — job-history, the runner-health ledger and snapshot — which is the
 * company this one should always have kept.
 *
 * Note this was NOT a deploy deleting the file, the earlier reading of it:
 * `git reset --hard` does not remove untracked files and no deploy path runs
 * `git clean`. It never arrived.
 */
const drainPath = (): string => join(stateDir(), FILE);

/**
 * The pre-2026-09-04 location, read ONLY as a fallback.
 *
 * A drain is a safety fact about a physical machine, so the migration cannot be
 * "start looking in the new place and hope". Any drain an operator set before
 * the move must keep being honoured until something rewrites it, or the upgrade
 * itself would silently un-drain a box somebody is about to open.
 */
const legacyDrainPath = (): string => manifest(FILE);

/**
 * Read the drain set.
 *
 * A MISSING FILE IS AN EMPTY DRAIN, and that is correct: nothing has been taken
 * out of service. An UNREADABLE file is not — it is a question we could not
 * answer, and answering "nothing is drained" would put work back onto a node
 * somebody is holding a screwdriver over. So a parse failure THROWS, and the
 * caller decides; every caller here fails closed.
 */
export function readDrain(nowMs: number = Date.now()): DrainState {
	return effectiveDrains(readDrainDoc(), nowMs);
}

/** The whole file, planned drains and lapsed records included. */
export function readDrainDoc(): DrainDoc {
	// New location wins; the legacy one is honoured until a write moves it.
	const path = [drainPath(), legacyDrainPath()].find((p) => existsSync(p));
	if (!path) return { nodes: {}, planned: [] };
	return parseDrainDoc(readFileSync(path, 'utf8'));
}

export async function writeDrain(nodes: DrainState, planned: PlannedDrain[] = []): Promise<void> {
	const doc = { nodes, planned };
	const path = drainPath();
	// Write-then-rename, fsync'd (F3, `lib/atomic-json.ts`) — this used to write
	// the live path directly (`F3-non-atomic` debt), so a crash mid-write could
	// leave a drain state nothing could parse, on a file whose own reader fails
	// CLOSED on exactly that (see `readDrainDoc`'s comment above).
	await writeFileAtomic(
		path,
		`${JSON.stringify({ $comment: 'Nodes held out of service. `fleet drain` writes this; the dispatcher and the tier ladder both read it. Lives in the state dir, NOT a git checkout — see drain.ts.', ...pruneDrainDoc(doc) }, null, 2)}\n`
	);
	// Exactly one source of truth afterwards. Leaving the legacy file behind
	// would let a stale copy answer for a checkout the reader happens to be in,
	// which is the failure this move exists to end.
	const legacy = legacyDrainPath();
	if (legacy !== path && existsSync(legacy)) rmSync(legacy, { force: true });
}

/** Is this node currently held out of service? */
export function isDraining(node: string, state: DrainState = readDrain()): boolean {
	return Object.prototype.hasOwnProperty.call(state, node);
}

/**
 * Has a draining node actually gone quiet?
 *
 * `busy` is the count of its runners GitHub reports as running a job. Zero is
 * the only value that makes maintenance safe, and it is deliberately taken from
 * the OBSERVED runner census rather than from anything this module wrote.
 *
 * `hasLiveRegistration` (#90) is a SECOND, independent observation: does
 * GitHub's own runner listing still carry a warm or JIT registration for this
 * node, regardless of whether it is currently busy? A warm listener sitting
 * IDLE is exactly as assignable as a busy one — GitHub hands it work directly,
 * without asking the dispatcher — so `busy === 0` on that registration is not
 * evidence of anything safe. claw-5 read `drained` from a busy-process probe
 * alone while `warm-claw-5-hadoku_site` sat there, idle and still live, and
 * went on to serve 23 more jobs.
 *
 *   - `true`: a registration exists. `draining`, never `drained`, whatever
 *     `busy` says.
 *   - `false`: none exists. Falls through to the `busy`-only rule exactly as
 *     before — this is what every caller that cannot check (or does not need
 *     to, because the node has no warm/JIT surface at all) gets by defaulting
 *     the parameter.
 *   - `null`: the registration listing could not be read. Fails the same
 *     direction `busy === null` already does: `unknown`, never `drained`. A
 *     check that could not look must never be read as "nothing is there".
 */
export function drainStatus(
	node: string,
	busy: number | null,
	state: DrainState = readDrain(),
	hasLiveRegistration: boolean | null = false
): 'active' | 'draining' | 'drained' | 'unknown' {
	if (!isDraining(node, state)) return 'active';
	if (hasLiveRegistration === null) return 'unknown';
	if (hasLiveRegistration) return 'draining';
	// null means the census has not looked. That is NOT drained — reporting it
	// as such is how somebody opens a case on a node that is mid-build.
	if (busy === null) return 'unknown';
	return busy > 0 ? 'draining' : 'drained';
}
