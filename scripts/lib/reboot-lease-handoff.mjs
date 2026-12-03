/**
 * A CLAW HANDS OFF ITS FENCED LEASES BEFORE THE REBOOT CYCLE TAKES IT DOWN
 * (fleet-manager#204).
 *
 * archive-bot, watchparty and pygmalion each run on two claws behind a data
 * lease (hadoku_site deploy-config `fence: data-lease`): one copy holds the
 * lease and serves, the other waits. The cycle's service-host gate reads the
 * node's pm2 AS ADMIN, and these services run under their own users' pm2
 * (`<svc>-svc`, its own PM2_HOME), so a lease holder read as a plain CI node
 * and was rebooted mid-lease. From 11-06 to 12-03 the site's lease follower
 * paged 23 "claw-N cannot be read … DNS → claw-M" failovers. 10 of them came
 * 0.5–1.7 min before that same claw's "rebooted by the fleet's reboot cycle"
 * row (11-09 ×2, 11-10, 11-14 ×3, 11-23, 11-24 ×3). Each was the service
 * unserved for the takeover, with nobody having planned the move.
 *
 * mgmt-api already has the planned move: `POST /api/placement/<pm2>/switchover`
 * (hadoku_site `deploy/lease-follower.ts#switchover`, loopback-admitted). It
 * stops the holder only once the other copy is waiting, waits for it to go
 * active, repoints DNS, and restarts the old copy as the standby. After it,
 * the reboot leaves only a STANDBY unreadable, which the follower holds for
 * five minutes rather than paging.
 *
 * The role is read the follower's way: each fenced service's own `health.url`
 * (a loopback URL), fetched ON the node. A refused connection means the
 * service does not run there. Any other answer that is neither `active` nor
 * a waiting state is "could not tell", and the reboot waits. A move that
 * cannot be made, or a node that still holds the lease after it, also defers
 * the reboot. That is the same outcome as before this file existed, minus the
 * reboot.
 */

/** hadoku_site `deploy/health-check.ts#LEASE_WAITING`: the states of a copy that waits. */
export const LEASE_WAITING = ['standby', 'starting', 'reconciling'];

/** How long the switchover call may take: its own budget is 90 s per wait, twice, plus a stop and a start. */
export const SWITCHOVER_TIMEOUT_MS = 5 * 60_000;

/**
 * Every fenced service with a standby, from deploy-config.json's parsed body:
 * `{ name, pm2Service, healthUrl }`. A fenced service with no health URL is
 * listed with `healthUrl: null`, so the caller can refuse rather than skip it.
 */
export function fencedServices(deployConfig) {
	return (deployConfig?.services ?? [])
		.filter((s) => s && s.fence === 'data-lease' && s.standby)
		.map((s) => ({
			name: s.name,
			pm2Service: s.pm2Service ?? s.name,
			healthUrl: typeof s.health?.url === 'string' ? s.health.url : null,
		}));
}

const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/**
 * The script run on the node: one block per service, its curl exit status
 * and HTTP code on the ROLE line, then the body. curl exit 7 is "connection
 * refused": nothing listens there.
 */
export function leaseRoleScript(services) {
	return services
		.map(
			(s, i) =>
				`body=$(curl -sS -m 5 -w '\\n%{http_code}' ${sq(s.healthUrl)} 2>/dev/null); rc=$?\n` +
				`printf 'ROLE %s %s %s\\n' ${i} "$rc" "$(printf '%s' "$body" | tail -n1)"\n` +
				`printf '%s\\n' "$body" | sed '$d' | tr -d '\\n'; printf '\\nEND %s\\n' ${i}`
		)
		.join('\n');
}

/**
 * hadoku_site `leaseRole(status, body)`, for one service's answer:
 * `{ role: 'active'|'waiting', state }`, `{ role: 'absent' }` when nothing
 * listens, or `{ fault }`.
 */
export function leaseRoleOf(curlExit, status, bodyText) {
	if (curlExit === 7) return { role: 'absent' };
	if (curlExit !== 0) return { fault: `curl exited ${curlExit}` };
	let b = null;
	try {
		b = JSON.parse(bodyText);
	} catch {
		return { fault: `HTTP ${status}, body not JSON` };
	}
	const obj = (v) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v : null);
	if (status === 200) {
		const state = obj(obj(b)?.central)?.state;
		if (obj(b)?.status === 'ok' && state === 'active') return { role: 'active', state };
		return { fault: `200 without an active lease (${bodyText.slice(0, 120)})` };
	}
	if (status === 503) {
		const state = obj(obj(obj(b)?.detail)?.central)?.state;
		if (typeof state === 'string' && LEASE_WAITING.includes(state))
			return { role: 'waiting', state };
		return { fault: `503 ${bodyText.slice(0, 120)}` };
	}
	return { fault: `HTTP ${status}` };
}

