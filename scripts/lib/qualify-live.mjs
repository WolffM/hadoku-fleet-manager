/**
 * `runQualification`'s live side effects, wired once for its two callers,
 * `fleet qualify` and `fleet bootcamp --prove`. `observeHosting` is the caller's
 * to add: only a `hold: 'node'` test needs it.
 */
import process from 'node:process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { deferralFor, readDrains } from './expected-down.mjs';
import {
	busyCount,
	DRAIN_TIMEOUT_MS,
	drain,
	isDrained,
	undrain,
	waitUntilDrained,
} from './drain-wait.mjs';
import { runOn } from './fleet-exec.mjs';
import { spawnJsonToFile } from './spawn-json.mjs';

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * @param {object} o
 * @param {() => number} [o.waitMs] the longest wait for the node to go quiet
 * @param {() => number} [o.scriptMs] the longest one script may run
 * @param {ReturnType<typeof import('./run-stop.mjs').createRunStop>} o.stop the run's one stop
 */
export function liveDeps({ waitMs = () => DRAIN_TIMEOUT_MS, scriptMs = () => 60 * 60_000, stop }) {
	return {
		readDrains: () => readDrains(),
		isDrained,
		drain,
		undrain,
		waitQuiet: (n) =>
			stop.live(
				waitUntilDrained({
					node: n,
					busy: busyCount,
					clock: { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) },
					timeoutMs: waitMs(),
				})
			),
		// A down node is said with the drain behind it when there is one
		// (expected-down-guard pairs every runOn here with deferralFor).
		runOn: async (n, script, o) => {
			const r = await stop.live(runOn(n, script, { ...o, as: o.as }));
			if (!r.ok && !r.stdout) {
				const d = deferralFor(n, readDrains());
				if (d.deferred) r.stderr = `${r.stderr ?? ''} (${d.why})`.trim();
			}
			return r;
		},
		// STDOUT TO A FILE, NEVER A PIPE (F6, #33): a proof's evidence and findings
		// are long enough that a pipe loses the tail. Parseable stdout wins over
		// the exit code: these scripts exit non-zero for everything but a pass.
		runScript: (name, args) =>
			stop.live(
				spawnJsonToFile(process.execPath, [join(SCRIPTS, name), ...args], {
					timeoutMs: Math.max(1, scriptMs()),
					onChild: stop.track,
				})
			),
		now: Date.now,
	};
}
