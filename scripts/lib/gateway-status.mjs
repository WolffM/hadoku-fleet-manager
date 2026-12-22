/**
 * The ISP gateway's two settings the garage bridge depends on, read from the
 * status pages it serves WITHOUT a login.
 *
 * WHY. On 2026-11-30 a power cut brought the gateway back with its "Wireless
 * Controller" re-enabled. That merges both bands under one SSID, so the 5 GHz
 * name the bridge joins vanished, the bridge fell back to serving DHCP from its
 * factory subnet, and the wired fleet went dark (`lan-pin-judge.mjs` has the
 * whole incident). The setting stays wrong after the power comes back, so a
 * nightly read catches it the morning after rather than at the next outage.
 *
 * WHAT IS OBSERVED. Not the Wireless Controller toggle itself: that page needs
 * the admin password, which nothing here holds. What the gateway REPORTS is the
 * consequence the bridge feels: whether an enabled radio broadcasts the bridge's
 * SSID (`/cgi-bin/wirestat.ha`), and whether the gateway sees the bridge at all
 * (`/cgi-bin/devices.ha`). Both are the gateway's own live state, never a
 * record of ours.
 *
 * EVERY NODE'S ADDRESS, FROM THE GATEWAY'S SIDE. The same device list says
 * where each node actually is. That is the one read that still works when a
 * node's address moved: ssh by name goes to the old address, so the node's own
 * lan checks cannot run, and on 2026-11-30 the fleet read five healthy claws as
 * dead until someone opened this page by hand ("claw-5 is at .167").
 *
 * The address, SSID and MACs come from the manifest (`lan`, and each
 * `machines[].lan`): this repo is public, and its leak guard refuses all three.
 *
 * Pure: the fetch lives in `scripts/check-fleet-preflight.mjs`.
 */

const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

export const GATEWAY_PAGES = { radios: '/cgi-bin/wirestat.ha', devices: '/cgi-bin/devices.ha' };

/**
 * `{gateway, bridge: {ssid, mac, ip?}, nodes: {[node]: {mac, ip}}}` from
 * `manifest.lan` and each `machines[].lan`, or `{error}` naming what is
 * missing. A missing block is an error, not a pass: a gateway nobody declared
 * is one nobody is watching. A node without a usable lan record is left out of
 * `nodes`; preflight's lan-reservation finding already names it.
 */
export function gatewayConfig(manifest) {
	const lan = manifest?.lan ?? {};
	const gateway = lan.gateway;
	const bridge = lan.bridge ?? {};
	const missing = [];
	if (typeof gateway !== 'string' || !IPV4.test(gateway)) missing.push('lan.gateway (an IPv4)');
	if (typeof bridge.ssid !== 'string' || !bridge.ssid) missing.push('lan.bridge.ssid');
	if (typeof bridge.mac !== 'string' || !MAC.test(bridge.mac)) missing.push('lan.bridge.mac');
	if (bridge.ip !== undefined && !(typeof bridge.ip === 'string' && IPV4.test(bridge.ip)))
		missing.push('lan.bridge.ip (an IPv4, or absent)');
	if (bridge.band !== undefined && !['2G', '5G'].includes(bridge.band))
		missing.push('lan.bridge.band ("2G" or "5G", or absent)');
	if (missing.length)
		return {
			error: `the manifest does not declare ${missing.join(', ')}, so the gateway cannot be checked`,
		};
	const nodes = {};
	for (const [node, m] of Object.entries(manifest?.machines ?? {})) {
		const rec = m?.lan;
		if (typeof rec?.mac === 'string' && MAC.test(rec.mac) && IPV4.test(rec?.ip ?? ''))
			nodes[node] = { mac: rec.mac.toLowerCase(), ip: rec.ip };
	}
	return {
		gateway,
		bridge: {
			ssid: bridge.ssid,
			mac: bridge.mac.toLowerCase(),
			ip: bridge.ip ?? null,
			band: bridge.band ?? null,
		},
		nodes,
	};
}

const unescape = (s) =>
	s
		.replaceAll('&nbsp;', ' ')
		.replaceAll('&amp;', '&')
		.replaceAll('&lt;', '<')
		.replaceAll('&gt;', '>')
		.trim();

