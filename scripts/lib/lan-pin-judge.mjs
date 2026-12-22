/**
 * lan-pin — will a node keep its LAN address through the next power cut?
 *
 * THE INCIDENT THIS EXISTS FOR (2026-11-30). The house lost power. The ISP
 * gateway came back with its "Wireless Controller" re-enabled, which merged the
 * 5 GHz SSID into the 2.4 GHz one, and with every manual DHCP reservation gone.
 * The garage bridge could not find its uplink SSID and, for the 17 minutes it
 * had none, answered DHCP itself from its factory router subnet. Every wired
 * claw asked to rebind its old address, took the bridge's NAK ("wrong
 * network"), and leased a factory-subnet address instead. hokon reaches every
 * node by the LAN IP pinned in `~/.ssh/config`, so the whole wired fleet was
 * unreachable for ~35 minutes while healthy. The same bridge did it for ~50 s
 * on 2026-10-29.
 *
 * TWO LINES WOULD HAVE KEPT EVERY ADDRESS. The bridge's NAK is what threw the
 * old lease away; a client that ignores that server keeps rebinding its own
 * address until the real gateway answers, and the gateway granted a requested
 * address with its reservations wiped (claw-1 at 16:00:46). So, per node:
 *
 *   dhcpcd  `blacklist <cidr>` for every manifest `lan.denyDhcpServers` entry,
 *           and `request <lan.ip>` on `lan.iface` for a node whose lease file
 *           is lost. Appended as ONE managed block, kept LAST, because an
 *           `interface` line scopes every line after it.
 *   NM      `ipv4.dhcp-reject-servers` on the connection holding `lan.iface`.
 *           NM has no "request this address"; its internal client asks for its
 *           saved lease, which is what claw-1 did.
 *
 * A DENYLIST, NEVER AN ALLOWLIST. Allowing only the gateway would strand every
 * claw the day the ISP swaps it — no address at all, so not even Tailscale. A
 * denylist of the one known-bad server cannot cost a lease from anything else.
 *
 * WHAT IS OBSERVED AND WHAT IS ONLY READ. The deny rule cannot be EXECUTED
 * without a rogue server, so its facet reads the config the client will load:
 * that half is a declaration. Two facets are observed state, and they are the
 * ones that page: a DHCP client is RUNNING on the interface (dhcpcd answers
 * `-U` from its live socket; NM reports the device connected), and the lease
 * it holds did not come from a denied server. The first one exists because on
 * 11-30 a hand recovery left five claws with no client at all — addresses held
 * only by `persistent` — and nothing in the fleet could see it.
 *
 * The deny ranges live in the manifest, not here: this repo is public, and the
 * leak guard refuses a private /24.
 *
 * THIS FILE READS; `lan-pin.mjs` beside it WRITES. The probe, its parser and
 * the judgement are what a node's DHCP client reports, so they sit in the
 * access layer where the nightly preflight (observation) and the onboarding
 * chain can read them too; only the repair script stays with the lifecycle
 * converger that runs it.
 *
 * COMING BACK, NOT JUST KEEPING THE ADDRESS (2026-12-21). The dhcpcd block
 * also carries `noipv4ll`: with no DHCP answer dhcpcd otherwise invents a
 * 169.254/16 address, which turns tailscaled's fast "network unreachable" into
 * a login that can hang for good (claw-9 that night). And every node lan-pin
 * writes gets the tailscale watchdog, the backstop for any other stall; it and
 * its incident are `tailscale-watchdog.mjs`. Its facet is drift like the
 * block's, so the nightly preflight reports a node without it.
 *
 * Pure: the I/O lives in `scripts/lan-pin.mjs` and `scripts/check-fleet-preflight.mjs`.
 */
import { judgeWatchdog, watchdogProbeLines } from './tailscale-watchdog.mjs';

export const DHCPCD_CONF = '/etc/dhcpcd.conf';
export const BLOCK_BEGIN = '# BEGIN fleet lan-pin';
export const BLOCK_END = '# END fleet lan-pin';
const PROBE_BEGIN = 'BEGIN lan-pin';
const PROBE_END = 'END lan-pin';

const IFACE = /^[A-Za-z0-9_.-]{1,15}$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function octets(ip) {
	const m = IPV4.exec(ip);
	if (!m) return null;
	const o = m.slice(1, 5).map(Number);
	return o.every((n) => n <= 255) ? o : null;
}

function parseCidr(s) {
	const [ip, len = '32'] = String(s).split('/');
	const o = octets(ip);
	const bits = Number(len);
	if (!o || !/^\d{1,2}$/.test(len) || bits > 32) return null;
	return { base: ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0, bits };
}

/** Is `ip` inside `cidr`? False for anything unparseable. */
export function inCidr(ip, cidr) {
	const o = octets(ip);
	const c = parseCidr(cidr);
	if (!o || !c) return false;
	const n = ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
	const mask = c.bits === 0 ? 0 : (0xffffffff << (32 - c.bits)) >>> 0;
	return (n & mask) === (c.base & mask);
}

