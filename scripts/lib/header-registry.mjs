/**
 * The GitHub Packages registry as check-header-fleet reads it: the newest
 * published version of a package, and WHY a read failed when it did.
 *
 * Moved out of header-rules.mjs with fleet-manager#201, which made a miss keep
 * npm's reason (`E401`, `ENOTFOUND`, …) instead of dropping it in a bare catch.
 */
import { execFileSync } from 'node:child_process';

export const REGISTRY = 'https://npm.pkg.github.com';

const latestCache = new Map();
/**
 * Packages whose latest version could not be read. A `null` from here is
 * indistinguishable at the call site from "nothing to compare", and the
 * staleness rules skip on it — so an unauthenticated run (no NODE_AUTH_TOKEN
 * for npm.pkg.github.com) silently disables `stale-package` and `stale-peer`
 * and the audit still prints OK. Recording the misses is what lets `--json`
 * say so, and the cron fail on it.
 */
export const registryMisses = new Set();
/**
 * WHY each miss in {@link registryMisses} happened, by package: `{ code,
 * detail, answered }` from {@link npmFailure}. A token without read:packages,
 * a resolver blip and an npm crash are three different jobs, and a bare list
 * of names read the same for all of them (fleet-manager#201).
 */
export const registryMissReasons = new Map();

const NPM_NOISE = /^(code|syscall|errno|A complete log|\s+at |network (This|In most|If you)|$)/;

/**
 * What npm said when `npm view` failed: its `code` line (`E401`, `E404`,
 * `ENOTFOUND`, `ECONNREFUSED`, `ETIMEDOUT`…) and the first line that explains
 * it, with the request URL taken out so the same failure groups across
 * packages. `answered` is true when the registry sent an HTTP status (an
 * `E<status>` code): it answered and refused. Anything else never reached it,
 * or npm itself failed. Without a code line it falls back to the process's
 * own failure (npm not installed, a signal, an exit status).
 *
 * @param {{ stderr?: string|Buffer, code?: string, signal?: string|null, status?: number|null, message?: string }} err
 * @returns {{ code: string, detail: string, answered: boolean }}
 */
export function npmFailure(err) {
	const lines = String(err?.stderr ?? '')
		.split(/\r?\n/)
		.map((l) => /^npm (?:error|ERR!) ?(.*)$/.exec(l)?.[1])
		.filter((l) => l !== undefined);
	const coded = lines.map((l) => /^code (\S+)/.exec(l)?.[1]).find(Boolean);
	const code =
		coded ??
		(typeof err?.code === 'string' ? err.code : null) ??
		(err?.signal ? `killed by ${err.signal}` : null) ??
		(err?.status != null ? `exit ${err.status}` : 'unknown');
	const said = lines.find((l) => !NPM_NOISE.test(l));
	const detail = (said ?? (coded ? '' : String(err?.message ?? '').split('\n')[0]))
		.replace(/ - (GET|PUT) https?:\/\/\S+/, '')
		.replace(/request to https?:\/\/\S+ failed, /, 'request failed, ')
		.trim()
		.slice(0, 200);
	return { code, detail, answered: /^E\d{3}$/.test(code) };
}

/**
 * {@link registryMissReasons} grouped by what npm said: one entry per code,
 * the packages it hit sorted, the first detail as the example, most packages
 * first.
 *
 * @returns {{ code: string, answered: boolean, detail: string, packages: string[] }[]}
 */
export function registryMissGroups() {
	const by = new Map();
	for (const [pkg, f] of registryMissReasons) {
		const g = by.get(f.code) ?? {
			code: f.code,
			answered: f.answered,
			detail: f.detail,
			packages: [],
		};
		g.packages.push(pkg);
		by.set(f.code, g);
	}
	for (const g of by.values()) g.packages.sort();
	return [...by.values()].sort(
		(a, b) => b.packages.length - a.packages.length || a.code.localeCompare(b.code)
	);
}

/**
 * The latest published version of `pkg`, or null. Every miss lands in
 * {@link registryMisses} with its reason in {@link registryMissReasons}.
 * `registry` and `exec` are for tests; production reads {@link REGISTRY}
 * through npm.
 */
export function latestVersion(pkg, { noRegistry, registry = REGISTRY, exec = execFileSync } = {}) {
	if (noRegistry) return null;
	if (latestCache.has(pkg)) return latestCache.get(pkg);
	let v = null;
	try {
		v =
			exec('npm', ['view', pkg, 'version', '--registry', registry], {
				encoding: 'utf8',
				stdio: ['ignore', 'pipe', 'pipe'],
			}).trim() || null;
		if (!v)
			registryMissReasons.set(pkg, {
				code: 'empty',
				detail: 'npm printed no version',
				answered: true,
			});
	} catch (err) {
		v = null;
		registryMissReasons.set(pkg, npmFailure(err));
	}
	if (!v) registryMisses.add(pkg);
	latestCache.set(pkg, v);
	return v;
}
