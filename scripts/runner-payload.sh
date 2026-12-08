#!/usr/bin/env bash
# runner-payload — the runner payload both minters build their slots from.
#
# A LIBRARY, never run on its own. It defines functions and nothing else, and
# `nodeScript()` (src/runners/node-script.ts) sends it ahead of
# jit-provision.sh or warm-provision.sh in the one command the controller runs
# on a node. Neither minter is kept on the node: the text travels with every
# mint, so the code a node runs is always the code the controller holds.
#
# The caller sets, before calling payload_ensure / payload_link:
#   PAYLOAD             the shared tree, ~/.hadoku/jit/payload
#   FAILP               the failure prefix its caller parses (SLOT-FAIL / WARM-FAIL)
#   RUNNER_TARBALL_URL  optional; the release the caller resolved
#
# Until 2026-10-27 these functions were pasted into both minters, with a
# comment naming a guard test that did not exist. They had already been edited
# twice in lockstep (fleet-manager#1).
#
#
# THE PAYLOAD FOLLOWS THE RELEASE (fleet-manager#1). It used to be built once
# and never again: on 2026-10-24 five nodes were minting every job from a
# 2.336.0 payload built 2026-07-20, against a 2.338.1 release, and only a
# preflight sample of whichever jit-* happened to be registered noticed. The
# caller resolves RUNNER_TARBALL_URL on every mint (runnerTarballUrl, cached
# 24h), and the file name carries the version. A payload BEHIND it is
# rebuilt here: fetched into a staging tree, proved to run at that version,
# and swapped in with two renames. Never a downgrade: a cached URL a day old
# must not undo a newer payload.
#
# UNDER A LOCK, because two mints on one node can both see a stale payload, and
# a mint that read the tree between the two renames would find nothing.
#
# A SLOT LINKED TO AN OLD PAYLOAD IS RELINKED, not refused. Slots are reused,
# and each one's bin/externals are hardlinks into the payload it was built
# from. After a swap every existing slot's inode differs, and the hardlink
# assertion below used to fail every mint on the node until someone cleared
# them. A slot is only ever handed to this script idle, so its bin/externals
# are replaced and its _work cache is kept. Running listeners hold the old
# inodes open, so removing the old tree does not touch them.
payload_want() {
	case "${RUNNER_TARBALL_URL:-}" in
	*/actions-runner-linux-x64-*.tar.gz)
		pw=${RUNNER_TARBALL_URL##*/actions-runner-linux-x64-}
		printf '%s' "${pw%.tar.gz}"
		;;
	esac
}
payload_fetch() { # $1 = destination tree; unpacks the release there, dereferenced
	pf_stage="$1.staging"
	rm -rf "$pf_stage" "$1"
	mkdir -p "$pf_stage" "$1" || return 1
	if ! curl -fsSL --retry 3 --retry-delay 2 --max-time 600 "$RUNNER_TARBALL_URL" |
		tar -xz -C "$pf_stage" 2>/dev/null; then
		rm -rf "$pf_stage" "$1"
		return 1
	fi
	# -L: inside a release `bin` and `externals` are symlinks to
	# bin.<version>/externals.<version>; copying the links yields an empty tree
	# that still passes a cursory `-x` look. Caught exactly that way 2026-08-26.
	if [ ! -x "$pf_stage/bin/Runner.Listener" ] ||
		! cp -aL "$pf_stage/bin" "$pf_stage/externals" "$1/" 2>/dev/null; then
		rm -rf "$pf_stage" "$1"
		return 1
	fi
	rm -rf "$pf_stage"
}
payload_ensure() { # -> 0 with $PAYLOAD runnable, or prints <FAILP> <reason> and returns 1
	pdir=$(dirname "$PAYLOAD")
	mkdir -p "$pdir" || { echo "$FAILP cannot create $pdir"; return 1; }
	exec 8>"$pdir/.payload.lock" || { echo "$FAILP cannot open $pdir/.payload.lock"; return 1; }
	flock -w 300 8 || { echo "$FAILP the payload lock was held for 300s — another mint is building it"; return 1; }
	if [ ! -x "$PAYLOAD/bin/Runner.Listener" ]; then
		src=""
		for d in "$HOME"/runners/actions-runner-*/ "$HOME"/actions-runner-*/ "$HOME"/actions-runner/; do
			d=${d%/}
			[ -x "$d/bin/Runner.Listener" ] || continue
			src="$d"
			break
		done
		if [ -n "$src" ]; then
			mkdir -p "$PAYLOAD" && cp -aL "$src/bin" "$src/externals" "$PAYLOAD/" 2>/dev/null ||
				{ echo "$FAILP payload copy from $src failed"; return 1; }
		elif [ -n "${RUNNER_TARBALL_URL:-}" ]; then
			payload_fetch "$PAYLOAD" || { echo "$FAILP could not fetch or unpack a runner release"; return 1; }
			echo "PAYLOAD-BOOTSTRAP fetched a runner release; this node had no standing install"
		else
			echo "$FAILP no runner install to source a payload from, and no RUNNER_TARBALL_URL"
			return 1
		fi
	fi
	have=$("$PAYLOAD/bin/Runner.Listener" --version 2>/dev/null | head -1)
	want=$(payload_want)
	if [ -n "$have" ] && [ -n "$want" ] && [ "$have" != "$want" ] &&
		[ "$(printf '%s\n%s\n' "$have" "$want" | sort -V | head -1)" = "$have" ]; then
		next="$pdir/payload.next.$$"
		if payload_fetch "$next" &&
			[ "$("$next/bin/Runner.Listener" --version 2>/dev/null | head -1)" = "$want" ]; then
			old="$pdir/payload.old.$$"
			if mv "$PAYLOAD" "$old" && mv "$next" "$PAYLOAD"; then
				rm -rf "$old"
				echo "PAYLOAD-REFRESHED $have -> $want"
			else
				[ -d "$PAYLOAD" ] || mv "$old" "$PAYLOAD"
				rm -rf "$next"
				echo "PAYLOAD-REFRESH-FAILED $have, wanted $want: the swap failed; kept $have"
			fi
		else
			# Not fatal: the old payload still runs, and preflight's jit-payload
			# finding names a node that stays behind.
			rm -rf "$next"
			echo "PAYLOAD-REFRESH-FAILED $have, wanted $want: the release did not fetch or run; kept $have"
		fi
	fi
	flock -u 8
	return 0
}
payload_link() { # $1 = an IDLE slot: give it bin/externals hardlinked to the current payload
	pl_p=$(stat -c %i "$PAYLOAD/bin/Runner.Listener" 2>/dev/null)
	pl_s=$(stat -c %i "$1/bin/Runner.Listener" 2>/dev/null)
	if [ ! -x "$1/bin/Runner.Listener" ]; then
		rm -rf "$1"
		mkdir -p "$1"
	elif [ "$pl_p" = "$pl_s" ]; then
		return 0
	else
		rm -rf "$1/bin" "$1/externals"
		echo "SLOT-RELINKED $1 (it was built from an older payload)"
	fi
	cp -al "$PAYLOAD/bin" "$PAYLOAD/externals" "$1/" 2>/dev/null ||
		{ echo "$FAILP hardlink copy into $1 failed"; return 1; }
}

