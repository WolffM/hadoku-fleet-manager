#!/usr/bin/env bash
#
# hokon: give PM2 a memory floor the kernel honours, and keep cardtable-ppe
# out of it. Run as root:
#
#   sudo deploy/systemd/pm2-protection/install.sh --dry-run   # prints, touches nothing
#   sudo deploy/systemd/pm2-protection/install.sh
#   sudo deploy/systemd/pm2-protection/install.sh --undo-split
#
# Why each file exists is in its own header. The user-manager half (the tiers,
# docs/tools/slice.md "Tiers") is deploy/systemd/user-priority/install.sh and
# needs no root. pm2-hadoku carries NO MemoryHigh (hadoku-fleet-manager#183);
# deploy/systemd/hokon-prod-guard/install.sh removes one, and pm2-split fails
# its pass while the unit has one, so this installer's check below fails with
# it. Idempotent. Nothing restarts:
# the drop-ins apply at daemon-reload and pm2-split moves running processes.
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
ETC=/etc/systemd/system
CTL=/etc/systemd/system.control
UNIT_CG=/sys/fs/cgroup/system.slice/pm2-hadoku.service
SPLIT_BIN=/usr/local/sbin/pm2-split
SPLIT_UNIT=$ETC/pm2-split.service
SPLIT_STATUS=/run/pm2-split/status.json
OOM_GUARD=/usr/local/sbin/pm2-oom-guard
MODE=apply
case "${1:-}" in
	"") ;;
	--dry-run) MODE=dry ;;
	--undo-split) MODE=undo ;;
	*) echo "usage: install.sh [--dry-run | --undo-split]" >&2; exit 2 ;;
esac
DRY=0
[ "$MODE" = dry ] && DRY=1
[ "$DRY" = 1 ] || [ "$(id -u)" -eq 0 ] || { echo "run with sudo (or --dry-run)" >&2; exit 1; }

cg() { # unit -> "min=… low=…" read from the kernel, not from systemd
	local p
	p=$(systemctl show -p ControlGroup --value "$1")
	[ -n "$p" ] || { echo "no cgroup"; return; }
	echo "min=$(numfmt --to=iec <"/sys/fs/cgroup$p/memory.min") low=$(numfmt --to=iec <"/sys/fs/cgroup$p/memory.low")"
}

iec() { # cgroup memory file -> human size; `max` stays max
	local v
	v=$(cat "$1")
	if [ "$v" = max ]; then echo max; else numfmt --to=iec "$v"; fi
}

split_now() { # the split as the kernel holds it
	local s
	echo "   unit    subtree_control=[$(cat $UNIT_CG/cgroup.subtree_control)] own procs=$(wc -l <$UNIT_CG/cgroup.procs) high=$(iec $UNIT_CG/memory.high) low=$(iec $UNIT_CG/memory.low) min=$(iec $UNIT_CG/memory.min) swap.max=$(iec $UNIT_CG/memory.swap.max)"
	for s in main tunnel ppe; do
		[ -d "$UNIT_CG/$s" ] || { echo "   $s/   absent"; continue; }
		echo "   $s/   procs=$(wc -l <$UNIT_CG/$s/cgroup.procs) min=$(cat $UNIT_CG/$s/memory.min 2>/dev/null || echo -) low=$(cat $UNIT_CG/$s/memory.low 2>/dev/null || echo -) high=$(cat $UNIT_CG/$s/memory.high 2>/dev/null || echo -) swap.max=$(cat $UNIT_CG/$s/memory.swap.max 2>/dev/null || echo -) current=$(numfmt --to=iec <$UNIT_CG/$s/memory.current 2>/dev/null || echo -)"
	done
}

if [ "$MODE" = undo ]; then
	systemctl disable --now pm2-split.service 2>/dev/null || true
	# Controllers off first: a cgroup with memory delegated may not hold processes.
	echo -memory >"$UNIT_CG/cgroup.subtree_control"
	for _ in 1 2 3 4 5; do
		for s in main tunnel ppe; do
			[ -d "$UNIT_CG/$s" ] || continue
			for pid in $(cat "$UNIT_CG/$s/cgroup.procs"); do echo "$pid" >"$UNIT_CG/cgroup.procs" 2>/dev/null || true; done
			rmdir "$UNIT_CG/$s" 2>/dev/null || true
		done
		[ -d "$UNIT_CG/main" ] || [ -d "$UNIT_CG/tunnel" ] || [ -d "$UNIT_CG/ppe" ] || break
		sleep 0.2
	done
	rm -f "$SPLIT_UNIT" "$SPLIT_BIN" "$ETC/pm2-hadoku.service.d/66-delegate.conf"
	systemctl daemon-reload
	echo "split undone (nothing restarted):"; split_now
	exit 0
fi

# The OOM guard ranks pids by walking the unit's cgroup. Before 2026-11-28 it
# read only the unit's own cgroup.procs, which the split leaves EMPTY: it would
# go on reporting a clean pass while ranking nothing. Refuse until it walks.
guard_walks() { grep -q 'name cgroup.procs' "$OOM_GUARD" 2>/dev/null; }
if guard_walks; then echo "== pm2-oom-guard walks sub-cgroups: yes"; else
	echo "== pm2-oom-guard walks sub-cgroups: NO ($OOM_GUARD reads only the unit's own cgroup.procs)"
	echo "   reinstall it first: CONFIRM=yes bash <operator setup>/pm2-oom-guard/install.sh"
	[ "$DRY" = 1 ] || exit 1
fi

