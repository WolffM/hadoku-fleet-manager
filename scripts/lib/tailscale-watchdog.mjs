/**
 * The tailscale watchdog `fleet lan-pin --confirm` installs on every node it
 * may write: restart tailscaled when its login has stalled while the network
 * could carry one.
 *
 * THE INCIDENT (2026-12-21). A storm cut the house power; the gateway came back
 * with its reservations wiped and the garage bridge without its uplink, so for
 * ~10 minutes every wired claw had a link and no DHCP answer. dhcpcd gave each
 * one an IPv4 link-local (169.254/16) address, and tailscaled kept retrying its
 * login. Four claws failed each attempt in ~15 s and logged in within seconds
 * of their real lease. claw-9's attempt begun at 19:09:15 never returned — no
 * error, no retry — and the rebind tailscaled did on the 19:17:22 lease did not
 * cancel it, so claw-9 stayed off the tailnet until tailscaled was restarted
 * by hand at 19:19:15. claw-4 and claw-10 did the same on 2026-11-30. Same
 * version, same config on every claw: it is a race, and which claw loses it is
 * luck.
 *
 * TWO LAYERS. lan-pin's dhcpcd block carries `noipv4ll`, which removes the
 * half-up state (a link-local address routes the login's packets into the void
 * instead of failing them at once). This watchdog is the backstop for anything
 * else that wedges a login: once a minute it reads tailscaled's backend state,
 * and when that has been NoState or Starting for GRACE seconds while the node
 * has a default route whose gateway answers, it restarts tailscaled and says
 * why in the journal. Running, Stopped (an operator's `tailscale down`) and
 * NeedsLogin/NeedsMachineAuth (a restart cannot fix an expired key; preflight
 * reports that) are left alone.
 *
 * NO DNS IN THE TEST. A wedged tailscaled can still own resolv.conf
 * (pointing at its own MagicDNS resolver), so "does controlplane resolve" would read false exactly
 * when a restart is needed. The gateway answering ping is the network test.
 *
 * Pure: the probe lines, the judgement and the install script live here; the
 * I/O is `scripts/lan-pin.mjs`.
 */
import { createHash } from 'node:crypto';

export const WATCHDOG_NAME = 'fleet-tailscale-watchdog';
export const WATCHDOG_BIN = `/usr/local/sbin/${WATCHDOG_NAME}`;
export const WATCHDOG_SERVICE = `/etc/systemd/system/${WATCHDOG_NAME}.service`;
export const WATCHDOG_TIMER = `/etc/systemd/system/${WATCHDOG_NAME}.timer`;
export const WATCHDOG_GRACE_S = 180;

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');

/** The node-side script. `GRACE` and `MARK` may be overridden by the environment (the test does). */
export function watchdogScript() {
	return `#!/bin/sh
# ${WATCHDOG_NAME} — written by \`fleet lan-pin --confirm\`; the next run rewrites it.
# Restarts tailscaled when its login has stalled (NoState/Starting for GRACE
# seconds) while the default gateway answers. Why: fleet-manager
# scripts/lib/tailscale-watchdog.mjs.
set -u
GRACE=\${GRACE:-${WATCHDOG_GRACE_S}}
MARK=\${MARK:-/run/${WATCHDOG_NAME}.since}
command -v tailscale >/dev/null 2>&1 || exit 0
st=$(timeout 10 tailscale status --json 2>/dev/null | sed -n 's/^ *"BackendState": *"\\([A-Za-z]*\\)".*/\\1/p' | head -n 1)
case "$st" in
Running | Stopped | NeedsLogin | NeedsMachineAuth)
	rm -f "$MARK"
	exit 0
	;;
esac
gw=$(ip -4 route show default 2>/dev/null | awk '{print $3; exit}')
if [ -z "$gw" ] || ! ping -c 1 -W 2 "$gw" >/dev/null 2>&1; then
	rm -f "$MARK"
	exit 0
fi
now=$(date +%s)
if [ ! -f "$MARK" ]; then
	echo "$now" >"$MARK"
	exit 0
fi
since=$(cat "$MARK" 2>/dev/null || echo "$now")
[ $((now - since)) -ge "$GRACE" ] || exit 0
rm -f "$MARK"
echo "tailscale has been '\${st:-no answer}' for $((now - since))s while gateway $gw answers: restarting tailscaled"
exec systemctl restart tailscaled
`;
}

export function watchdogService() {
	return `# Written by \`fleet lan-pin --confirm\`; the next run rewrites it.
[Unit]
Description=Restart tailscaled when its login has stalled while the LAN is up (fleet lan-pin)
After=tailscaled.service

[Service]
Type=oneshot
ExecStart=${WATCHDOG_BIN}
`;
}

export function watchdogTimer() {
	return `# Written by \`fleet lan-pin --confirm\`; the next run rewrites it.
[Unit]
Description=Check once a minute that tailscaled is not stuck logging in (fleet lan-pin)

[Timer]
OnBootSec=90s
OnUnitActiveSec=60s
AccuracySec=10s

[Install]
WantedBy=timers.target
`;
}

/** sha256 of the three files in install order: what the probe hashes on the node. */
export function watchdogHash() {
	return createHash('sha256')
		.update(watchdogScript() + watchdogService() + watchdogTimer())
		.digest('hex');
}

/** Probe lines (read-only, no sudo): the installed files' hash and the timer's state. */
export function watchdogProbeLines() {
	return `if [ -f ${WATCHDOG_BIN} ] && [ -f ${WATCHDOG_SERVICE} ] && [ -f ${WATCHDOG_TIMER} ]; then
	echo "TSWD $(cat ${WATCHDOG_BIN} ${WATCHDOG_SERVICE} ${WATCHDOG_TIMER} | sha256sum | cut -d' ' -f1)"
else
	echo "TSWD MISSING"
fi
echo "TSWD-TIMER $(systemctl is-active ${WATCHDOG_NAME}.timer 2>/dev/null || true)"
`;
}

/** Drift strings for the probe's `watchdog` facet: `{hash, timer}` or null (a probe that never asked). */
export function judgeWatchdog(w) {
	if (!w) return [`the ${WATCHDOG_NAME} was not probed`];
	if (w.hash === 'MISSING') return [`the ${WATCHDOG_NAME} is not installed`];
	const drift = [];
	if (w.hash !== watchdogHash()) drift.push(`the ${WATCHDOG_NAME} differs from this release's`);
	if (w.timer !== 'active') drift.push(`the ${WATCHDOG_NAME}.timer is ${w.timer || 'not loaded'}`);
	return drift;
}

/** The install, as root via `sudo -n`. Idempotent; a running timer is restarted onto the new files. */
export function watchdogInstallScript() {
	return `T=$(mktemp)
printf '%s' '${b64(watchdogScript())}' | base64 -d > "$T" && sudo -n install -m 755 -o root -g root "$T" ${WATCHDOG_BIN}
printf '%s' '${b64(watchdogService())}' | base64 -d > "$T" && sudo -n install -m 644 -o root -g root "$T" ${WATCHDOG_SERVICE}
printf '%s' '${b64(watchdogTimer())}' | base64 -d > "$T" && sudo -n install -m 644 -o root -g root "$T" ${WATCHDOG_TIMER}
rm -f "$T"
sudo -n systemctl daemon-reload
sudo -n systemctl enable ${WATCHDOG_NAME}.timer >/dev/null 2>&1
sudo -n systemctl restart ${WATCHDOG_NAME}.timer
echo WATCHDOG-INSTALLED
`;
}
