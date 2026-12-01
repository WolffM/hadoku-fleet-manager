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
 * The address, SSID and MAC come from the manifest's `lan` block: this repo is
 * public, and its leak guard refuses all three.
 *
 * Pure: the fetch lives in `scripts/check-fleet-preflight.mjs`.
 */

const MAC = /^[0-9a-f]{2}(:[0-9a-f]{2}){5}$/i;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

export const GATEWAY_PAGES = { radios: '/cgi-bin/wirestat.ha', devices: '/cgi-bin/devices.ha' };

/**
 * `{gateway, bridge: {ssid, mac, ip?}}` from `manifest.lan`, or `{error}`
 * naming what is missing. A missing block is an error, not a pass: a gateway
 * nobody declared is one nobody is watching.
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
	if (missing.length)
		return {
			error: `the manifest does not declare ${missing.join(', ')}, so the gateway cannot be checked`,
		};
	return {
		gateway,
		bridge: { ssid: bridge.ssid, mac: bridge.mac.toLowerCase(), ip: bridge.ip ?? null },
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
 * reads `Wireless5G: <Enabled|Disabled>` then `SSID: <name>` in the next cell.
 */
export function parseRadios(html) {
	const re =
		/Wireless(2G|5G):<\/span>(?:&nbsp;|\s)*<span[^>]*>([^<]*)<\/span>[\s\S]*?SSID:<\/span>(?:&nbsp;|\s)*<span[^>]*>([^<]*)<\/span>/g;
	return [...String(html).matchAll(re)].map((m) => ({
		band: m[1],
		enabled: /^enabled$/i.test(unescape(m[2])),
		ssid: unescape(m[3]),
	}));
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

/**
 * What is wrong with the gateway: `[{status, why}]`, `[]` when the bridge can
 * join and is joined. `pages` holds each page's text, or `{error}` when it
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
		} else if (!radios.some((r) => r.enabled && r.ssid === bridge.ssid)) {
			const seen = radios
				.map((r) => `${r.band} ${r.enabled ? 'on' : 'off'} "${r.ssid}"`)
				.join(', ');
			const merged = radios.length > 1 && new Set(radios.map((r) => r.ssid)).size === 1;
			drift(
				`no enabled radio broadcasts the bridge's SSID "${bridge.ssid}" (${seen}), so the bridge cannot ` +
					'join and will serve DHCP itself at its next restart' +
					(merged
						? ' — both bands share one name: the Wireless Controller is back on. Wireless -> Wireless ' +
							'Controller -> Disable, then set the 5 GHz name again (private network/gateway-settings.md)'
						: '')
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
	}
	return problems;
}
