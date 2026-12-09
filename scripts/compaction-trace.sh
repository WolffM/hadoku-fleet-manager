#!/usr/bin/env bash
# compaction-trace.sh: which task starts the production host's memory
# compactions (hadoku_site#704, built by hadoku_site#807).
#
# THE FAILURE IT CATCHES. Production stalls on direct compaction, not on a
# lack of memory: MemAvailable 20-33 GB while 83% of prod's stall time sits in
# 50-590 compaction stalls (measured 2026-12-02), and 97% of the host's
# compactions since boot failed (/proc/vmstat compact_fail 3,399,341 of
# compact_stall 3,513,716 on 2026-12-09). What decides the THP/defrag change
# is WHICH task's high-order allocations start them, and only tracefs can say,
# which is root-only. The operator cannot run a trace by hand while the
# warning fires, so the host-pressure warning (src/host-pressure.ts) runs this
# by itself through a one-verb sudo grant.
#
# WHO READS IT. Each capture is a file in /var/log/compaction-trace/ (0644)
# and a quiet ledger row (`alert.mgmt.host-pressure-trace`) naming that file
# and its top three tasks. The session working hadoku_site#704 reads them and
# puts the THP/defrag choice back to the operator. Nothing here changes a THP
# or compaction setting.
#
#   compaction-trace.sh capture   (root, through the grant) one bounded,
#                       read-only capture: enable compaction/
#                       mm_compaction_begin and compaction/
#                       mm_compaction_try_to_compact_pages for $SECONDS_ s,
#                       then put both back as it found them, on every exit.
#                       Prints the summary and keeps it in $OUT.
#                       Exit 75 = busy or rate-limited: nothing was traced.
#   compaction-trace.sh status    no root: installed, grant, last capture
#   compaction-trace.sh sudoers-line USER   no root: the grant line install writes
#   compaction-trace.sh install   ONCE, as root via sudo: put this script at
#                       /usr/local/sbin/compaction-trace (root-owned) and let
#                       the sudo-ing user run exactly `compaction-trace
#                       capture` without a password, validated by
#                       `visudo -cqf`. Re-running it rewrites both.
#   compaction-trace.sh uninstall (root) remove both; keeps $OUT.
#
# THE BOUNDS, enforced here on the root side, so no caller can widen them:
#   - `capture` takes no argument, so the grant is one fixed command line;
#   - one capture at a time (flock on $RUN/lock), a second one exits 75;
#   - at most one capture START per $MIN_GAP_S (1 h), counted from the start
#     of the last one whether it succeeded or not, so a flapping warning (up
#     to 58 memory entries a day, 12-06) traces at most 24 x 90 s a day;
#   - $SECONDS_ is fixed (90 s); the trace is read-only (two tracepoints).
#
# CLEANUP ON EVERY EXIT. Before touching tracefs it writes what it found
# (tracing_on and each event's enable) to $RUN/active; an EXIT trap (INT, TERM
# and HUP exit through it) restores those values, clears the buffer and
# removes the marker. A SIGKILL skips the trap, so the next capture finds the
# marker and restores from it first; `status` reports a leftover marker.
#
# It uses the TOP-LEVEL trace buffer and clears it at start and end: nothing
# else traces on the production host, and a clear is the one way to read a
# window that holds only this capture. The buffer keeps the kernel's default
# size (1.4 MB per CPU once first used); a capture that overflows it says so
# in its `lost=` count rather than growing it.
#
# TESTS (scripts/compaction-trace.test.mjs) run it as a non-root user against
# a fake tracefs: COMPACTION_TRACE_FAKE_ROOT stands in for `/`, and the
# COMPACTION_TRACE_SECONDS / _MIN_GAP_S overrides are honoured only then. As
# root every override is ignored (sudo's env_reset strips them anyway).
set -euo pipefail

BIN=/usr/local/sbin/compaction-trace
SUDOERS=/etc/sudoers.d/compaction-trace
KEEP=100
EVENTS="mm_compaction_begin mm_compaction_try_to_compact_pages"

R=
SECONDS_=90
MIN_GAP_S=3600
if [ "$(id -u)" != 0 ] && [ -n "${COMPACTION_TRACE_FAKE_ROOT:-}" ]; then
	R=$COMPACTION_TRACE_FAKE_ROOT
	SECONDS_=${COMPACTION_TRACE_SECONDS:-$SECONDS_}
	MIN_GAP_S=${COMPACTION_TRACE_MIN_GAP_S:-$MIN_GAP_S}
fi
TRACEFS=$R/sys/kernel/tracing
PROC=$R/proc
RUN=$R/run/compaction-trace
OUT=$R/var/log/compaction-trace

