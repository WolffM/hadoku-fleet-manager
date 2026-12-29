/**
 * SERVICE-HOST'S WORKLOAD PROOF: a throwaway pm2 tenant, placed, served,
 * restarted and removed by the hosting door's own scripts (2026-12-11).
 *
 * Operator, 2026-12-10: every label gets a canary, and a new claw's bootcamp
 * finishes in 1-2 h. `service-host` routes no CI job, so a GitHub workflow
 * cannot prove it: a job runs as the ci user, which cannot become a tenant,
 * run its pm2 or read the tunnel's config. Its work is a PLACED SERVICE, and the
 * probe (capability-probe.sh) only reads that the tools, the tunnel and the
 * state root are there. On 2026-11-24 claw-8 held a standby slice with no
 * deploy, no dump.pm2 and a tunnel answering 404 (2c950c4): every probe line
 * was ok. The operator chose, on 2026-12-11, a local rehearsal over a public
 * one: nothing in DNS, nothing reachable from outside.
 *
 * WHAT IT DOES, AS ADMIN OVER SSH, IN ORDER:
 *   1. `deployScript` (lib/hosting.mjs), the door's own declare, for a
 *      256 MiB, one-core shared slice: the tenant's system user and 0700 home,
 *      its slice, the pm2 unit its runtime renders, CI's headroom.
 *   2. {@link rehearsalScript}: the app layer's half, the way hadoku_site's
 *      deploy does it (`sudo -n -u <tenant> env HOME=…`, sudo's secure_path):
 *      a node http server started under the tenant's pm2 and saved, answered
 *      on loopback from inside the slice, as the tenant; then the pm2 unit
 *      restarted, which is a `pm2 kill` and a `pm2 resurrect` from the dump,
 *      and answered again; then the running cloudflared's own config, copied
 *      with one rule for {@link REHEARSAL_HOSTNAME} added, asked which service
 *      that name routes to.
 *   3. `removeScript` and `leftoversScript`, the door's own teardown and its
 *      read-back, then the user deleted, since this tenant is no one's.
 *
 * THE TUNNEL IS READ FROM A COPY. The live config is service-tunnels.mjs's to
 * write, and cloudflared rereads it only on a restart, which drops every
 * tenant's connections on the node. So the rehearsal proves that this node's
 * cloudflared, with this node's config and credentials path, routes a name to a
 * loopback port; it does not prove the edge reaches the node (that is the
 * probe's `/ready` and hosting-verify's health probe on a placed service).
 *
 * BESIDE LIVE TENANTS TOO (operator, 2026-12-29). Until then a hosting node was
 * skipped, and only hosting nodes hold the label, so no node ever proved it.
 * The rehearsal's slice goes under the parent slice at the sum the tenants
 * already hold ({@link beside}), so the parent, CI's headroom and every
 * tenant's units stay as they are and there is nothing to put back. Its own
 * 256 MiB is not added to the parent's protection: for under a minute, that is
 * the rehearsal's loss and not a tenant's. {@link preflightProblem} refuses a
 * node whose parent does not hold that sum. The backstop is never lent to a
 * tenant (the door refuses it), so it is never rehearsed.
 */
import { validateHostingRequest } from './hosting-request.mjs';
import { REHEARSAL_TENANT_APP, tenantSpecFrom } from './tenant-registry.mjs';
import { shellQuote } from './hosting.mjs';

/** The tenant's app name (tenant-registry.mjs). Its user is `svccanary-svc`, its slice `hosting-svccanary.slice`. */
export const REHEARSAL_APP = REHEARSAL_TENANT_APP;

/** A loopback port no tenant registers: checked free on the node before anything is placed. */
export const REHEARSAL_PORT = 39187;

/** A name no DNS answers: the rehearsal asks the tunnel's config about it and nothing else does. */
export const REHEARSAL_HOSTNAME = 'svccanary.invalid';

/** The slice declared: the door's floor (parseMemoryMb refuses under 256) and one core. */
export const REHEARSAL_RESOURCES = Object.freeze({ memoryMb: 256, cores: 1 });

/** What the app answers, so a reply from anything else on the port is not mistaken for it. */
export const REHEARSAL_REPLY = 'svccanary ok';

/**
 * The hosting request the rehearsal tenant would have, normalized by the same
 * validator a real tenant's `hosting.json` goes through, so its spec is
 * derived exactly as one is ({@link tenantSpecFrom}). Not registered: the
 * registry is real tenants, and this one exists for under a minute.
 */
export function rehearsalSpec() {
	const { ok, request, problems } = validateHostingRequest({
		app: REHEARSAL_APP,
		kind: 'service',
		slices: { unit: { ...REHEARSAL_RESOURCES }, max: 1 },
		runtime: { manager: 'pm2' },
		network: { ingress: 'none', ports: [REHEARSAL_PORT], egress: [] },
		disk: { stateGb: 1 },
		availability: { noticeMin: 15, stateful: false },
		contact: 'fleet bootcamp --prove',
	});
	if (!ok)
		throw new Error(`the rehearsal's request no longer validates: ${JSON.stringify(problems)}`);
	return tenantSpecFrom(request);
}

