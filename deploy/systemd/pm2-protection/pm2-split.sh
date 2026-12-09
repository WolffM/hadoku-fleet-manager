#!/usr/bin/env bash
# pm2-split: keep cardtable-ppe inside pm2-hadoku.service but OUT of prod's
# memory protection, and the tunnel in a floor of its own. Installed to /usr/local/sbin/pm2-split, run by
# pm2-split.service (root) every second.
#
# Why: pm2-hadoku.service was one flat cgroup (every PM2 app, cloudflared,
# mgmt-api AND cardtable-ppe). MemoryMin/MemoryLow are per cgroup, so they
# protected PPE's soaks exactly as much as prod. When the unit hit its own
# MemoryHigh, the kernel reclaimed whichever pages were coldest, and those were
# prod's quiet ones: 2026-11-28, prod's idle pool JVM had 1.67 G in swap and
# 115 MB resident, while PPE's was fully resident (fleet-manager-private
# docs/planning, pm2 cgroup split 2026-11-28).
#
# The shape, under the unit (Delegate=memory, DelegateSubgroup=main):
#
#   pm2-hadoku.service/        MemoryLow/Min/Max (systemd's); NO MemoryHigh
#   ├── main/   memory.min=<unit floor - TUNNEL_MIN>  the floor is prod's first
#   │           memory.low=max                  ppe/ is reclaimed before prod
#   │           memory.high=max                 prod is never throttled
#   │           memory.swap.max=$MAIN_SWAP (0)  prod never swaps
#   ├── tunnel/ memory.min=$TUNNEL_MIN          cloudflared + its PM2 wrapper
#   │           memory.low=max memory.high=max memory.swap.max=0
#   └── ppe/    memory.min=0   memory.low=0     no floor of its own
#               memory.high=$PPE_HIGH           throttles itself, not prod
#               memory.swap.max=$PPE_SWAP       cannot fill the unit's 4 G swap
#
# In a host-wide reclaim, main/ and tunnel/ take the unit's floor first; ppe/
# gets only what they leave unclaimed (memory_recursiveprot).
#
# main/memory.min is FINITE: the unit's own memory.min, read from the kernel
# every pass, less the tunnel's share. It was `max` until 2026-12-09, and that
# was the hole (hadoku-fleet-manager#260). When the unit itself is the reclaim
# root (it hits its own memory.max, or a memory.high someone sets on it), the
# kernel protects each direct child by its RAW memory.min, unscaled. `max`
# therefore made every page in main/, page cache included, unreclaimable at the
# unit's limit: at MemoryMax the unit OOM-kills apps beside gigabytes of clean
# cache, and under a MemoryHigh reclaim can never catch up, so every task in
# the unit sleeps. That is the 11-29 stall's "10 GB of inactive file cache
# never reclaimed" (#183). A scratch copy of this layout (1 GiB parent, 600M
# anon + streamed reads in main/) measured: min=max, 5-8 OOM kills at max and a
# 114-165 s first probe iteration under high; min finite, 0 kills and probe
# p99 ~5 ms in both. Host-wide the floor is the same: the unit's emin bounds
# main/ either way.
#
# The tunnel is its own sibling so its pages keep a hard floor while main/'s
# cache above the floor is reclaimed. A sibling does NOT take it out of the
# unit's limit: its charges count against the unit, and with main/ at min=max
# the measured probe was OOM-killed in tunnel/ exactly as in main/. The finite
# main/ floor is what keeps it alive; the sibling cut its stall further (PSI
# 0.4 s vs 1.1 s over 30 s). PM2 runs it as app `tunnel`, a node wrapper that
# spawns cloudflared; both inherit name=tunnel, and with the wrapper in tunnel/
# a cloudflared it respawns is born there. A PM2 restart starts the wrapper in
# main/, and it is moved within one interval like PPE.
#
# NO memory.high ON PROD, at either level. A memory.high above main/ throttles
# every task under it (the PM2 God daemon, mgmt-api, cloudflared, prod
# cardtable) in mem_cgroup_handle_over_high until reclaim brings the cgroup
# back under it, and with main/ swap.max=0 that reclaim can come only out of
# page cache. 2026-11-28 09:33Z at 20G and 2026-11-29 12:06-17:50Z at 26G it
# never caught up: production stalled 5h44m at memory PSI full 99% with 10 GB
# of inactive file cache unreclaimed (hadoku-fleet-manager#183). Prod's
# protection is the floor plus MemoryMax: a runaway is an OOM kill of one app,
# not a silent stall of all of them. main/memory.high is this script's to set;
# the unit's is systemd's, so a cap there is reported as a problem every pass
# (ok:false) rather than fought over, with the unit's own throttle count
# (memory.events.local `high`) in the status beside it.
#
# Which process is PPE: PM2 puts `name=<app>` in each app's environment and
# every descendant inherits it (the Forge JVMs and anything reparented to init
# keep it). A PPE process starts in main/ (pm2's own cgroup) and is moved
# within one interval. What it allocated before the move stays charged to
# main/: a cgroup v2 move never moves charges. So do pages charged before the
# split: they sit on the unit itself until their process restarts.
#
# Every pass reads the kernel, not its own last write, and writes only what
# differs. A pass that could not look or could not move fails: it says why in
# $STATUS_FILE (`ok`, `problems`) and in the journal, and never reports an
# empty split as a healthy one.
#
# Usage: pm2-split [--once] [--dry-run]
set -uo pipefail

