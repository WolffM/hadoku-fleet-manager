#!/usr/bin/env bash
#
# Install hokon's user-manager tiers. Run as the desktop user (no root):
#
#   deploy/systemd/user-priority/install.sh [--dry-run]
#
# Under user@1000.service, highest first (docs/tools/slice.md, "Tiers"):
#
#   session.slice  kwin, plasma, pipewire       CPU/IO 1000  Min 1G  Low 2G
#   app.slice      Firefox, Discord, Konsole    CPU/IO 500   Min 7G  Low 8G, no caps
#     Firefox      app-firefox@<id>.service     CPU 1000 within app.slice
#   invoke.slice   InvokeAI                     CPU/IO 200   Low 16G, oomd omit
#   ci.slice       minted CI jobs               CPU/IO 25    oomd kill, io cap
#   agents.slice   every Claude session         CPU/IO 20    10 cores, High 28G / Max 36G,
#                                                            io cap, oomd kill
#
# The root half (the user tree's floor, the user@ oomd rule) is
# pm2-protection/install.sh and install-oomd-hardening.sh. Production
# (pm2-hadoku.service) outranks all of this from system.slice.
#
# Also dev-usage.timer: one sample a minute of what each repo's agent sessions
# and CI jobs use (docs/tools/slice.md, "Dev slices"). It records only.
#
# Live state, because daemon-reload neither re-weights existing cgroups nor
# moves running processes:
#   - set-property --runtime writes each tier's values, read from its files, to the live cgroups,
#     after clearing app.slice's runtime overrides from the old layout (its
#     memory and IO caps would otherwise outlive the files until reboot);
#   - panes still in app.slice and claude processes outside agents.slice are
#     adopted into agents.slice scopes. Nothing restarts. Moved panes keep the
#     tmux-spawn- prefix that memtriage and game-mode select on.
# --dry-run prints what would change and touches nothing. Idempotent.
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/.config/systemd/user"
B="/sys/fs/cgroup/user.slice/user-$(id -u).slice/user@$(id -u).service"
RUNTIME_CONTROL="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/systemd/user.control"

DRY=0
[ "${1:-}" = "--dry-run" ] && DRY=1

FILES=(
	session.slice.d/priority.conf
	app.slice.d/desktop.conf
	app-firefox@.service.d/priority.conf
	invoke.slice
	agents.slice
	tmux-spawn-.scope.d/placement.conf
	ci.slice.d/priority.conf ci.slice.d/oomd.conf ci.slice.d/io-cap.conf
	dev-usage.service dev-usage.timer
)
# The layout before 2026-11-30. Each one capped or weighted agents where the
# desktop and invoke also live; left behind, it would keep doing so.
RETIRED=(
	app.slice.d/protect.conf
	app.slice.d/io-cap.conf
	app.slice.d/memory-cap.conf
	app.slice.d/oomd.conf
	tmux-spawn-.scope.d/priority.conf
	invoke.slice.d/oomd.conf
)

for f in "${FILES[@]}"; do
	if [ "$DRY" = 1 ]; then
		if cmp -s "$SRC/$f" "$DEST/$f"; then echo "same    $DEST/$f"; else echo "would   $DEST/$f"; fi
		continue
	fi
	install -D -m 0644 "$SRC/$f" "$DEST/$f"
	echo "installed $DEST/$f"
done
for f in "${RETIRED[@]}"; do
	[ -e "$DEST/$f" ] || continue
	if [ "$DRY" = 1 ]; then echo "retire  $DEST/$f"; continue; fi
	rm "$DEST/$f"
	rmdir --ignore-fail-on-non-empty "$(dirname "$DEST/$f")"
	echo "retired $DEST/$f"
done