/**
 * The radio rows of `wirestat.ha`: `[{band: '2G'|'5G', enabled, ssid}]`. Each
 * reads `Wireless5G: <Enabled|Disabled>` then, in the same table row,
 * `SSID: <name>`. With the Wireless Controller ON the 5 GHz row carries no
 * SSID cell at all, only `Wifi EasyMesh: Enabled` (read off the gateway on
 * 2026-12-21): the controller broadcasts the 2.4 GHz name on both bands (a
 * scan that night saw it on 5 GHz channel 100), so that row is returned with
 * the 2G name and `mesh: true`. Each row is read only up to its own `</tr>`,
 * never into the page below it.
 */
export function parseRadios(html) {
	const s = String(html);
	const head = /Wireless(2G|5G):<\/span>(?:&nbsp;|\s)*<span[^>]*>([^<]*)<\/span>/g;
	const rows = [...s.matchAll(head)].map((m) => {
		const rest = s.slice(m.index + m[0].length);
		const close = rest.indexOf('</tr>');
		const cell = close < 0 ? rest : rest.slice(0, close);
		const ssid = /SSID:<\/span>(?:&nbsp;|\s)*<span[^>]*>([^<]*)<\/span>/.exec(cell);
		return {
			band: m[1],
			enabled: /^enabled$/i.test(unescape(m[2])),
			ssid: ssid ? unescape(ssid[1]) : null,
			mesh: !ssid && /EasyMesh(?:&trade;)?:\s*<\/span>\s*<span[^>]*>\s*Enabled/i.test(cell),
		};
	});
	const named = rows.find((r) => r.band === '2G' && r.ssid);
	return rows.flatMap(({ mesh, ...r }) => {
		if (r.ssid !== null) return [r];
		return mesh && named ? [{ ...r, ssid: named.ssid, mesh: true }] : [];
	});
}

/**
 * The device list of `devices.ha`: `[{name, mac, ip, status}]`. Read as text
 * lines with the tags stripped; an entry is its name, then its MAC, then (a few
 * lines on) its IPv4 and `Status:` followed by `Active`/`Offline`. The
 * Ethernet/Wireless label is not read: everything behind the bridge is
 * reported as wireless.
 */
export function parseDevices(html) {
	const lines = String(html)
		.replace(/<script[\s\S]*?<\/script>/gi, '')
		.replace(/<[^>]*>/g, '\n')
		.split('\n')
		.map(unescape)
		.filter(Boolean);
	const out = [];
	for (let i = 0; i < lines.length; i++) {
		if (!MAC.test(lines[i])) continue;
		const entry = {
			name: lines[i - 1] ?? null,
			mac: lines[i].toLowerCase(),
			ip: null,
			status: null,
		};
		for (let j = i + 1; j < Math.min(lines.length, i + 12) && !MAC.test(lines[j]); j++) {
			if (!entry.ip && IPV4.test(lines[j])) entry.ip = lines[j];
			if (lines[j] === 'Status:' && lines[j + 1]) {
				entry.status = lines[j + 1];
				break;
			}
		}
		out.push(entry);
	}
	return out;
}

// The gateway wipes its manual reservations on every reset, so the remedy is
// the node asking for its own address again, not re-entering the table: since
// 2026-12-21 the fleet keeps no reservations and every claw came back at its
// recorded address after that night's reset on lan-pin's request alone.
const RESTORE =
	'Run `fleet lan-pin --confirm`, which makes the node request its recorded address, ' +
	'then renew the lease on the node';

/**
 * Each node whose address the gateway contradicts: `[{node, status, why}]`.
 *
 * Two shapes, both read off the gateway's ACTIVE entries only:
 *   - the node's MAC is active at another address. ssh by name reaches the
 *     recorded one, so the node reads as down while it is up;
 *   - another device is active at the node's recorded address. ssh by name
 *     reaches the wrong box (a host-key refusal, at best).
 * A node the gateway lists only as Offline, or not at all, is not judged here:
 * the list keeps stale entries, and a powered-off node is reported by the
 * reachability checks that can tell off from moved.
 */