/**
 * The manifest's deny list, validated. Absent or malformed THROWS: a run with
 * nothing to deny would write a block that protects against nothing and then
 * report every node converged.
 */
export function denyList(manifest) {
	const list = manifest?.lan?.denyDhcpServers;
	if (!Array.isArray(list) || !list.length) {
		throw new Error(
			'the manifest declares no lan.denyDhcpServers, so there is nothing to pin against — ' +
				'add the bridge factory subnet there (see scripts/lib/lan-pin-judge.mjs)'
		);
	}
	for (const c of list) {
		if (typeof c !== 'string' || !parseCidr(c)) {
			throw new Error(
				`lan.denyDhcpServers entry ${JSON.stringify(c)} is not an IPv4 address or CIDR`
			);
		}
	}
	return list;
}

/** The node's `lan` record, or the reason it cannot be pinned. */
export function lanTarget(name, machine) {
	const lan = machine?.lan;
	if (!lan)
		return {
			error: `${name} has no machines[].lan record (preflight's finding)`,
			unrecorded: true,
		};
	if (!octets(lan.ip ?? ''))
		return { error: `${name}'s lan.ip ${JSON.stringify(lan.ip)} is not an IPv4 address` };
	if (!IFACE.test(lan.iface ?? '')) {
		return { error: `${name}'s lan.iface ${JSON.stringify(lan.iface)} is not an interface name` };
	}
	return { ip: lan.ip, iface: lan.iface };
}

/** The managed dhcpcd block, newline-terminated, no leading blank line (so a rewrite never grows). */
export function renderDhcpcdBlock({ iface, ip }, deny) {
	return [
		`${BLOCK_BEGIN} — written by \`fleet lan-pin --confirm\` from the fleet manifest.`,
		'# Edit machines[].lan / lan.denyDhcpServers there; the next run rewrites this block.',
		'# Keep it LAST: `interface` scopes every line after it to that interface.',
		...deny.map((c) => `blacklist ${c}`),
		'# No 169.254 fallback: a link-local address hangs a tailscale login instead of failing it.',
		'noipv4ll',
		`interface ${iface}`,
		`request ${ip}`,
		BLOCK_END,
		'',
	].join('\n');
}

/**
 * The node half of the check. Read-only. Prints the LIVE client's answer, never
 * a unit file: dhcpcd's `-U` speaks to the running daemon's socket and says
 * "dhcpcd is not running" when there is none.
 */
export function probeScript(iface) {
	if (!IFACE.test(iface)) throw new Error(`refusing to probe interface ${JSON.stringify(iface)}`);
	return `set -u
IF='${iface}'
echo "${PROBE_BEGIN}"
echo "ADDR $(ip -4 -o addr show dev "$IF" scope global 2>/dev/null | awk '{print $4}' | head -n 1)"
st=$(nmcli -g GENERAL.STATE dev show "$IF" 2>/dev/null | cut -d' ' -f1)
if [ "$st" = 100 ]; then
	con=$(nmcli -g GENERAL.CONNECTION dev show "$IF" 2>/dev/null)
	echo "CLIENT nm"
	echo "NM-CONNECTION $con"
	echo "NM-REJECT $(nmcli -g ipv4.dhcp-reject-servers con show "$con" 2>/dev/null)"
	echo "SERVER $(nmcli -g DHCP4.OPTION dev show "$IF" 2>/dev/null | tr '|' '\\n' | sed -n 's/^ *dhcp_server_identifier = \\([0-9.]*\\).*/\\1/p' | head -n 1)"
else
	lease=$(sudo -n /usr/sbin/dhcpcd -U -4 "$IF" 2>&1)
	if printf '%s\\n' "$lease" | grep -q '^ip_address='; then
		echo "CLIENT dhcpcd"
		echo "SERVER $(printf '%s\\n' "$lease" | sed -n 's/^dhcp_server_identifier=//p' | head -n 1)"
	else
		echo "CLIENT none"
		echo "CLIENT-WHY $(printf '%s' "$lease" | tail -n 1)"
	fi
	if [ -r ${DHCPCD_CONF} ]; then echo "CONF-B64 $(base64 -w0 ${DHCPCD_CONF})"; else echo "CONF-B64 UNREADABLE"; fi
fi
${watchdogProbeLines()}echo "${PROBE_END}"
`;
}

