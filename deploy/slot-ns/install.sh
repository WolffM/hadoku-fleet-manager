#!/bin/sh
# Install the slot-namespace grant on ONE node (fleet-manager#206). Run as root
# on that node, from a directory holding this file and `fleet-slot-ns`:
#
#   sudo sh install.sh <ci-user>             report what it would change; writes nothing
#   sudo sh install.sh --confirm <ci-user>   install, then prove it by running it
#   sudo sh install.sh --remove <ci-user>    take it out again
#
# WHAT IT WRITES, all of it:
#
#   /usr/local/sbin/fleet-slot-ns   the helper beside this file, root:root 0755
#   /opt/fleet-cargo-home            an empty directory, root:root 0555
#   /etc/sudoers.d/fleet-slot-ns    two lines, root:root 0440:
#
#       <ci-user> ALL=(root) NOPASSWD: /usr/local/sbin/fleet-slot-ns
#       Defaults!/usr/local/sbin/fleet-slot-ns !pam_session, !pam_setcred, !use_pty
#
# The first line is the grant: the CI user may run that one file as root, and
# the file itself decides what it will do (read it; it is 100 lines). The
# second makes sudo exec the helper instead of forking a monitor around it:
# no PAM session to close and no pty, so the runner keeps the unit's pid and
# its journal pipe, and no root-owned process is left in the unit.
#
# NOTHING CHANGES FOR A JOB UNTIL THE CONTROLLER IS TOLD. The mint path uses the
# helper only on a node whose manifest entry says `"sharedCargoHome": true`,
# and even then only when its provision step has just run the helper and seen
# it work. Installing this is the first of two keys.
#
# A SUCCESSFUL COPY PROVES NOTHING, so --confirm ends by RUNNING the helper as
# the CI user and reading back what that process sees. It exits non-zero if the
# grant is not live, or if it is wider than this file says.
set -u

HELPER=/usr/local/sbin/fleet-slot-ns
MOUNT_POINT=/opt/fleet-cargo-home
SUDOERS=/etc/sudoers.d/fleet-slot-ns
SRC=$(cd "$(dirname "$0")" && pwd)

mode=report
case "${1-}" in
--confirm) mode=confirm; shift ;;
--remove) mode=remove; shift ;;
esac
user=${1-}
case "$user" in
'' | -* | *[!a-z0-9_-]*) echo "usage: sudo sh install.sh [--confirm|--remove] <ci-user>" >&2; exit 2 ;;
esac

[ "$(id -u)" = 0 ] || { echo "must run as root: sudo sh $0 $*" >&2; exit 1; }
uid=$(id -u "$user" 2>/dev/null) || { echo "no such user: $user" >&2; exit 1; }
[ "$uid" != 0 ] || { echo "$user is root; the grant is for the CI user" >&2; exit 1; }
home=$(getent passwd "$user" | cut -d: -f6)

rc=0
fail() { echo "  FAIL: $*" >&2; rc=1; }
say() { echo "  $*"; }

want_sudoers() {
	printf '%s ALL=(root) NOPASSWD: %s\n' "$user" "$HELPER"
	printf 'Defaults!%s !pam_session, !pam_setcred, !use_pty\n' "$HELPER"
}

# --- what is there now -------------------------------------------------------
state() {
	if [ -f "$HELPER" ] && cmp -s "$SRC/fleet-slot-ns" "$HELPER"; then say "helper: installed, same as this copy"
	elif [ -f "$HELPER" ]; then say "helper: installed, DIFFERS from this copy"
	else say "helper: not installed"; fi
	if [ -d "$MOUNT_POINT" ]; then say "mount point: $(stat -c '%U:%G %a' "$MOUNT_POINT") $MOUNT_POINT"
	else say "mount point: missing"; fi
	if [ -f "$SUDOERS" ] && [ "$(cat "$SUDOERS")" = "$(want_sudoers)" ]; then say "sudoers: installed for $user"
	elif [ -f "$SUDOERS" ]; then say "sudoers: present, DIFFERS (it reads: $(tr '\n' '|' <"$SUDOERS"))"
	else say "sudoers: not installed"; fi
}

echo "slot-ns grant on $(hostname -s) for $user (uid $uid):"
state

for t in sudo visudo unshare setpriv prlimit mount getent runuser cmp; do
	command -v "$t" >/dev/null 2>&1 || fail "$t is not installed"
