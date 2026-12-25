/**
 * ONE STOP FOR A RUN THAT HOLDS A NODE (fleet-manager#198): bootcamp, qualify,
 * storage-format.
 *
 * qualify had its own `process.once` handler until 2026-12-25. `timeout`
 * signals the process group and src/cli.ts forwards the signal, so it arrived
 * TWICE, the second one killed the process before it undrained, and claw-2
 * stayed out of service.
 *
 * On 2026-12-03 mgmt-api's 2 h `execFile` timeout killed `fleet bootcamp
 * --prove` at 14:15:09Z, and bootcamp went on: the `fleet` wrapper died, its
 * script never heard (src/cli.ts now forwards the signal), drained claw-9 for
 * one more canary and wrote `$capabilities` at 14:27:33Z, a record no caller
 * judged. Forwarding alone would not have been safe either: the idle pass's
 * own SIGTERM handler, armed for the rest of the run, lifted only the idle
 * holds and exited, leaving the canary's drain in place and its `prove-job`
 * child orphaned.
 *
 * So every pass registers what must happen on the way out here, and a
 * termination signal runs it ONCE:
 *
 *   1. every tracked child gets the same signal (`prove-job` tears its
 *      runner down on SIGTERM and exits 143), and is waited out for up to
 *      {@link CHILD_GRACE_MS}, then killed;
 *   2. every registered cleanup runs (each pass lifts the drains it placed);
 *   3. the process exits 143 (130 for SIGINT, 129 for SIGHUP) before any
 *      record is written. A killed run is one nobody will judge, so it
 *      records nothing.
 */
import process from 'node:process';

/** How long a signalled child gets to tear down before it is killed. */
const CHILD_GRACE_MS = 3 * 60_000;

const EXIT_CODE = { SIGINT: 130, SIGHUP: 129, SIGTERM: 143 };

/**
 * @param {{log?: (s: string) => void, exit?: (code: number) => void,
 *   proc?: {on: (sig: string, fn: () => void) => unknown}, graceMs?: number,
 *   pollMs?: number}} [opts]
 */
export function createRunStop({
	log = () => {},
	exit = (code) => process.exit(code),
	proc = process,
	graceMs = CHILD_GRACE_MS,
	pollMs = 200,
} = {}) {
	const cleanups = new Set();
	const children = new Set();
	let signalled = null;
	const handle = async (sig) => {
		// ONCE. A second signal while children tear down must not cut that short.
		if (signalled) return;
		signalled = sig;
		log(
			`\n✗ ${sig}: stopping — ${children.size} child process(es) to stop, ` +
				`${cleanups.size} drain(s) to lift; nothing is recorded`
		);
		for (const c of children) c.kill(sig);
		const until = Date.now() + graceMs;
		while (children.size && Date.now() < until) await new Promise((r) => setTimeout(r, pollMs));
		for (const c of children) {
			log(`  child ${c.pid} still running after ${graceMs} ms — killed`);
			c.kill('SIGKILL');
		}
		for (const fn of cleanups) {
			try {
				await fn();
			} catch (e) {
				log(`  a cleanup failed on the way out: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		exit(EXIT_CODE[sig] ?? 143);
	};
	for (const sig of Object.keys(EXIT_CODE)) proc.on(sig, () => void handle(sig));
	return {
		/** The signal that stopped the run, or `null`. */
		get signalled() {
			return signalled;
		},
		/**
		 * `p`'s value, or nothing ever again once a signal arrived: the cleanups
		 * own the run then, so its next step must not start beside them.
		 */
		async live(p) {
			const value = await p;
			if (signalled) await new Promise(() => {});
			return value;
		},
		/** Run `fn` on the way out. Returns the function that unregisters it. */
		onStop(fn) {
			cleanups.add(fn);
			return () => cleanups.delete(fn);
		},
		/** A child to signal and wait out on the way out; dropped once it closes. */
		track(child) {
			children.add(child);
			child.once('close', () => children.delete(child));
		},
	};
}