# unit | target drop-in | section | source | runtime properties
PLAN=(
	"system.slice|$ETC/system.slice.d/50-protect-pm2.conf|Slice|system.slice-protect.conf|MemoryMin=13G MemoryLow=17G"
	"pm2-hadoku.service|$ETC/pm2-hadoku.service.d/65-memory-floor.conf|Service|pm2-hadoku-floor.conf|MemoryMin=12G MemoryLow=16G"
	"pm2-hadoku.service|$ETC/pm2-hadoku.service.d/66-delegate.conf|Service|pm2-hadoku-delegate.conf|"
	"user.slice|$ETC/user.slice.d/50-user-floor.conf|Slice|user-floor.conf|MemoryMin=8G MemoryLow=36G"
	"user-1000.slice|$ETC/user-1000.slice.d/50-user-floor.conf|Slice|user-floor.conf|MemoryMin=8G MemoryLow=36G"
	"user@1000.service|$ETC/user@1000.service.d/50-user-floor.conf|Service|user-floor.conf|MemoryMin=8G MemoryLow=36G"
)

render() { # section source -> drop-in body
	if grep -q '^\[' "$SRC/$2"; then cat "$SRC/$2"; else
		sed -n '/^#/p' "$SRC/$2"; echo "[$1]"; grep -v '^#' "$SRC/$2" | grep .; fi
}

for row in "${PLAN[@]}"; do
	IFS='|' read -r unit dest section src props <<<"$row"
	echo "== $unit   now: $(cg "$unit")"
	if render "$section" "$src" | cmp -s - "$dest" 2>/dev/null; then
		echo "   same   $dest"
	elif [ "$DRY" = 1 ]; then
		echo "   would  write $dest:"; render "$section" "$src" | grep -v '^#' | sed 's/^/            /'
	else
		install -d "$(dirname "$dest")"; render "$section" "$src" >"$dest"; echo "   wrote  $dest"
	fi
	# `systemctl set-property` (without --runtime) writes these 50- files. The
	# drop-in above sorts after them and wins, so a leftover one is dead config
	# that reads as live, and a later set-property would silently lose to the
	# drop-in at the next reload. The drop-in is the one place the value lives.
	for f in "$CTL/$unit.d/50-MemoryMin.conf" "$CTL/$unit.d/50-MemoryLow.conf"; do
		[ -f "$f" ] || continue
		if [ "$DRY" = 1 ]; then echo "   would  remove $f ($(grep -h '^Memory' "$f"), superseded by $dest)"; else rm "$f"; echo "   removed $f"; fi
	done
done

echo "== pm2-split   (cardtable-ppe -> ppe/, the tunnel -> tunnel/, everything else -> main/)"
for pair in "pm2-split.sh|$SPLIT_BIN" "pm2-split.service|$SPLIT_UNIT"; do
	IFS='|' read -r src dest <<<"$pair"
	if cmp -s "$SRC/$src" "$dest"; then echo "   same   $dest"; elif [ "$DRY" = 1 ]; then echo "   would  install $dest"; else
		install -m "$([ "$src" = pm2-split.sh ] && echo 0755 || echo 0644)" -o root -g root "$SRC/$src" "$dest"; echo "   wrote  $dest"; fi
done
echo "   now:"; split_now

if [ "$DRY" = 1 ]; then
	moves=$(bash "$SRC/pm2-split.sh" --dry-run)
	echo "   would move $(grep -c -- '-> main' <<<"$moves" || true) process(es) -> main/, $(grep -c -- '-> tunnel' <<<"$moves" || true) -> tunnel/ and $(grep -c -- '-> ppe' <<<"$moves" || true) -> ppe/:"
	grep -- '-> ppe\|-> tunnel' <<<"$moves" | sed 's/^/     /' || true
	echo "   then: subtree_control +memory; main/ min=<unit memory.min $(numfmt --to=iec <$UNIT_CG/memory.min) - ${TUNNEL_MIN:-256M}> low=max high=max swap.max=${MAIN_SWAP:-0}; tunnel/ min=${TUNNEL_MIN:-256M} low=max high=max swap.max=0; unit memory.high must read max; ppe/ min=0 low=0 high=${PPE_HIGH:-12G} swap.max=${PPE_SWAP:-1G}"
	echo; echo "dry run: nothing changed"; exit 0
fi

systemctl daemon-reload
# daemon-reload does not rewrite a running cgroup's limits; set them live too.
for row in "${PLAN[@]}"; do
	IFS='|' read -r unit _ _ _ props <<<"$row"
	[ -n "$props" ] && systemctl set-property --runtime "$unit" $props
done
systemctl enable pm2-split.service
# The old placer's last status reads ok too: drop it between stop and start,
# so only a pass by the new process can satisfy the check below (11-29 03:50Z
# the check passed on the old one's file). Stopping it moves nothing back.
systemctl stop pm2-split.service
rm -f "$SPLIT_STATUS"
systemctl start pm2-split.service

# Verify from the kernel and the placer's own report, never from this script.
ok=0
for _ in $(seq 1 30); do
	if grep -q '"ok":true' "$SPLIT_STATUS" 2>/dev/null; then ok=1; break; fi
	sleep 0.5
done
echo
for row in "${PLAN[@]}"; do IFS='|' read -r unit _ <<<"$row"; echo "$unit  $(cg "$unit")"; done
echo "split:"; split_now
echo "status: $(cat "$SPLIT_STATUS" 2>/dev/null || echo "missing")"
[ "$ok" = 1 ] || { echo "!! pm2-split did not report ok within 15 s; journalctl -u pm2-split" >&2; exit 1; }