CG_ROOT=${CG_ROOT:-/sys/fs/cgroup}
PROC_ROOT=${PROC_ROOT:-/proc}
UNIT_CG=${UNIT_CG:-system.slice/pm2-hadoku.service}
PPE_APPS=${PPE_APPS:-cardtable-ppe}
PPE_HIGH=${PPE_HIGH:-12G}
PPE_SWAP=${PPE_SWAP:-1G}
TUNNEL_APPS=${TUNNEL_APPS:-tunnel}
TUNNEL_MIN=${TUNNEL_MIN:-256M}
# No tunnel process for this long is a problem (an app renamed out from under
# TUNNEL_APPS protects nothing, silently); shorter is a PM2 restart.
TUNNEL_GRACE=${TUNNEL_GRACE:-60}
# 2026-11-28 20:07:37Z prod's loop froze 19 s faulting its own swapped pages
# back, behind another slice's 17 GB swap storm on the same device. With 0,
# what is already in swap comes back as it is touched and is never written
# out again. Undo live: echo max > .../main/memory.swap.max (and set this).
MAIN_SWAP=${MAIN_SWAP:-0}
STATUS_FILE=${STATUS_FILE:-/run/pm2-split/status.json}
INTERVAL=${INTERVAL:-1}

once=0 dry=0
for a in "$@"; do
	case "$a" in
		--once) once=1 ;;
		--dry-run) dry=1 once=1 ;;
		*) echo "usage: pm2-split [--once] [--dry-run]" >&2; exit 2 ;;
	esac
done

U="$CG_ROOT/$UNIT_CG"
MISSING_FILE="$(dirname "$STATUS_FILE")/tunnel-missing-since"
bytes() { case "$1" in max | 0) echo "$1" ;; *) numfmt --from=iec "$1" ;; esac; }
# main/memory.min is not here: it follows the unit's floor (main_min).
WANT=(
	"main/memory.low=max" "main/memory.high=max" "main/memory.swap.max=$(bytes "$MAIN_SWAP")"
	"tunnel/memory.min=$(bytes "$TUNNEL_MIN")" "tunnel/memory.low=max" "tunnel/memory.high=max" "tunnel/memory.swap.max=0"
	"ppe/memory.min=0" "ppe/memory.low=0"
	"ppe/memory.high=$(bytes "$PPE_HIGH")" "ppe/memory.swap.max=$(bytes "$PPE_SWAP")"
)

app_of() { # pid -> the PM2 app name it inherited, or nothing
	tr '\0' '\n' 2>/dev/null <"$PROC_ROOT/$1/environ" | sed -n 's/^name=//p' | head -1
}
in_list() { # pid list -> whether the pid's PM2 app is in the list
	local app
	app=$(app_of "$1")
	[ -n "$app" ] && [[ " $2 " == *" $app "* ]]
}
is_ppe() { in_list "$1" "$PPE_APPS"; }
is_tunnel() { in_list "$1" "$TUNNEL_APPS"; }
dest_of() { # pid -> the sub-cgroup it belongs in
	if is_ppe "$1"; then echo ppe; elif is_tunnel "$1"; then echo tunnel; else echo main; fi
}
main_min() { # the unit's floor less the tunnel's, in bytes; nothing if unreadable
	local unit tun
	unit=$(cat "$U/memory.min" 2>/dev/null) || return 0
	[[ "$unit" =~ ^[0-9]+$ ]] || return 0
	tun=$(bytes "$TUNNEL_MIN")
	echo $((unit > tun ? unit - tun : 0))
}
procs() { cat "$U/$1cgroup.procs" 2>/dev/null; }