/** The app: one loopback listener on `port`, answering {@link REHEARSAL_REPLY}. */
export const appJs = (port = REHEARSAL_PORT) => `const http = require('node:http');
http
	.createServer((_req, res) => res.end('${REHEARSAL_REPLY}\\n'))
	.listen(${port}, '127.0.0.1');
`;

/**
 * The tunnel config's one edit: a rule for `h` to loopback port `p`, first
 * under `ingress:`, in the shape service-tunnels.mjs renders. The rest of the
 * file passes through unchanged.
 */
export const TUNNEL_RULE_AWK =
	'{ print } /^ingress:/ { print "  - hostname: " h; print "    service: http://127.0.0.1:" p }';

/** MiB the node must have free before a rehearsal: its whole slice, twice. */
export const REHEARSAL_FREE_MB = 2 * REHEARSAL_RESOURCES.memoryMb;

/**
 * What the door's scripts are told about the tenants a node already holds:
 * `sharedMb` is `sharedMbOn` for the node, `held` is `hostingsOn`.
 * `nodeMb` leaves the parent slice as it is, `othersMb` makes the teardown
 * leave it and CI's headroom behind.
 */
export function beside(held, sharedMb) {
	const whole = held.find((h) => h.mode === 'whole');
	const othersMb = whole ? whole.memoryMb : sharedMb;
	return { shared: !whole, othersMb, nodeMb: othersMb || REHEARSAL_RESOURCES.memoryMb };
}

/**
 * Why nothing may be placed, from {@link preflightScript}'s answer, or null:
 * `skip` is a node another check owns, otherwise the run could not look.
 */
export function preflightProblem(node, { complete, kv }, held, othersMb) {
	if (!complete) return { why: `${node} did not answer the preflight` };
	if (Number(kv.portBusy) > 0) return { why: `port ${REHEARSAL_PORT} is already bound on ${node}` };
	if (Number(kv.slices) > held.length)
		return {
			skip: true,
			why: `${node} has a hosting slice cgroup that no record names; hosting-verify owns that question`,
		};
	if (othersMb > 0 && Number(kv.parentMb) !== othersMb)
		return {
			why: `${node}'s parent slice protects ${kv.parentMb || 'unknown'} MiB and its records say ${othersMb}; a rehearsal would change it under live tenants`,
		};
	if (!(Number(kv.freeMb) >= REHEARSAL_FREE_MB))
		return {
			why: `${node} has ${kv.freeMb || 'unknown'} MiB available, under the ${REHEARSAL_FREE_MB} a rehearsal needs`,
		};
	return null;
}

/** Before anything is placed: the port, the slice cgroups, the parent's protection and the free memory. */
export function preflightScript() {
	return `PORT=${REHEARSAL_PORT}
echo "parentMb=$(awk '{ print int($1 / 1048576) }' /sys/fs/cgroup/hosting.slice/memory.min 2>/dev/null)"
echo "freeMb=$(awk '/^MemAvailable:/ { print int($2 / 1024) }' /proc/meminfo)"
echo "portBusy=$(ss -ltnH "sport = :$PORT" 2>/dev/null | grep -c . || true)"
echo "slices=$(ls -d /sys/fs/cgroup/hosting.slice/hosting-*.slice 2>/dev/null | grep -vc '/hosting-${REHEARSAL_APP}\\.slice$' || true)"
echo PREFLIGHT-END
`;
}

/**
 * The app layer's half, run as admin after `deployScript`. Every line it
 * prints is `key=value`, then `REHEARSAL-END`; {@link parseRehearsal} reads
 * them and {@link judgeRehearsal} decides. It changes nothing outside the
 * tenant's home but one root-owned temp file, removed before it ends.
 */
