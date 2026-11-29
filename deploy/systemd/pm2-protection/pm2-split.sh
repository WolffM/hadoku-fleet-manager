#!/usr/bin/env bash
# pm2-split: keep cardtable-ppe inside pm2-hadoku.service but OUT of prod's
# memory protection. Installed to /usr/local/sbin/pm2-split, run by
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
#   ├── main/   memory.min=max memory.low=max   the floor is prod's first
#   │           memory.high=max                 prod is never throttled
#   │           memory.swap.max=$MAIN_SWAP (0)  prod never swaps
#   └── ppe/    memory.min=0   memory.low=0     no floor of its own
#               memory.high=$PPE_HIGH           throttles itself, not prod
#               memory.swap.max=$PPE_SWAP       cannot fill the unit's 4 G swap
#
# In a host-wide reclaim, main/ takes the unit's floor first; ppe/ gets only
# what main/ leaves unclaimed (memory_recursiveprot).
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
bytes() { case "$1" in max | 0) echo "$1" ;; *) numfmt --from=iec "$1" ;; esac; }
WANT=(
	"main/memory.min=max" "main/memory.low=max" "main/memory.high=max" "main/memory.swap.max=$(bytes "$MAIN_SWAP")"
	"ppe/memory.min=0" "ppe/memory.low=0"
	"ppe/memory.high=$(bytes "$PPE_HIGH")" "ppe/memory.swap.max=$(bytes "$PPE_SWAP")"
)

app_of() { # pid -> the PM2 app name it inherited, or nothing
	tr '\0' '\n' 2>/dev/null <"$PROC_ROOT/$1/environ" | sed -n 's/^name=//p' | head -1
}
is_ppe() {
	local app
	app=$(app_of "$1")
	[ -n "$app" ] && [[ " $PPE_APPS " == *" $app "* ]]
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

status() { # delegated unitProcs mainProcs unitHigh unitHighEvents ppe-pids...
	local delegated=$1 unit_n=$2 main_n=$3 unit_high=$4 unit_events=$5 knobs="" kv f
	shift 5
	[ "$dry" = 1 ] && return
	for kv in "${WANT[@]}"; do
		f=${kv%%=*}
		knobs+="${knobs:+,}\"$f\":\"$(cat "$U/$f" 2>/dev/null || echo unreadable)\""
	done
	local ok=true
	[ "${#PROBLEMS[@]}" = 0 ] || ok=false
	mkdir -p "$(dirname "$STATUS_FILE")"
	printf '{"at":"%s","ok":%s,"unit":"%s","memoryDelegated":%s,"unitProcs":%s,"mainProcs":%s,"unitMemoryHigh":"%s","unitHighEvents":"%s","ppe":%s,"knobs":{%s},"problems":%s}\n' \
		"$(date -u +%FT%TZ)" "$ok" "$UNIT_CG" "$delegated" "$unit_n" "$main_n" "$unit_high" "$unit_events" \
		"$(json_list "$@")" "$knobs" \
		"$(json_list "${PROBLEMS[@]}")" >"$STATUS_FILE.tmp" && mv "$STATUS_FILE.tmp" "$STATUS_FILE"
}

pass() {
	PROBLEMS=()
	if [ ! -r "$U/cgroup.procs" ]; then
		PROBLEMS+=("$UNIT_CG is not running (no $U/cgroup.procs)")
		status false 0 0 unreadable unreadable
		echo "pm2-split: ${PROBLEMS[0]}" >&2
		return 1
	fi
	local pid sub kv f want got delegated=false
	[ "$dry" = 1 ] || mkdir -p "$U/main" "$U/ppe"

	# 1. Nothing may stay in the unit's own cgroup: cgroup v2 refuses to
	#    delegate a controller to children while their parent holds processes.
	for pid in $(procs ""); do
		if is_ppe "$pid"; then move "$pid" ppe "PPE, in the unit's own cgroup"; else move "$pid" main "in the unit's own cgroup"; fi
	done
	# 2. PPE that pm2 started since the last pass (it starts in main/ with pm2).
	for pid in $(procs main/); do
		is_ppe "$pid" && move "$pid" ppe "PPE, started in main/"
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
	local ppe=() main_n
	mapfile -t ppe < <(procs ppe/)
	main_n=$(procs main/ | wc -l)
	for pid in $(procs main/); do
		is_ppe "$pid" && PROBLEMS+=("PPE pid $pid still in main/")
	done
	status "$delegated" "$(procs "" | wc -l)" "$main_n" "$unit_high" "${unit_events:-unreadable}" "${ppe[@]}"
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
