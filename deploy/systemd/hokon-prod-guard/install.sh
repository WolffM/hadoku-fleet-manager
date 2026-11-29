#!/usr/bin/env bash
#
# hokon's production-path guard: the two ROOT steps (run by the operator).
#
#   sudo bash deploy/systemd/hokon-prod-guard/install.sh            # dry run (default)
#   sudo bash deploy/systemd/hokon-prod-guard/install.sh --apply    # both steps, no restart
#   sudo bash deploy/systemd/hokon-prod-guard/install.sh --restart-tailscaled
#                                   # the tailnet blips for a few seconds: only
#                                   # with no live prod match (ask cardtable)
#   sudo bash deploy/systemd/hokon-prod-guard/install.sh --undo     # step 2 back
#
# 1. pm2-hadoku.service carries NO MemoryHigh. It had one (20G, then 26G from
#    this script's --apply on 2026-11-28 20:06Z), and both times production
#    stalled inside it: 11-28 09:33Z at 20G (memory PSI 98%, 805,886
#    memory.high events) and 11-29 12:06-17:50Z at 26G, 5h44m with every task
#    in the unit (the PM2 God daemon, mgmt-api, cloudflared, prod cardtable)
#    asleep in mem_cgroup_handle_over_high: PSI full 99%, 77.5M high events,
#    10 GB of inactive file cache never reclaimed (hadoku-fleet-manager#183).
#    Raising the number only moved the stall. Prod's protection is its floor
#    (MemoryMin 12G / MemoryLow 16G, pm2-protection/) plus MemoryMax 32G: a
#    runaway is an OOM kill of one app, not a silent stall of all of them.
#    --apply removes the persistent set-property drop-in that held the cap,
#    sets MemoryHigh=infinity live (nothing restarts), and refuses if any
#    other drop-in still sets one. --undo never puts a cap back.
# 2. tailscaled's logs onto tmpfs (tailscaled-logs-tmpfs.conf). Takes effect
#    at tailscaled's next start: --restart-tailscaled, at a quiet moment.
#
# Everything is read back from systemd and cgroupfs, never from this script.
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
TS_DROPIN=/etc/systemd/system/tailscaled.service.d/70-logs-tmpfs.conf
CG=/sys/fs/cgroup/system.slice
# Where `systemctl set-property` (without --runtime) keeps the cap. The
# --runtime twin under /run says infinity once --apply has run, and is left.
PM2_HIGH_DROPIN=/etc/systemd/system.control/pm2-hadoku.service.d/50-MemoryHigh.conf

mode="${1:-dry-run}"
case "$mode" in dry-run | --apply | --restart-tailscaled | --undo) ;; *) echo "unknown: $mode" >&2; exit 2 ;; esac
[ "$mode" = dry-run ] || [ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }

show() {
	echo "pm2-hadoku   MemoryHigh=$(systemctl show pm2-hadoku -p MemoryHigh --value) cgroup memory.high=$(cat $CG/pm2-hadoku.service/memory.high) current=$(($(cat $CG/pm2-hadoku.service/memory.current) / 1048576))M own high-events=$(awk '/^high/{print $2}' $CG/pm2-hadoku.service/memory.events.local)"
	echo "tailscaled   TS_LOGS_DIR=$(tr '\0' '\n' 2>/dev/null </proc/"$(systemctl show tailscaled -p MainPID --value)"/environ | sed -n 's/^TS_LOGS_DIR=//p')  drop-in: $([ -f $TS_DROPIN ] && echo present || echo absent)  root-LV writes so far: $(awk '/^254:1/{print $3}' $CG/tailscaled.service/io.stat)"
}

pm2_caps() { # every drop-in of the unit that sets a MemoryHigh other than infinity
	local f
	for f in $(systemctl show pm2-hadoku -p DropInPaths --value); do
		grep -Hs '^MemoryHigh=' "$f" | grep -v '=infinity$' || true
	done
}

claw_rtt() { # first tailnet TCP connect to each claw's agent port, in ms
	for ip in $(tailscale status 2>/dev/null | awk '$2 ~ /^claw-(8|9|10)$/ {print $1}'); do
		s=$(date +%s%N)
		if timeout 2 bash -c "</dev/tcp/$ip/7621" 2>/dev/null; then echo -n "$ip=$((($(date +%s%N) - s) / 1000000))ms "; else echo -n "$ip=down "; fi
	done
	echo
}

case "$mode" in
dry-run)
	echo "== now"; show
	echo "== --apply would"
	if [ -f $PM2_HIGH_DROPIN ]; then echo "  remove $PM2_HIGH_DROPIN ($(grep -h '^MemoryHigh=' $PM2_HIGH_DROPIN))"; else echo "  absent $PM2_HIGH_DROPIN"; fi
	echo "  systemctl set-property --runtime pm2-hadoku.service MemoryHigh=infinity   (live; nothing restarts)"
	caps=$(pm2_caps | grep -v "^$PM2_HIGH_DROPIN:" || true)
	[ -z "$caps" ] || { echo "  and REFUSE: another drop-in still caps it:"; sed 's/^/    /' <<<"$caps"; }
	if cmp -s "$SRC/tailscaled-logs-tmpfs.conf" $TS_DROPIN 2>/dev/null; then echo "  same   $TS_DROPIN"; else echo "  write  $TS_DROPIN  (+ daemon-reload; effective at tailscaled's next start)"; fi
	echo "== /var/lib/tailscale"; ls -la /var/lib/tailscale 2>/dev/null || echo "  (needs root to list)"
	;;
--apply)
	rm -f $PM2_HIGH_DROPIN
	install -D -m 0644 "$SRC/tailscaled-logs-tmpfs.conf" $TS_DROPIN
	systemctl daemon-reload
	# daemon-reload does not rewrite a running cgroup's memory.high; this does.
	systemctl set-property --runtime pm2-hadoku.service MemoryHigh=infinity
	show
	caps=$(pm2_caps)
	[ -z "$caps" ] || { echo "!! a drop-in still caps pm2-hadoku; it returns at the next reload:" >&2; echo "$caps" >&2; exit 1; }
	[ "$(cat $CG/pm2-hadoku.service/memory.high)" = max ] || { echo "!! the kernel still holds a memory.high on pm2-hadoku" >&2; exit 1; }
	echo "tailscaled picks up the log dir at its next start: --restart-tailscaled when prod is quiet."
	;;
--restart-tailscaled)
	[ -f $TS_DROPIN ] || { echo "run --apply first" >&2; exit 1; }
	echo "before: $(claw_rtt)"
	t0=$(date +%s%N)
	systemctl restart tailscaled
	until timeout 1 tailscale status >/dev/null 2>&1; do sleep 0.2; done
	for i in $(seq 1 50); do r=$(claw_rtt); case "$r" in *down*) sleep 0.2 ;; *) break ;; esac; done
	echo "after:  $r  (claws reachable $((($(date +%s%N) - t0) / 1000000)) ms after the restart began)"
	show
	ls -la /run/tailscale-logs
	;;
--undo)
	# Step 1 has no undo: a MemoryHigh on prod is what stalled it (hadoku-fleet-manager#183).
	rm -f $TS_DROPIN
	systemctl daemon-reload
	show
	echo "tailscaled returns to /var/lib/tailscale for logs at its next start."
	;;
esac