export function rehearsalScript(t) {
	const app = Buffer.from(appJs()).toString('base64');
	return `S="sudo -n"
# pm2 starts an app in the directory its CLI ran from, and the unit's ProtectHome hides the admin's home.
cd /
U=${shellQuote(t.user)}
H=${shellQuote(t.home)}
SERVICE=${shellQuote(t.service)}
SLICE=${shellQuote(t.slice)}
PORT=${REHEARSAL_PORT}
NAME=${shellQuote(REHEARSAL_HOSTNAME)}
WANT=${shellQuote(REHEARSAL_REPLY)}
RULE=${shellQuote(TUNNEL_RULE_AWK)}
# The app layer's own shape: sudo hands the tenant secure_path, and PM2_HOME is the unit's.
as_tenant() { $S -u "$U" env HOME="$H" PM2_HOME="$H/.pm2" "$@"; }
answers() {
	for _ in $(seq 1 40); do
		[ "$(curl -s -m 2 "http://127.0.0.1:$PORT/" 2>/dev/null)" = "$WANT" ] && { echo yes; return; }
		sleep 0.5
	done
	echo no
}
printf '%s' '${app}' | base64 -d | $S install -m 0600 -o "$U" -g "$U" /dev/stdin "$H/server.js"
echo "unit=$(systemctl is-active "$SERVICE" 2>/dev/null)"
as_tenant pm2 start "$H/server.js" --name ${shellQuote(REHEARSAL_APP)} >/dev/null 2>&1 && echo started=yes || echo started=no
as_tenant pm2 save >/dev/null 2>&1 && echo saved=yes || echo saved=no
echo "served=$(answers)"
# The listener: whose it is and where it runs, from /proc, never from pm2's word.
pid=$($S ss -ltnpH "sport = :$PORT" 2>/dev/null | sed -n 's/.*pid=\\([0-9]*\\).*/\\1/p' | head -n1)
echo "listenerUser=$([ -n "$pid" ] && $S stat -c %U "/proc/$pid" 2>/dev/null)"
echo "listenerInSlice=$([ -n "$pid" ] && $S grep -q "/$SLICE/" "/proc/$pid/cgroup" 2>/dev/null && echo yes || echo no)"
# A restart is a pm2 kill and a resurrect: the app must come back from the dump alone.
$S systemctl restart "$SERVICE" >/dev/null 2>&1 && echo restarted=yes || echo restarted=no
echo "resurrected=$(answers)"
# The running cloudflared's config, copied with one rule for a name no DNS answers.
cfg=$(ps -eo comm=,args= 2>/dev/null | awk '$1 == "cloudflared" { for (i = 2; i < NF; i++) if ($i == "--config") { print $(i + 1); exit } }')
cfg=\${cfg:-/etc/cloudflared/config.yml}
echo "tunnel=$($S sed -n 's/^tunnel:[[:space:]]*\\([A-Za-z0-9-]*\\).*/\\1/p' "$cfg" 2>/dev/null | head -n1)"
tmp=$($S mktemp /tmp/svccanary-cfd.XXXXXX 2>/dev/null)
if [ -n "$tmp" ]; then
	$S sh -c 'awk -v h="$1" -v p="$2" "$3" "$4" >"$5"' sh "$NAME" "$PORT" "$RULE" "$cfg" "$tmp"
	echo "route=$($S cloudflared tunnel --config "$tmp" ingress rule "https://$NAME" 2>/dev/null | awk '$1 == "service:" { print $2; exit }')"
	$S rm -f "$tmp"
else
	echo route=
fi
echo REHEARSAL-END
`;
}

/** The rehearsal tenant's user and group, gone: the door keeps a removed tenant's user, this tenant is no one's. */
export function forgetUserScript(t) {
	return `U=${shellQuote(t.user)}
if id -u "$U" >/dev/null 2>&1; then sudo -n userdel "$U" >/dev/null 2>&1 || echo "LEFT user $U"; fi
getent group "$U" >/dev/null 2>&1 && { sudo -n groupdel "$U" >/dev/null 2>&1 || echo "LEFT group $U"; }
echo FORGET-END
`;
}

/** `key=value` lines up to an end marker → `{ complete, kv }`. */
export function parseKv(stdout, end) {
	const text = String(stdout ?? '');
	const kv = {};
	for (const line of text.split('\n')) {
		const i = line.indexOf('=');
		if (i > 0 && /^[A-Za-z]+$/.test(line.slice(0, i)))
			kv[line.slice(0, i)] = line.slice(i + 1).trim();
	}
	return { complete: text.includes(end), kv };
}

export const parseRehearsal = (stdout) => parseKv(stdout, 'REHEARSAL-END');

/**
 * What the rehearsal showed, as findings: an empty list is a pass. Each names
 * the step a real placement would have failed at.
 */
export function judgeRehearsal(t, { complete, kv }) {
	if (!complete) return [`the rehearsal did not run to its end: ${JSON.stringify(kv)}`];
	const f = [];
	const want = `http://127.0.0.1:${REHEARSAL_PORT}`;
	if (kv.unit !== 'active')
		f.push(`the tenant's pm2 unit ${t.service} is ${kv.unit || 'unknown'}, not active`);
	if (kv.started !== 'yes') f.push(`pm2 as ${t.user} could not start the app`);
	if (kv.saved !== 'yes') f.push(`pm2 as ${t.user} could not save its dump`);
	if (kv.served !== 'yes') f.push(`the app never answered on 127.0.0.1:${REHEARSAL_PORT}`);
	if (kv.listenerUser !== t.user)
		f.push(`the listener runs as ${kv.listenerUser || 'nobody found'}, not ${t.user}`);
	if (kv.listenerInSlice !== 'yes') f.push(`the listener is not in ${t.slice}`);
	if (kv.restarted !== 'yes') f.push(`${t.service} did not restart`);
	if (kv.resurrected !== 'yes') f.push('after a restart the app did not come back from its dump');
	if (!kv.tunnel) f.push("no tunnel ID in the running cloudflared's config");
	if (kv.route !== want)
		f.push(
			`the tunnel's config routes ${REHEARSAL_HOSTNAME} to ${kv.route || 'nothing'}, not ${want}`
		);
	return f;
}

/** The evidence line a pass prints, the one `nodeProof.evidence` matches. */
export const evidenceLine = (node, tunnel, seconds) =>
	`SERVICE-HOST-CANARY ok host=${node} tunnel=${tunnel} route=ok resurrect=ok seconds=${seconds}`;
