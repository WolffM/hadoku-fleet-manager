/**
 * THE CATALOGUE: every test the fleet runs on a claw, in one list (operator,
 * 2026-12-25: "a unified set of tests that can be selected as part of a batch
 * to run"). `fleet qualify --list` prints it, `--only <ids or groups>` runs
 * any part of it, `--full` runs the batch a new machine gets, and the crons
 * run fixed parts of it: ci:qualify the `stress` group, `bootcamp --prove` the
 * canaries that are due. All of them go through `runQualification`.
 *
 *   labels  every label and required tool, executed (qualify-labels.mjs)
 *   speed   the hardware benchmark, recorded (qualify-benchmark.mjs)
 *   canary  one real job per label (qualify-canary.mjs, from the registry)
 *   stress  the load tests below
 *   disk    the read-only storage checks
 *
 * A new test is one module and one line here. Its own module because each test
 * imports the bars from qualify-registry.mjs; the registry importing the tests
 * back would be a cycle that reads QUALIFY_BARS before it is initialised.
 *
 * THE STRESS ORDER MATTERS, idle facts first, load last:
 *   1. busy-counters: who can see a job, on the quiet node the drain made;
 *      then floor-ci and floor-admin, the provisioning floor EXECUTED.
 *   2. network-soak: passive, before anything loads the box.
 *   3. tmpfs-headroom, then disk-sync-writes: memory, then the disk, before
 *      the ramp fills the page cache and heats the package.
 *   4. concurrency-ramp: the long one.
 *   5. reboot-requalify: LAST, because it reboots. It refuses a node that
 *      hosts pm2 service tenants (the reboot cycle owns those).
 * The budgets are ceilings, not durations. The runner starts a test only if
 * the time actually used plus that test's budget fits the window, so a long
 * ramp leaves a later test reported as could-not-look, with the reason.
 */
import { test as busyCounters } from './qualify-observers.mjs';
import { tests as floorTests } from './qualify-floor.mjs';
import { test as networkSoak } from './qualify-network.mjs';
import { test as tmpfsHeadroom } from './qualify-memory.mjs';
import { test as diskSyncWrites } from './qualify-io.mjs';
import { test as concurrencyRamp } from './qualify-concurrency.mjs';
import { test as rebootRequalify } from './qualify-reboot.mjs';
import { test as diskSmr } from './qualify-disk-smr.mjs';
import { test as diskSmart } from './qualify-disk-smart.mjs';
import { makeLinkTest } from './qualify-disk-link.mjs';
import { canaryTests } from './qualify-canary.mjs';
import { test as labelProbes } from './qualify-labels.mjs';
import { test as benchmark } from './qualify-benchmark.mjs';
import { GROUPS } from './qualify-registry.mjs';

export const QUALIFY_TESTS = Object.freeze([
	busyCounters,
	...floorTests,
	networkSoak,
	tmpfsHeadroom,
	diskSyncWrites,
	concurrencyRamp,
	rebootRequalify,
]);

/**
 * The `disk` group: the read-only disk checks of the storage bootcamp
 * (F2, #137), SMR, SMART, then the kernel log's link check (#156) LAST, so it
 * sees any reset the SMART read itself caused. `rejected` is the persisted
 * rejection record (lib/disk-rejections.mjs). NOT in the full batch:
 * a node with no spare disk would fail them forever and `--next` would read
 * it as due every night. They drain nothing (`hold: 'none'`). The burn-in
 * writes to a disk and runs only by serial: `--burn-in <serial> --confirm`
 * (qualify-disk-burnin.mjs).
 */
export const diskTests = ({ rejected = {} } = {}) => [
	diskSmr,
	diskSmart,
	makeLinkTest({ rejected }),
];

/** Every test, in the order a batch runs them. `rejected` as in {@link diskTests}. */
export const catalogue = ({ rejected = {} } = {}) => [
	labelProbes,
	benchmark,
	...canaryTests,
	...QUALIFY_TESTS,
	...diskTests({ rejected }),
];

/** What a machine gets when it is first benchmarked: everything but `disk`. */
export const inFullBatch = (t) => t.group !== 'disk';

/**
 * PURE. The tests `asked` names (ids and groups), in catalogue order, each once.
 * An unknown name is an error, never an empty or a smaller selection.
 *
 * @param {object[]} tests the catalogue
 * @param {string[]} asked
 * @returns {{ ok: true, tests: object[] } | { ok: false, reason: string }}
 */
export function selectTests(tests, asked) {
	if (!asked.length) return { ok: false, reason: 'no test was named' };
	const unknown = asked.filter((a) => !GROUPS.includes(a) && !tests.some((t) => t.id === a));
	if (unknown.length)
		return {
			ok: false,
			reason: `no such test or group: ${unknown.join(', ')} (fleet qualify --list names them)`,
		};
	return { ok: true, tests: tests.filter((t) => asked.includes(t.id) || asked.includes(t.group)) };
}