SLEEPER=
die() { echo "compaction-trace: $*" >&2; exit 1; }
busy() { echo "compaction-trace: $*" >&2; exit 75; }
need_root() { [ "$(id -u)" = 0 ] || die "'$1' needs root"; }
ev() { echo "$TRACEFS/events/compaction/$1"; }
vm() { awk -v k="$1" '$1==k{print $2}' "$PROC/vmstat"; }

# Put back what $RUN/active recorded, clear the buffer, drop the marker. Best
# effort: one failed write must not stop the others.
restore() {
	set +e
	[ -z "$SLEEPER" ] || kill "$SLEEPER" 2>/dev/null
	[ -f "$RUN/active" ] || { set -e; return 0; }
	local key val
	while read -r key val; do
		case "$key" in
		tracing_on) echo "$val" >"$TRACEFS/tracing_on" ;;
		mm_compaction_*) echo "$val" >"$(ev "$key")/enable" ;;
		esac
	done <"$RUN/active"
	: >"$TRACEFS/trace"
	rm -f "$RUN/active" "$RUN/trace.raw"
	set -e
}

# The raw trace on stdin -> "pid<TAB>comm<TAB>begin<TAB>direct<TAB>orders",
# one line per task. POSIX awk only (hokon's awk is mawk).
aggregate() {
	awk '
	/^#/ { next }
	{
		if (!match($0, / +\[[0-9]+\] /)) next
		head = substr($0, 1, RSTART - 1)
		sub(/^ +/, "", head)
		sub(/ +\( *[0-9-]+\)$/, "", head)
		n = length(head)
		while (n > 0 && substr(head, n, 1) != "-") n--
		if (n == 0) next
		comm = substr(head, 1, n - 1); pid = substr(head, n + 1)
		gsub(/\t/, " ", comm)
		if (!(pid in name)) name[pid] = comm
		if (index($0, ": mm_compaction_begin:")) begin[pid]++
		else if (index($0, ": mm_compaction_try_to_compact_pages:")) {
			direct[pid]++
			o = "?"
			if (match($0, /order=[0-9]+/)) o = substr($0, RSTART + 6, RLENGTH - 6)
			orders[pid "," o]++
		} else next
		seen[pid] = 1
	}
	END {
		for (k in orders) {
			split(k, p, ",")
			ol[p[1]] = ol[p[1]] (ol[p[1]] == "" ? "" : " ") p[2] ":" orders[k]
		}
		for (pid in seen)
			printf "%s\t%s\t%d\t%d\t%s\n", pid, name[pid], begin[pid], direct[pid], (ol[pid] == "" ? "-" : ol[pid])
	}'
}

# The "# entries-in-buffer/entries-written: A/B" header -> B - A, events lost.
lost_events() {
	awk -F'[ :/]+' '/^# entries-in-buffer\/entries-written:/ { for (i = 1; i <= NF; i++) if ($i ~ /^[0-9]+$/) v[++n] = $i } END { print (n >= 2 ? v[2] - v[1] : "unknown") }' "$1"
}

