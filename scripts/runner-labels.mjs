#!/usr/bin/env node
/**
 * Regenerate `manifests/runner-labels.json`, the routable runner-label roster
 * other repos read (fleet-manager#224; see lib/runner-labels.mjs). Run after
 * `pnpm run build`, since it reads the compiled capability registry.
 *
 *   node scripts/runner-labels.mjs --write   # write the file
 *   node scripts/runner-labels.mjs           # dry run: exit 1 if the file is stale
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

import { writeFileAtomicSync } from '../dist/lib/atomic-json.js';
import { RUNNER_LABELS_PATH, runnerLabelsText } from './lib/runner-labels.mjs';

const path = join(dirname(dirname(fileURLToPath(import.meta.url))), RUNNER_LABELS_PATH);
const want = runnerLabelsText();
let have = null;
try {
	have = readFileSync(path, 'utf8');
} catch (err) {
	if (err.code !== 'ENOENT') throw err;
}
if (process.argv.includes('--write')) {
	if (have !== want) writeFileAtomicSync(path, want);
	console.log(`${RUNNER_LABELS_PATH}: ${have === want ? 'unchanged' : 'written'}`);
} else if (have !== want) {
	console.error(`${RUNNER_LABELS_PATH} is stale: run node scripts/runner-labels.mjs --write`);
	process.exit(1);
} else {
	console.log(`${RUNNER_LABELS_PATH}: current`);
}