# A CARGO HOME OF THE SLOT'S OWN (fleet-manager#200). Every slot on a node used
# to share ~/.cargo, and rust-cache's post step cleans the CARGO_HOME it runs
# in: `cleanRegistry` deletes every non-`-sys` crate under registry/src,
# `cleanGit` every git checkout the saving job did not use, `cleanBin` the bin
# directory. On 2026-12-02 a bomberman publish-game in claw-9's slot1 cleaned
# the registry 3 s before game-check in slot0 needed bevy_image's sources, and
# game-check failed on a missing dep-info file. No rust-cache input stops
# cleanGit, so the fix is the home, not a setting in each repo.
#
# `cargo install` still lands in ~/.cargo/bin (CARGO_INSTALL_ROOT): workflows
# put that directory on PATH and expect tools there, and rustup's proxies
# (reached through /usr/local/bin) never read CARGO_HOME to find a toolchain.
# Written on every provision, so a slot minted before this picks it up.
#
# ONE PATH FOR ALL OF THEM (fleet-manager#206). Cargo fingerprints a registry
# crate by the absolute path of its source, which is under CARGO_HOME, so a
# home per slot meant a target cache built in slot0 recompiled every dependency
# in slot1. With SLOT_NS=1 (the node's manifest `sharedCargoHome`) the slot's
# .env names /opt/fleet-cargo-home instead, and the controller starts the unit
# through the root-owned helper deploy/slot-ns/fleet-slot-ns, which binds this
# slot's own directory on that path inside the unit's mount namespace. The
# directories stay separate; only the path is shared.
#
# The .env line and the unit's command must agree, so both follow ONE fact:
# the helper was RUN here, just now, and the path it gave was this slot's
# directory. `SLOT-NS-OK` says so and the controller wraps the unit only on
# that line. Asked for and not available prints `SLOT-NS-UNAVAILABLE <why>`
# and the slot keeps its own path: the job runs, with a colder cache.
slot_cargo_env() { # $1 = the slot directory, whose .env gets the two lines
	mkdir -p "$1/cargo" || { echo "$FAILP could not create $1/cargo"; return 1; }
	sce_home=$1/cargo
	if [ "${SLOT_NS:-}" = 1 ]; then
		sce_mount=/opt/fleet-cargo-home
		# The helper names a slot by the last two parts of its path (jit/slot<N>,
		# warm/listener) and looks for it under the caller's own state directory;
		# `-ef` below is what proves it found THIS one. The two zeroes are the
		# core limit for this probe alone.
		sce_name=$(basename "$(dirname "$1")")/$(basename "$1")
		# shellcheck disable=SC2016  # $1 and $2 are for the shell the helper starts
		sce_got=$(sudo -n /usr/local/sbin/fleet-slot-ns "$sce_name" 0 0 -- /bin/sh -c \
			'[ -w "$1" ] && [ "$1" -ef "$2" ] && echo SLOT-NS-PROBE-OK' sh "$sce_mount" "$1/cargo" 2>&1 | head -1)
		if [ "$sce_got" = SLOT-NS-PROBE-OK ]; then
			sce_home=$sce_mount
			echo "SLOT-NS-OK $sce_mount"
		else
			echo "SLOT-NS-UNAVAILABLE ${sce_got:-the helper did not find this slot at the shared path}"
		fi
	fi
	touch "$1/.env"
	grep -v -e '^CARGO_HOME=' -e '^CARGO_INSTALL_ROOT=' "$1/.env" >"$1/.env.tmp" 2>/dev/null || : >"$1/.env.tmp"
	mv "$1/.env.tmp" "$1/.env"
	printf 'CARGO_HOME=%s\nCARGO_INSTALL_ROOT=%s\n' "$sce_home" "$HOME/.cargo" >>"$1/.env"
}