/** The probe's answer, or `{ ok: false, error }`. Cut off before its end marker is "could not look". */
export function parseProbe(text) {
	const lines = String(text ?? '').split('\n');
	if (!lines.some((l) => l.trim() === PROBE_END)) {
		const tail = String(text ?? '')
			.trim()
			.split('\n')
			.slice(-2)
			.join(' | ')
			.slice(0, 200);
		return {
			ok: false,
			error: `probe output ended before its end marker: ${tail || '(no output)'}`,
		};
	}
	const rest = (tag) => {
		const l = lines.find((x) => x === tag || x.startsWith(`${tag} `));
		return l === undefined ? null : l.slice(tag.length + 1).trim();
	};
	const client = rest('CLIENT');
	if (!['nm', 'dhcpcd', 'none'].includes(client)) {
		return { ok: false, error: `probe named no DHCP client (${client ?? 'nothing'})` };
	}
	const wd = rest('TSWD');
	const out = {
		ok: true,
		client,
		addr: rest('ADDR')?.split('/')[0] || null,
		server: rest('SERVER') || null,
		watchdog: wd ? { hash: wd, timer: rest('TSWD-TIMER') ?? '' } : null,
	};
	if (client === 'none') out.clientWhy = rest('CLIENT-WHY') || null;
	if (client === 'nm') {
		out.connection = rest('NM-CONNECTION') || null;
		out.reject = (rest('NM-REJECT') ?? '').split(/[,\s]+/).filter(Boolean);
	} else {
		const b64 = rest('CONF-B64');
		if (b64 === null || b64 === 'UNREADABLE') {
			return { ok: false, error: `${DHCPCD_CONF} could not be read` };
		}
		out.conf = Buffer.from(b64, 'base64').toString('utf8');
	}
	return out;
}

/**
 * Where the managed block sits in a dhcpcd.conf: its text, how many
 * `interface` stanzas open before it (which would capture its global
 * `blacklist`), and whether anything but comments follows it.
 */
export function locateBlock(conf) {
	const lines = String(conf).split('\n');
	const begin = lines.findIndex((l) => l.startsWith(BLOCK_BEGIN));
	const end = lines.findIndex((l, i) => i > begin && begin >= 0 && l.startsWith(BLOCK_END));
	const before = begin >= 0 ? lines.slice(0, begin) : lines;
	const stanzasBefore = before.filter((l) => /^\s*(interface|ssid|profile)\s/.test(l)).length;
	if (begin < 0 || end < 0) return { block: null, stanzasBefore, trailing: false };
	return {
		block: `${lines.slice(begin, end + 1).join('\n')}\n`,
		stanzasBefore,
		trailing: lines.slice(end + 1).some((l) => l.trim() && !l.trim().startsWith('#')),
	};
}

/**
 * What is wrong, split by what fixes it. `drift` is what `--confirm` writes;
 * `findings` it cannot fix and names the hand step for. Both empty: the node
 * keeps its address through a gateway reset and a rogue bridge, and comes back
 * onto the tailnet after one. `repair` says which half of the write a drift
 * needs, so a node missing only the watchdog does not have its DHCP client
 * reloaded.
 */
export function judgeProbe(p, target, deny) {
	const { drift, findings } = judgeDhcp(p, target, deny);
	const watchdog = judgeWatchdog(p.watchdog);
	return {
		drift: [...drift, ...watchdog],
		findings,
		repair: { dhcp: drift.length > 0, watchdog: watchdog.length > 0 },
	};
}

function judgeDhcp(p, target, deny) {
	const drift = [];
	const findings = [];
	if (p.client === 'none') {
		findings.push(
			`no DHCP client is running on ${target.iface} (${p.clientWhy ?? 'no answer'}): the address is held ` +
				'by nothing and will not be renewed — on a dhcpcd box start it as ifupdown does, ' +
				`\`sudo systemd-run --unit=dhcpcd-${target.iface} -p Type=forking ` +
				`-p PIDFile=/run/dhcpcd/${target.iface}.pid /usr/sbin/dhcpcd ${target.iface}\`, or reboot`
		);
	}
	const badServer = p.server && deny.find((c) => inCidr(p.server, c));
	if (badServer) {
		findings.push(
			`${target.iface} holds a lease from ${p.server}, inside denied ${badServer}: the 11-30 shape — ` +
				'it will not renew onto the gateway until the lease expires'
		);
	}
	if (p.client === 'nm') {
		const missing = deny.filter((c) => !p.reject.includes(c));
		if (missing.length) {
			drift.push(
				`NetworkManager connection "${p.connection}" does not reject DHCP from ${missing.join(', ')}`
			);
		}
	} else {
		const where = locateBlock(p.conf);
		const want = renderDhcpcdBlock(target, deny);
		if (where.stanzasBefore) {
			findings.push(
				`${DHCPCD_CONF} opens ${where.stanzasBefore} interface/ssid/profile stanza(s) before the managed ` +
					'block, so a global blacklist cannot be placed — merge it by hand'
			);
		} else if (where.block !== want || where.trailing) {
			drift.push(
				where.block === null
					? `${DHCPCD_CONF} has no managed block (no blacklist, no request ${target.ip})`
					: where.trailing
						? `${DHCPCD_CONF} has settings after the managed block, inside its \`interface ${target.iface}\``
						: `${DHCPCD_CONF}'s managed block differs from the manifest`
			);
		}
	}
	return { drift, findings };
}
