/**
 * This machine's installation id as the `X-Hadoku-Install` header, sent beside
 * `X-User-Key` on every keyed request this package makes to the edge.
 *
 * The edge pages the operator when a key is used from a network it has not
 * seen for that identity, unless the request carries an installation id it
 * already knows; hokon's NordVPN exit moves, so a keyed call from hokon
 * without the id re-paged on every move. dev-vault creates the id at
 * `$XDG_CONFIG_HOME/hadoku/install-id` (default `~/.config/...`); this only
 * reads it, once per process. No file, or one that is not 32 hex characters,
 * sends nothing, which is the normal case on an ephemeral CI runner. The id is
 * never logged.
 *
 * Same contract as hadoku_site's `packages/logger/src/install-id.ts`, which
 * @wolffm/logger's own clients use; this copy exists because a call here
 * builds its headers by hand.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const INSTALL_ID = /^[0-9a-f]{32}$/;

/** @type {Record<string, string> | undefined} */
let cached;

/** @returns {Record<string, string>} `{ 'X-Hadoku-Install': id }`, or `{}` */
export function installHeaders() {
	if (cached) return cached;
	cached = {};
	const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
	const path = join(base, 'hadoku', 'install-id');
	let id;
	try {
		id = readFileSync(path, 'utf8').trim();
	} catch (err) {
		// No file is the normal case off a dev machine; one that exists but
		// cannot be read is worth saying once.
		if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') {
			console.warn(`[install-id] cannot read ${path}: ${/** @type {Error} */ (err).message}`);
		}
		return cached;
	}
	if (INSTALL_ID.test(id)) cached = { 'X-Hadoku-Install': id };
	return cached;
}

/** Tests only: forget the id read so far. */
export function resetInstallHeaders() {
	cached = undefined;
}