PROBLEMS=()
move() { # pid dest-subdir why
	if [ "$dry" = 1 ]; then echo "would move $1 ($(app_of "$1")) -> $2 ($3)"; return; fi
	if echo "$1" 2>/dev/null >>"$U/$2/cgroup.procs"; then
		echo "moved $1 ($(app_of "$1")) -> $2 ($3)"
	elif [ -d "$PROC_ROOT/$1" ]; then
		PROBLEMS+=("could not move pid $1 ($(app_of "$1")) into $2")
	fi
}

json_list() { # args -> ["a","b"]
	local out="" x
	for x in "$@"; do out+="${out:+,}\"${x//\"/\\\"}\""; done
	echo "[$out]"
}

status() { # delegated unitProcs mainProcs unitHigh unitHighEvents tunnel-pids(json) ppe-pids...
	local delegated=$1 unit_n=$2 main_n=$3 unit_high=$4 unit_events=$5 tunnel=$6 knobs="" kv f
	shift 6
	[ "$dry" = 1 ] && return
	for kv in "main/memory.min=" "${WANT[@]}"; do
		f=${kv%%=*}
		knobs+="${knobs:+,}\"$f\":\"$(cat "$U/$f" 2>/dev/null || echo unreadable)\""
	done
	local ok=true
	[ "${#PROBLEMS[@]}" = 0 ] || ok=false
	mkdir -p "$(dirname "$STATUS_FILE")"
	printf '{"at":"%s","ok":%s,"unit":"%s","memoryDelegated":%s,"unitProcs":%s,"mainProcs":%s,"unitMemoryHigh":"%s","unitHighEvents":"%s","tunnel":%s,"ppe":%s,"knobs":{%s},"problems":%s}\n' \
		"$(date -u +%FT%TZ)" "$ok" "$UNIT_CG" "$delegated" "$unit_n" "$main_n" "$unit_high" "$unit_events" \
		"$tunnel" "$(json_list "$@")" "$knobs" \
		"$(json_list "${PROBLEMS[@]}")" >"$STATUS_FILE.tmp" && mv "$STATUS_FILE.tmp" "$STATUS_FILE"
}