done
[ -f "$SRC/fleet-slot-ns" ] || fail "no fleet-slot-ns beside this script ($SRC)"
[ "$rc" = 0 ] || exit "$rc"

case "$mode" in
report)
	echo "would install (nothing written; --confirm does it):"
	say "$HELPER  <- $SRC/fleet-slot-ns"
	say "$MOUNT_POINT  root:root 0555, empty"
	say "$SUDOERS:"
	want_sudoers | sed 's/^/      /'
	exit 0
	;;
remove)
	rm -f "$SUDOERS" "$HELPER"
	rmdir "$MOUNT_POINT" 2>/dev/null || [ ! -e "$MOUNT_POINT" ] || fail "$MOUNT_POINT is not empty; left in place"
	echo "after --remove:"
	state
	if runuser -u "$user" -- sudo -n "$HELPER" jit/slot0 0 0 -- /bin/true 2>/dev/null; then
		fail "$user can still run the helper"
	fi
	exit "$rc"
	;;
esac

# --- install -----------------------------------------------------------------
install -o root -g root -m 0755 "$SRC/fleet-slot-ns" "$HELPER" || fail "could not install $HELPER"
install -d -o root -g root -m 0555 "$MOUNT_POINT" || fail "could not create $MOUNT_POINT"
[ -z "$(ls -A "$MOUNT_POINT" 2>/dev/null)" ] || fail "$MOUNT_POINT is not empty: $(ls -A "$MOUNT_POINT" | head -3 | tr '\n' ' ')"

# Checked by visudo BEFORE it is in place: a sudoers file that does not parse
# locks sudo for everyone on the node.
tmp=$(mktemp /etc/sudoers.d/.fleet-slot-ns.XXXXXX) || { fail "could not create a temp file in /etc/sudoers.d"; exit "$rc"; }
want_sudoers >"$tmp"
chmod 0440 "$tmp"
if visudo -cf "$tmp" >/dev/null 2>&1; then
	mv -f "$tmp" "$SUDOERS" || fail "could not move the sudoers file into place"
else
	rm -f "$tmp"
	fail "visudo refused the sudoers lines; nothing installed there"
fi
[ "$rc" = 0 ] || exit "$rc"

# --- prove it, by running it -------------------------------------------------
# slot0's cargo directory is the one every provision creates; making it here is
# what the next mint would do anyway.
slot=$home/.hadoku/jit/slot0
runuser -u "$user" -- mkdir -p "$slot/cargo" || fail "could not create $slot/cargo as $user"
probe=.slot-ns-install-probe.$$
got=$(runuser -u "$user" -- sudo -n "$HELPER" jit/slot0 0 unlimited -- /bin/sh -c "
	: >'$MOUNT_POINT/$probe' || exit 1
	echo \"euid=\$(id -u) ruid=\$(id -ru) owner=\$(stat -c %U /etc/passwd) caps=\$(sed -n 's/^CapEff:[[:space:]]*//p' /proc/self/status)\"
" 2>&1)
case "$got" in
"euid=$uid ruid=$uid owner=root caps=0000000000000000") say "runs as $user, no capabilities, /etc/passwd still root's" ;;
*) fail "the helper did not come back as $user with nothing extra: $got" ;;
esac
if [ -f "$slot/cargo/$probe" ]; then say "the fixed path is slot0's own cargo directory"
else fail "a file written at $MOUNT_POINT did not land in $slot/cargo"; fi
rm -f "$slot/cargo/$probe"
[ -z "$(ls -A "$MOUNT_POINT" 2>/dev/null)" ] || fail "the bind leaked out: $MOUNT_POINT is not empty on the host"
# The grant is this one file. Anything else must still ask for a password.
if runuser -u "$user" -- sudo -n /bin/true 2>/dev/null; then
	fail "$user can run OTHER commands through sudo without a password (not from this file; read 'sudo -l -U $user')"
else
	say "$user can run nothing else through sudo"
fi
for bad in 'jit/../../etc' 'jit/slot0/../slot1' '/etc' 'warm'; do
	if runuser -u "$user" -- sudo -n "$HELPER" "$bad" 0 0 -- /bin/true 2>/dev/null; then
		fail "the helper accepted the slot '$bad'"
	fi
done

echo "after --confirm:"
state
[ "$rc" = 0 ] && echo "OK: the grant is live on $(hostname -s). No job uses it until the node's manifest entry says so."
exit "$rc"
