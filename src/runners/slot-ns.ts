/**
 * slot-ns — start a runner where every slot's own cargo home is at ONE path
 * (fleet-manager#206).
 *
 * Cargo fingerprints a registry crate by the absolute path of its source,
 * which is under `CARGO_HOME`. Every slot has a cargo home of its own (#200),
 * so every slot had a different path, and a target cache built in slot0
 * recompiled all of its dependencies in slot1. A root-owned helper on the node
 * (`deploy/slot-ns/fleet-slot-ns`, reached through one sudoers line) binds
 * the slot's directory on {@link SHARED_CARGO_HOME} inside a mount namespace
 * of the unit's own, then returns to the CI user. The directories stay
 * separate, which is what #200 needs; the path is the same, which is what a
 * cache needs.
 *
 * THE UNIT DOES NOT MOVE. It is still a `--user` unit in the CI slice with
 * the same name, cgroup and main pid, because every step from the unit's
 * shell to the runner is an `exec`. So nothing that lists, stops, counts or
 * measures a runner unit reads anything different.
 *
 * TWO KEYS. A node gets this only when its manifest entry says
 * `sharedCargoHome: true` AND its provision step has just run the helper and
 * seen it work ({@link slotNsProvisioned}). The slot's `.env` and the unit's
 * command are both decided by that one observed fact: a `.env` naming the
 * shared path on a unit started without the namespace would hand every job a
 * root-owned, empty `CARGO_HOME`.
 */

/** The helper `deploy/slot-ns/install.sh` installs. Its sudoers line names this path. */
export const SLOT_NS_HELPER = '/usr/local/sbin/fleet-slot-ns';

/**
 * The one `CARGO_HOME` path. It is hashed into every cargo fingerprint and
 * every cache key built through it, on every node, so changing it invalidates
 * all of them at once. `fleet-slot-ns`, its installer and `runner-payload.sh`
 * spell it too; `scripts/lib/slot-ns-grant.test.mjs` holds the four together.
 */
export const SHARED_CARGO_HOME = '/opt/fleet-cargo-home';

/** What `slot_cargo_env` prints when the helper ran on the node and the shared path is live. */
const PROVISIONED = /^SLOT-NS-OK /m;
const UNAVAILABLE = /^SLOT-NS-UNAVAILABLE (.*)$/m;

/** Did this provision output say the slot's `.env` now names the shared path? */
export function slotNsProvisioned(provisionOutput: string | null | undefined): boolean {
	return PROVISIONED.test(provisionOutput ?? '');
}

/** Why a provision that was asked for the shared path did not give it. */
export function slotNsRefusal(provisionOutput: string | null | undefined): string {
	return UNAVAILABLE.exec(provisionOutput ?? '')?.[1]?.trim() || 'the provision step did not say';
}

/** The provision scripts' leading assignment that asks for the shared path. */
export function slotNsAssignment(wanted: boolean | null | undefined): string {
	return wanted ? ' SLOT_NS=1' : '';
}

/**
 * The slot as the helper names it: the last two parts of its path. The helper
 * looks that name up under the CI user's own state directory, and the
 * provision step has already proved the directory it binds IS this slot's
 * (`slot_cargo_env`'s `-ef`). `null` for a path that is not a slot, so a
 * caller can fall back before a registration depends on it.
 */
export function slotNsName(slot: string): string | null {
	return /\/(jit\/slot\d{1,2}|warm\/listener)$/.exec(slot)?.[1] ?? null;
}

const sq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * The shell a unit runs so that `inner` executes inside the slot's namespace,
 * or `null` when `slot` is not one the helper accepts.
 *
 * Three things cross sudo, and each is put back so the runner starts exactly
 * as it does without the helper:
 *
 *   - THE ENVIRONMENT. sudo resets it, and the root half must never see the
 *     caller's. So the unit's shell saves its own (`export -p`, mode 0600, in
 *     the slot) and the shell that runs after the drop back to the CI user
 *     reads it into an empty environment and deletes the file. The jitconfig
 *     is not in it: `inner` reads that afterwards, as it always did.
 *   - THE CORE LIMIT. sudo zeroes it; the helper restores the two values read
 *     here from `/proc/self/limits`.
 *   - THE PID. Every step is an `exec`, the helper's included.
 *
 * If the helper refuses at unit start the unit fails and the runner never
 * listens. That is the right failure: the slot's `.env` already names the
 * shared path, and a listener outside the namespace would give every job a
 * `CARGO_HOME` it cannot write. The reap sweep removes the registration.
 */
export function slotNsScript(slot: string, inner: string): string | null {
	const name = slotNsName(slot);
	if (!name) return null;
	const env = `${slot}/.unit-env`;
	const after = `. ${sq(env)}; rm -f ${sq(env)}; ${inner}`;
	return [
		// soft and hard, as /proc prints them: bytes or "unlimited".
		`set -- $(sed -n 's/^Max core file size *\\([^ ]*\\) *\\([^ ]*\\).*/\\1 \\2/p' /proc/self/limits)`,
		`(umask 077; export -p >${sq(env)}) || exit 1`,
		`exec sudo -n ${SLOT_NS_HELPER} ${name} "$1" "$2" -- /usr/bin/env -i /bin/sh -c ${sq(after)}`,
	].join('; ');
}