capture() {
	[ -n "$R" ] || need_root capture
	mkdir -p "$RUN" "$OUT"
	chmod 0755 "$OUT"
	exec 9>"$RUN/lock"
	flock -n 9 || busy "busy: another capture is running"
	local now last
	now=$(date +%s)
	last=$(cat "$RUN/last-start" 2>/dev/null || echo 0)
	if [ $((now - last)) -lt "$MIN_GAP_S" ]; then
		busy "rate-limited: the last capture started $((now - last)) s ago (at most one per ${MIN_GAP_S} s)"
	fi
	if [ -f "$RUN/active" ]; then
		echo "compaction-trace: a capture was killed before its cleanup; restoring what it found" >&2
		restore
	fi
	echo "$now" >"$RUN/last-start"
	local e
	for e in $EVENTS; do [ -w "$(ev "$e")/enable" ] || die "no tracepoint $(ev "$e") on this kernel"; done

	{
		echo "tracing_on $(cat "$TRACEFS/tracing_on")"
		for e in $EVENTS; do echo "$e $(cat "$(ev "$e")/enable")"; done
	} >"$RUN/active.tmp"
	mv "$RUN/active.tmp" "$RUN/active"
	trap restore EXIT
	trap 'exit 129' HUP
	trap 'exit 130' INT
	trap 'exit 143' TERM

	local s0 f0 ok0 start
	s0=$(vm compact_stall); f0=$(vm compact_fail); ok0=$(vm compact_success)
	start=$(date -u +%Y-%m-%dT%H:%M:%SZ)
	: >"$TRACEFS/trace"
	for e in $EVENTS; do echo 1 >"$(ev "$e")/enable"; done
	echo 1 >"$TRACEFS/tracing_on"
	# In the background and waited for: bash runs a TERM/INT/HUP trap only once
	# the foreground command returns, and `wait` returns at once on a signal.
	sleep "$SECONDS_" &
	SLEEPER=$!
	wait "$SLEEPER"
	SLEEPER=
	# Close the window before reading it.
	for e in $EVENTS; do echo 0 >"$(ev "$e")/enable"; done
	cat "$TRACEFS/trace" >"$RUN/trace.raw"

	local stamp file tmp rows
	stamp=$(date -u +%Y%m%dT%H%M%SZ)
	file="$OUT/$stamp.tsv"
	tmp="$OUT/.$stamp.tmp"
	rows=$(aggregate <"$RUN/trace.raw" | sort -t "$(printf '\t')" -k4,4nr -k3,3nr -k1,1n | awk 'NR <= 50')
	{
		echo "# compaction-trace v1: per task, compactions started in its context"
		echo "# file $file"
		echo "# window $start ${SECONDS_}s"
		echo "# events begin=$(grep -c ': mm_compaction_begin:' "$RUN/trace.raw" || true) direct=$(grep -c ': mm_compaction_try_to_compact_pages:' "$RUN/trace.raw" || true) lost=$(lost_events "$RUN/trace.raw")"
		echo "# vmstat compact_stall +$(($(vm compact_stall) - s0)) compact_fail +$(($(vm compact_fail) - f0)) compact_success +$(($(vm compact_success) - ok0))"
		printf 'direct\tbegin\torders\tpid\tcomm\tcgroup\n'
		local pid comm begin direct orders cg
		while IFS="$(printf '\t')" read -r pid comm begin direct orders; do
			[ -n "$pid" ] || continue
			if [ "$comm" = "<...>" ] && [ -r "$PROC/$pid/comm" ]; then comm=$(cat "$PROC/$pid/comm"); fi
			cg=$(sed -n 's/^0:://p' "$PROC/$pid/cgroup" 2>/dev/null || true)
			printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$direct" "$begin" "$orders" "$pid" "$comm" "${cg:-gone}"
		done <<<"$rows"
	} >"$tmp"
	chmod 0644 "$tmp"
	mv "$tmp" "$file"
	# Keep the newest $KEEP.
	ls -1 "$OUT"/*.tsv 2>/dev/null | sort | head -n "-$KEEP" | xargs -r rm -f
	cat "$file"
}

sudoers_line() {
	[ -n "${1:-}" ] || die "sudoers-line needs the user"
	echo "$1 ALL=(root) NOPASSWD: $BIN capture"
}

status() {
	if [ -x "$BIN" ]; then echo "installed: $BIN"; else echo "not installed: $BIN"; fi
	# The NOPASSWD line itself: a password-only `ALL` rule also "allows" the
	# command, but sudo -n from mgmt-api cannot use it.
	if sudo -n -l 2>/dev/null | grep -qF "NOPASSWD: $BIN capture"; then
		echo "grant: $BIN capture"
	else
		echo "grant: none (no NOPASSWD line for $BIN capture)"
	fi
	local last
	last=$(ls -1 "$OUT"/*.tsv 2>/dev/null | sort | tail -n 1 || true)
	echo "last capture: ${last:-none}"
	if [ -f "$RUN/active" ]; then echo "LEFTOVER: $RUN/active exists; the next capture restores it"; fi
}

verb=${1:-status}
case "$verb" in
capture | status | install | uninstall) [ $# -le 1 ] || die "'$verb' takes no argument" ;;
esac
case "$verb" in
capture) capture ;;
status) status ;;
sudoers-line) sudoers_line "${2:-}" ;;
install)
	need_root install
	user=${SUDO_USER:-}
	[ -n "$user" ] && [ "$user" != root ] || die "run install through sudo, so it knows whose grant to write"
	tmp=$(mktemp)
	sudoers_line "$user" >"$tmp"
	visudo -cqf "$tmp" || { rm -f "$tmp"; die "the sudoers line did not validate"; }
	install -o root -g root -m 0755 "$0" "$BIN"
	install -o root -g root -m 0440 "$tmp" "$SUDOERS"
	rm -f "$tmp"
	install -d -o root -g root -m 0755 "$OUT"
	echo "installed $BIN and $SUDOERS for $user"
	echo "grant: $BIN capture"
	echo "nothing is traced until the host-pressure warning runs a capture; THP and compaction settings are unchanged"
	;;
uninstall)
	need_root uninstall
	rm -f "$BIN" "$SUDOERS"
	echo "removed $BIN and $SUDOERS; kept $OUT"
	;;
*) die "unknown verb '$verb' (capture | status | sudoers-line USER | install | uninstall)" ;;
esac