pass() {
	PROBLEMS=()
	if [ ! -r "$U/cgroup.procs" ]; then
		PROBLEMS+=("$UNIT_CG is not running (no $U/cgroup.procs)")
		status false 0 0 unreadable unreadable "[]"
		echo "pm2-split: ${PROBLEMS[0]}" >&2
		return 1
	fi
	local pid sub kv f want got delegated=false
	[ "$dry" = 1 ] || mkdir -p "$U/main" "$U/ppe" "$U/tunnel"

	# 1. Nothing may stay in the unit's own cgroup: cgroup v2 refuses to
	#    delegate a controller to children while their parent holds processes.
	for pid in $(procs ""); do
		sub=$(dest_of "$pid")
		move "$pid" "$sub" "in the unit's own cgroup"
	done
	# 2. PPE or tunnel that pm2 started since the last pass (it starts in main/
	#    with pm2).
	for pid in $(procs main/); do
		sub=$(dest_of "$pid")
		[ "$sub" = main ] || move "$pid" "$sub" "$sub, started in main/"
	done
	[ "$dry" = 1 ] && return 0

	# 3. Delegate memory, then the knobs, each read back from the kernel first.
	if ! grep -qw memory "$U/cgroup.subtree_control" 2>/dev/null; then
		local left
		left=$(procs "" | wc -l)
		if [ "$left" -gt 0 ]; then
			PROBLEMS+=("$left process(es) still in the unit's own cgroup; memory not delegated yet")
		elif echo +memory 2>/dev/null >"$U/cgroup.subtree_control"; then
			echo "delegated memory to main/ and ppe/"
		else
			PROBLEMS+=("writing +memory to $U/cgroup.subtree_control failed")
		fi
	fi
	if grep -qw memory "$U/cgroup.subtree_control" 2>/dev/null; then
		delegated=true
		for kv in "${WANT[@]}"; do
			f=${kv%%=*} want=${kv#*=}
			got=$(cat "$U/$f" 2>/dev/null)
			[ "$got" = "$want" ] && continue
			if echo "$want" 2>/dev/null >"$U/$f"; then echo "set $f ${got:-unset} -> $want"; else PROBLEMS+=("could not set $f=$want (reads ${got:-nothing})"); fi
		done
		# main/'s floor follows the unit's, so it is never `max` (see header).
		want=$(main_min)
		got=$(cat "$U/main/memory.min" 2>/dev/null)
		if [ -z "$want" ]; then
			PROBLEMS+=("could not read $UNIT_CG/memory.min, so main/memory.min is left at ${got:-unreadable}")
		elif [ "$got" != "$want" ]; then
			if echo "$want" 2>/dev/null >"$U/main/memory.min"; then echo "set main/memory.min ${got:-unset} -> $want"; else PROBLEMS+=("could not set main/memory.min=$want (reads ${got:-nothing})"); fi
		fi
	fi

	# 4. A throttle on the unit itself is systemd's knob, not ours: report it
	#    every pass. An unreadable one is a problem too, never "no cap".
	local unit_high unit_events
	unit_high=$(cat "$U/memory.high" 2>/dev/null) || unit_high=""
	unit_events=$(awk '$1=="high"{print $2}' "$U/memory.events.local" 2>/dev/null)
	if [ -z "$unit_high" ]; then
		PROBLEMS+=("could not read $UNIT_CG/memory.high")
		unit_high=unreadable
	elif [ "$unit_high" != max ]; then
		PROBLEMS+=("$UNIT_CG memory.high=$unit_high throttles all of prod (hadoku-fleet-manager#183): set MemoryHigh=infinity and remove the drop-in that sets it")
	fi

	# 5. Report what the kernel holds now.
	local ppe=() tunnel=() main_n since now
	mapfile -t ppe < <(procs ppe/)
	mapfile -t tunnel < <(procs tunnel/)
	main_n=$(procs main/ | wc -l)
	for pid in $(procs main/); do
		sub=$(dest_of "$pid")
		[ "$sub" = main ] || PROBLEMS+=("$sub pid $pid ($(app_of "$pid")) still in main/")
	done
	# An empty tunnel/ for a whole restart's grace is a problem: the tunnel is
	# down, or renamed so that TUNNEL_APPS no longer finds it.
	now=$(date +%s)
	if [ "${#tunnel[@]}" -gt 0 ]; then
		rm -f "$MISSING_FILE"
	else
		since=$(cat "$MISSING_FILE" 2>/dev/null) || since=""
		if ! [[ "$since" =~ ^[0-9]+$ ]]; then
			since=$now
			mkdir -p "$(dirname "$MISSING_FILE")" && echo "$now" >"$MISSING_FILE" \
				|| PROBLEMS+=("could not record the tunnel's absence in $MISSING_FILE")
		fi
		[ $((now - since)) -lt "$TUNNEL_GRACE" ] \
			|| PROBLEMS+=("no process of PM2 app(s) '$TUNNEL_APPS' under $UNIT_CG for $((now - since)) s: the tunnel is down, or renamed out of TUNNEL_APPS")
	fi
	status "$delegated" "$(procs "" | wc -l)" "$main_n" "$unit_high" "${unit_events:-unreadable}" \
		"$(json_list "${tunnel[@]}")" "${ppe[@]}"
	[ "${#PROBLEMS[@]}" = 0 ] || { printf 'pm2-split: %s\n' "${PROBLEMS[@]}" >&2; return 1; }
}

if [ "$once" = 1 ]; then pass; exit; fi
last=""
while :; do
	# A standing problem is logged when it starts and when it changes, not
	# every second; the status file always carries the current one. A move is
	# unique to its pid, so it is never swallowed by this.
	out=$(pass 2>&1) || true
	[ -n "$out" ] && [ "$out" != "$last" ] && echo "$out"
	last=$out
	sleep "$INTERVAL"
done