# THE NODE'S PACE (fleet-manager#68). The node's measured speed, from the
# dispatcher's speed model at mint time: `factorOf`, 1.0 typical, higher
# slower, and the tier (normal|slow|unknown). A job reads them from its env to
# scale a fixed time budget, by max(1, HOST_PACE). Written only when the mint
# carried one, and only in a form the dispatcher could have sent; anything else
# leaves the slot's .env as it was rather than handing a job a string.
#
# Both minters carried their own copy of this until 2026-12-08
# (fleet-manager#234), and only the JIT one was ever run by a test.
slot_pace_env() { # $1 = the slot directory, whose .env gets the two lines
	[ -n "${HOST_PACE:-}" ] || return 0
	[[ "$HOST_PACE" =~ ^[0-9]{1,2}\.[0-9]{2}$ ]] || return 0
	case "${HOST_PACE_CLASS:-}" in
	normal | slow | unknown) ;;
	*) return 0 ;;
	esac
	touch "$1/.env"
	grep -v -e '^HOST_PACE=' -e '^HOST_PACE_CLASS=' "$1/.env" >"$1/.env.tmp" 2>/dev/null || : >"$1/.env.tmp"
	mv "$1/.env.tmp" "$1/.env"
	printf 'HOST_PACE=%s\nHOST_PACE_CLASS=%s\n' "$HOST_PACE" "$HOST_PACE_CLASS" >>"$1/.env"
}