export function judgeNodeAddresses(devices, nodes) {
	const active = devices.filter((d) => /^active$/i.test(d.status ?? ''));
	const problems = [];
	for (const [node, rec] of Object.entries(nodes ?? {})) {
		const mine = active.filter((d) => d.mac === rec.mac);
		if (mine.length && !mine.some((d) => d.ip === rec.ip)) {
			problems.push({
				node,
				status: 'drift',
				why:
					`the gateway sees ${node} (${rec.mac}) at ${mine.map((d) => d.ip ?? 'no address').join(', ')}, ` +
					`not its recorded ${rec.ip}: ssh by name reaches the old address and reads ${node} as down. ${RESTORE}.`,
			});
			continue;
		}
		const squatter = active.find((d) => d.ip === rec.ip && d.mac !== rec.mac);
		if (squatter)
			problems.push({
				node,
				status: 'drift',
				why:
					`${squatter.name ?? 'a device'} (${squatter.mac}) is active at ${node}'s recorded ${rec.ip}: ` +
					`ssh by name reaches the wrong machine. ${RESTORE}, and the device's, so the two stop colliding.`,
			});
	}
	return problems;
}

/**
 * What is wrong with the gateway: `[{status, why, node?}]`, `[]` when the
 * bridge can join and is joined and every node sits at its recorded address. `pages` holds each page's text, or `{error}` when it
 * could not be fetched: that is status `unreachable`, never a pass. Everything
 * else is `drift`.
 */
export function judgeGateway(pages, cfg) {
	const problems = [];
	const drift = (why) => problems.push({ status: 'drift', why });
	const unreadable = (why) => problems.push({ status: 'unreachable', why });
	const { gateway, bridge } = cfg;
	if (pages.radios?.error) {
		unreadable(`could not read the gateway's radio status (${gateway}): ${pages.radios.error}`);
	} else {
		const radios = parseRadios(pages.radios);
		if (!radios.length) {
			drift(
				`the gateway's radio page (${GATEWAY_PAGES.radios}) parsed to no radios — a firmware change moved its layout`
			);
		} else if (
			!radios.some(
				(r) => r.enabled && r.ssid === bridge.ssid && (!bridge.band || r.band === bridge.band)
			)
		) {
			const seen = radios
				.map((r) => `${r.band} ${r.enabled ? 'on' : 'off'} "${r.ssid}"`)
				.join(', ');
			const merged = radios.length > 1 && new Set(radios.map((r) => r.ssid)).size === 1;
			const want = bridge.band ? `"${bridge.ssid}" on ${bridge.band}` : `"${bridge.ssid}"`;
			drift(
				`no enabled radio broadcasts the bridge's SSID ${want} (${seen}), so the bridge cannot ` +
					'join and will serve DHCP itself at its next restart — ' +
					(merged
						? 'both bands share one name, so the Wireless Controller is on'
						: 'the bands carry separate names, so the Wireless Controller is off') +
					'; set the gateway back to private network/gateway-settings.md'
			);
		}
	}
	if (pages.devices?.error) {
		unreadable(`could not read the gateway's device list (${gateway}): ${pages.devices.error}`);
	} else {
		const devices = parseDevices(pages.devices);
		const seen = devices.find((d) => d.mac === bridge.mac);
		if (!devices.length) {
			drift(
				`the gateway's device page (${GATEWAY_PAGES.devices}) parsed to no devices — a firmware change moved its layout`
			);
		} else if (!seen || !/^active$/i.test(seen.status ?? '')) {
			drift(
				`the gateway does not see the bridge ${bridge.mac} as active (${seen ? `status ${seen.status ?? 'unread'}` : 'not listed'}): ` +
					'every node behind it is cut off from the gateway'
			);
		} else if (bridge.ip && seen.ip !== bridge.ip) {
			drift(
				`the bridge ${bridge.mac} holds ${seen.ip ?? 'no address'}, not its reserved ${bridge.ip}: the gateway's ` +
					'reservation table was reset (Advanced -> DHCP Reservation; private network/gateway-settings.md has every row)'
			);
		}
		if (devices.length) problems.push(...judgeNodeAddresses(devices, cfg.nodes));
	}
	return problems;
}
