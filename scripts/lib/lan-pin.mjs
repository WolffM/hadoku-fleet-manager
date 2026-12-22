/**
 * lan-pin's WRITE half: the repair script `fleet lan-pin --confirm` runs. The
 * probe, the parser and the judgement it acts on are `lan-pin-judge.mjs`, which
 * also carries the incident this exists for.
 */
import { BLOCK_BEGIN, BLOCK_END, DHCPCD_CONF, renderDhcpcdBlock } from './lan-pin-judge.mjs';
import { watchdogInstallScript } from './tailscale-watchdog.mjs';

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

/**
 * The repair, as root via `sudo -n`. dhcpcd: the conf is rewritten with the
 * block moved to the end, the first-ever original kept beside it, and the
 * RUNNING daemon told to reload (`-n` over its socket). It never STARTS a
 * daemon: `dhcpcd -n` with none running would start one inside this ssh
 * session, which is the 11-30 mistake. NM: the connection is modified and not
 * re-applied; the setting matters at the next activation (a boot, a reconnect),
 * and re-applying would bounce the one link a Wi-Fi-only claw has.
 */
export function repairScript(p, target, deny, what = { dhcp: true, watchdog: false }) {
	const parts = ['set -eu'];
	if (what.dhcp) parts.push(dhcpRepair(p, target, deny));
	if (what.watchdog) parts.push(watchdogInstallScript());
	parts.push('echo REPAIRED', '');
	return parts.join('\n');
}

function dhcpRepair(p, target, deny) {
	if (p.client === 'nm') {
		const list = [...new Set([...p.reject, ...deny])].join(',');
		return `sudo -n nmcli con modify '${p.connection.replaceAll("'", "'\\''")}' ipv4.dhcp-reject-servers '${list}'`;
	}
	return `IF='${target.iface}'
F=${DHCPCD_CONF}
T=$(mktemp)
awk 'index($0, "${BLOCK_BEGIN}") == 1 {s = 1} !s {print} index($0, "${BLOCK_END}") == 1 {s = 0}' "$F" > "$T"
printf '%s' '${b64(renderDhcpcdBlock(target, deny))}' | base64 -d >> "$T"
sudo -n test -e "$F.pre-lan-pin" || sudo -n cp -p "$F" "$F.pre-lan-pin"
sudo -n install -m 644 -o root -g root "$T" "$F"
rm -f "$T"
if sudo -n /usr/sbin/dhcpcd -U -4 "$IF" 2>/dev/null | grep -q '^ip_address='; then
	if sudo -n /usr/sbin/dhcpcd -n "$IF" >/dev/null 2>&1; then echo RELOADED; else echo RELOAD-FAILED; fi
else
	echo NO-CLIENT
fi`;
}
