/**
 * The rig for the suites that run the whole checker,
 * `check-queue-health.mjs`, against a fake `gh`: a one-repo roster, a scratch
 * state dir, and the sweep itself. Each suite brings its own `gh`, because
 * what the fake answers IS the case under test.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { tempDir } from './test-tmpdir.mjs';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const SCRIPT = join(ROOT, 'scripts', 'check-queue-health.mjs');
/** Absent when `dist` is not built: the suites skip, they do not fail. */
export const BUILT = join(ROOT, 'dist', 'runners', 'decision-log-storage.js');

export const REPO = 'WolffM/fixture-queue-repo';
/** Not a fleet node: a fixture named like a real one goes red only on that node. */
export const NODE = 'fixture-node-a';

/** The manifests, with a coverage roster of the one fixture repo. */
export function manifestsFor() {
	const dir = tempDir('fleet-qh-manifests-');
	cpSync(join(ROOT, 'manifests'), dir, { recursive: true });
	writeFileSync(join(dir, 'fleet-runner-coverage.json'), JSON.stringify({ repos: [REPO] }));
	return dir;
}

/** A state dir whose decision log holds `rows`, in today's day file. */
export function stateWithDecisions(rows) {
	const state = tempDir('fleet-qh-state-');
	const dir = join(state, 'dispatch-decisions');
	mkdirSync(dir, { recursive: true });
	const day = new Date().toISOString().slice(0, 10);
	writeFileSync(join(dir, `${day}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
	return state;
}

/** One sweep with `gh` first on PATH; the `--json` document, pass or fail. */
export function sweep(gh, state) {
	let out;
	try {
		out = execFileSync(process.execPath, [SCRIPT, '--json'], {
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			env: {
				...process.env,
				PATH: `${gh}:${process.env.PATH}`,
				FLEET_MANIFEST_DIR: manifestsFor(),
				HADOKU_STATE_DIR: state,
				FLEET_USAGE_DIR: 'off',
			},
			timeout: 60_000,
		});
	} catch (err) {
		out = err.stdout;
	}
	return JSON.parse(out);
}