/** Parse {@link leaseRoleScript}'s output into one role per service, in order. */
export function parseLeaseRoles(out, services) {
	return services.map((s, i) => {
		const m = new RegExp(`^ROLE ${i} (\\d+) (\\d*)\\n([\\s\\S]*?)\\nEND ${i}$`, 'm').exec(out);
		if (!m) return { service: s, role: { fault: 'no answer in the probe output' } };
		return { service: s, role: leaseRoleOf(Number(m[1]), Number(m[2]), m[3]) };
	});
}

/**
 * Move every fenced lease `node` holds to its standby. Resolves
 * `{ ok: true, moved: [{ service, to, mode, ms }] }`, or `{ ok: false, reason }`
 * when the reboot must wait.
 *
 * `deps`: `services` (from {@link fencedServices}), `readRoles(node, services)`
 * → the {@link parseLeaseRoles} rows or `{ error }`, `switchover(pm2Service)`
 * → `{ ok, body } | { ok: false, reason }`, `log(line)`.
 */
export async function handOffLeases(node, deps) {
	const services = deps.services;
	if (!services.length) return { ok: true, moved: [] };
	const unprobed = services.filter((s) => !s.healthUrl);
	if (unprobed.length)
		return {
			ok: false,
			reason: `deploy-config names no health.url for ${unprobed.map((s) => s.name).join(', ')}, so whether ${node} holds its lease cannot be read`,
		};
	const read = async () => {
		const rows = await deps.readRoles(node, services);
		if (!Array.isArray(rows)) return { error: rows?.error ?? 'no answer' };
		const faults = rows.filter((r) => 'fault' in r.role);
		if (faults.length)
			return {
				error: faults.map((r) => `${r.service.name}: ${r.role.fault}`).join('; '),
			};
		return { held: rows.filter((r) => r.role.role === 'active').map((r) => r.service) };
	};
	const first = await read();
	if (first.error)
		return { ok: false, reason: `could not tell which leases ${node} holds (${first.error})` };
	const moved = [];
	for (const s of first.held) {
		deps.log(`   ${node} holds ${s.name}'s lease: switching it over before the reboot`);
		const r = await deps.switchover(s.pm2Service);
		if (!r.ok) return { ok: false, reason: `${s.name}'s switchover failed: ${r.reason}` };
		const b = r.body ?? {};
		moved.push({
			service: s.name,
			from: b.from ?? null,
			to: b.to ?? null,
			mode: b.mode ?? null,
			ms: b.stoppedToDnsMs ?? null,
		});
	}
	if (!moved.length) return { ok: true, moved };
	// Positive evidence only: the node must now be standing by on every one.
	const after = await read();
	if (after.error)
		return { ok: false, reason: `could not confirm ${node} let its leases go (${after.error})` };
	if (after.held.length)
		return {
			ok: false,
			reason: `${node} still holds ${after.held.map((s) => s.name).join(', ')}'s lease after the switchover`,
		};
	return { ok: true, moved };
}

/** The live `switchover`: mgmt-api on loopback, which admits it without a key. */
export function liveSwitchover({
	base = (process.env.MGMT_API_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, ''),
	fetchImpl = fetch,
} = {}) {
	return async (pm2Service) => {
		const url = `${base}/api/placement/${encodeURIComponent(pm2Service)}/switchover`;
		let res;
		try {
			res = await fetchImpl(url, {
				method: 'POST',
				signal: AbortSignal.timeout(SWITCHOVER_TIMEOUT_MS),
			});
		} catch (err) {
			return { ok: false, reason: `${url} unreachable (${err.message})` };
		}
		let body = null;
		try {
			body = await res.json();
		} catch (err) {
			return { ok: false, reason: `${url} answered HTTP ${res.status}, not JSON (${err.message})` };
		}
		if (!res.ok || body?.success !== true)
			return { ok: false, reason: `HTTP ${res.status}: ${body?.error ?? 'no error given'}` };
		return { ok: true, body };
	};
}