# Live sessions outside the tier: tmux scopes (server and panes) still in
# app.slice, and claude processes anywhere outside agents.slice.
stray_scopes() {
	local d
	for d in "$B"/app.slice/tmux-server-*.scope "$B"/app.slice/tmux-spawn-*.scope; do
		[ -s "$d/cgroup.procs" ] && echo "$d"
	done
	return 0
}
stray_claude() {
	local p
	for p in $(pgrep -x claude); do
		grep -q '/agents.slice/' "/proc/$p/cgroup" 2>/dev/null || echo "$p"
	done
	return 0
}

# Running Firefox instances: KDE starts each as a transient app-firefox@<id>.service.
firefox_units() {
	systemctl --user list-units --plain --no-legend --state=active 'app-firefox@*.service' | awk '{print $1}'
}

if [ "$DRY" = 1 ]; then
	echo "would move into agents.slice: $(stray_scopes | wc -l) tmux scopes, $(stray_claude | wc -l) claude sessions"
	systemctl --user show session.slice app.slice invoke.slice agents.slice \
		-p Id,CPUWeight,MemoryMin,MemoryLow,MemoryHigh,MemoryMax,IOReadBandwidthMax,IOWriteBandwidthMax
	for u in $(firefox_units); do echo "firefox $u $(systemctl --user show "$u" -p CPUWeight)"; done
	exit 0
fi

systemctl --user daemon-reload
systemctl --user enable --now dev-usage.timer
systemctl --user start agents.slice invoke.slice

# Runtime overrides (/run) and hand-set persistent ones (`set-property` without
# --runtime, ~/.config/systemd/user.control) of the two desktop tiers: both
# outrank or outlive these files, and the old values live in them.
rm -f "$RUNTIME_CONTROL"/app.slice.d/50-*.conf "$RUNTIME_CONTROL"/session.slice.d/50-*.conf \
	"$HOME"/.config/systemd/user.control/app.slice.d/50-*.conf \
	"$HOME"/.config/systemd/user.control/session.slice.d/50-*.conf
# The runtime values are the files' own [Slice] keys, read from them: one copy
# of each number. ManagedOOMPreference is a cgroup xattr, set below.
slice_props() { # file... (each read on its own: one sed stream would end the
	# first file's [Slice] range on the next file's header and skip its keys)
	local f
	for f in "$@"; do sed -n '/^\[Slice\]/,/^\[/{/^[A-Z][A-Za-z]*=/p}' "$f"; done |
		grep -v '^ManagedOOMPreference='
}
runtime() { # unit file... [-- extra property...]
	local unit=$1 files=() extra=() props
	shift
	while [ $# -gt 0 ] && [ "$1" != "--" ]; do files+=("$SRC/$1"); shift; done
	[ "${1:-}" = "--" ] && { shift; extra=("$@"); }
	mapfile -t props < <(slice_props "${files[@]}")
	systemctl --user set-property --runtime "$unit" "${props[@]}" "${extra[@]}"
}
runtime session.slice session.slice.d/priority.conf
# app.slice's old layout capped it; clear those caps on the live cgroup too.
runtime app.slice app.slice.d/desktop.conf -- \
	MemoryHigh=infinity MemoryMax=infinity MemorySwapMax=infinity IOReadBandwidthMax= IOWriteBandwidthMax=
# An emptied IOReadBandwidthMax= drops the setting from the unit but leaves the
# kernel's io.max line in place once a daemon-reload has passed (measured
# 2026-11-30: unit property empty, app.slice io.max still 150/60 MB/s). Lift
# each line on the cgroup itself.
while read -r dev _; do
	[ -n "$dev" ] && echo "$dev rbps=max wbps=max riops=max wiops=max" >"$B/app.slice/io.max"
done <"$B/app.slice/io.max"
runtime invoke.slice invoke.slice
mapfile -t ff_props < <(sed -n '/^\[Service\]/,/^\[/{/^[A-Z][A-Za-z]*=/p}' "$SRC/app-firefox@.service.d/priority.conf")
for u in $(firefox_units); do
	systemctl --user set-property --runtime "$u" "${ff_props[@]}"
done
runtime ci.slice ci.slice.d/priority.conf ci.slice.d/io-cap.conf
# ManagedOOMPreference is a cgroup xattr written when the unit is realized; a
# reload does not rewrite it on a live cgroup. invoke's scope gets it from
# start-invoke.sh on its next start.
for cg in "$B/invoke.slice" "$B"/invoke.slice/*.scope; do
	[ -d "$cg" ] && setfattr -n user.oomd_omit -v 1 "$cg"
done

# Adopt every process of a stray cgroup into a new transient scope in
# agents.slice. StartTransientUnit fails as a whole when one listed pid has
# exited meanwhile, so each attempt re-reads the list.
adopt() { # unit pids...
	local unit=$1
	shift
	busctl --user call org.freedesktop.systemd1 /org/freedesktop/systemd1 \
		org.freedesktop.systemd1.Manager StartTransientUnit 'ssa(sv)a(sa(sv))' \
		"$unit" fail 3 Slice s agents.slice CollectMode s inactive-or-failed PIDs au $# "$@" 0 >/dev/null
}
descendants() {
	local c
	for c in $(pgrep -P "$1"); do
		echo "$c"
		descendants "$c"
	done
}
moved=0
for d in $(stray_scopes); do
	base=$(basename "$d" .scope)
	for try in 1 2 3; do
		pids=$(cat "$d/cgroup.procs" 2>/dev/null) || break
		[ -n "$pids" ] || break
		# shellcheck disable=SC2086 # one pid per word
		adopt "$base-a$try.scope" $pids && moved=$((moved + 1)) || true
	done
done
for p in $(stray_claude); do
	for try in 1 2 3; do
		[ -d "/proc/$p" ] || break
		# shellcheck disable=SC2046 # one pid per word
		adopt "claude-$p-a$try.scope" "$p" $(descendants "$p") && { moved=$((moved + 1)); break; } || true
	done
done
echo "moved $moved cgroups/sessions into agents.slice"

rc=0
for s in session app invoke agents; do
	echo "$s.slice  cpu.weight=$(cat "$B/$s.slice/cpu.weight") memory.min=$(cat "$B/$s.slice/memory.min") memory.low=$(cat "$B/$s.slice/memory.low") memory.high=$(cat "$B/$s.slice/memory.high") memory.max=$(cat "$B/$s.slice/memory.max") io.max=$(cat "$B/$s.slice/io.max" | tr '\n' ' ')"
done
echo "ci.slice      cpu.weight=$(cat "$B/ci.slice/cpu.weight" 2>/dev/null || echo 'n/a (inactive)') io.max=$(cat "$B/ci.slice/io.max" 2>/dev/null || echo 'n/a')"
for u in $(firefox_units); do
	w=$(cat "$B/app.slice/$u/cpu.weight" 2>/dev/null || echo missing)
	echo "$u  cpu.weight=$w"
	[ "$w" = "${ff_props[0]#CPUWeight=}" ] || { echo "FAIL: $u cpu.weight is $w" >&2; rc=1; }
done
echo "dev-usage.timer $(systemctl --user is-active dev-usage.timer)"
[ "$(cat "$B/app.slice/memory.high")" = max ] || { echo "FAIL: app.slice still has memory.high" >&2; rc=1; }
[ -z "$(cat "$B/app.slice/io.max")" ] || { echo "FAIL: app.slice still has io.max" >&2; rc=1; }
left_scopes=$(stray_scopes | wc -l) left_claude=$(stray_claude | wc -l)
[ "$left_scopes" -eq 0 ] && [ "$left_claude" -eq 0 ] ||
	{ echo "FAIL: still outside agents.slice: $left_scopes tmux scopes, $left_claude claude sessions" >&2; rc=1; }
oomctl | grep -A2 "user@$(id -u).service/agents.slice$" || echo "oomd: agents.slice not monitored yet"
exit "$rc"
