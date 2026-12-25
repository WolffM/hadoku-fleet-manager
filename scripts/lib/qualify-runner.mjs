/**
 * `fleet qualify`'s WINDOW: hold one node out of service, run the playlist
 * against it, put it back. Every side effect is a `deps` function, so the
 * whole window runs in a test against fakes (qualify-runner.test.mjs) and in
 * production against `qualify-node.mjs`'s live wiring.
 *
 * THE HOLD is `underIdleHold` (proof-drain.mjs), the same primitive bootcamp's
 * idle re-measure uses: drain (kind `training`, through `drain-node`'s capacity
 * guard), wait for the running jobs to finish, run, and UNDRAIN ON EVERY PATH,
 * a throwing test included. Its reason carries QUALIFY_DRAIN_REASON_PREFIX, the
 * claim `prove-job --under-own-drain` honours, so `ctx.mintJob` can put real
 * jobs on the node it holds.
 *
 * NO HOLD when every test in the window is `hold: 'none'`: they run on the node
 * as it is. The refusals below still apply.
 *
 * SKIPPED, test by test, so one selection runs what it can on any claw: a test
 * whose `appliesTo` says it does not apply here, and a `hold: 'node'` test on a
 * claw that carries PROD WORK (operator, 2026-11-29): a declared tenant, a
 * drain planned inside the window, or a live process under its hosting.slice.
 * qualify-prod-guard.mjs says why. A window with nothing left is REFUSED.
 *
 * REFUSED, before anything is drained:
 *   - the backstop ("hokon remains the backstop", operator 2026-11-11), unless
 *     every test is declared `onBackstop`: a label canary runs one real job
 *     there, as the backstop does anyway.
 *   - a node someone else already holds. A qualification measures a node it
 *     emptied itself; a maintenance or reboot drain is a human's, not ours.
 *   - a second qualification anywhere in the fleet, when this window DRAINS.
 *     One node at a time exists so two qualifications never take two nodes'
 *     CI capacity at once; every test that loads or writes a disk declares
 *     a hold. A window that drains nothing (the read-only `disk`
 *     checks) takes no capacity, so it runs while another node is held: a
 *     multi-hour burn-in on one node locked every other node out of its
 *     SMR/SMART read (#144).
 *
 * COULD NOT LOOK is said, never scored. An empty playlist, a test that throws,
 * a test whose result breaks the contract, a test that would overrun the
 * window, a node that never went quiet: each is `could-not-look` WITH ITS
 * REASON, and none of them is a pass.
 */
import { QUALIFY_DRAIN_REASON_PREFIX, underIdleHold } from './proof-drain.mjs';
import { normalizeResult, validateTest } from './qualify-registry.mjs';
import { parseSamples, startSamplerScript, stopSamplerScript } from './qualify-sampler.mjs';

const reasonOf = (e) => (e instanceof Error ? e.message : String(e));

/**
 * Why `node` may not be qualified right now, or null. Pure.
 * `drainsNode` false (every test is `hold: 'none'`) skips the fleet-wide
 * one-at-a-time lock; the backstop and own-node refusals hold either way.
 */
export function refusal({ node, machine, drains, drainsNode = true, onBackstop = false }) {
	if (machine?.role === 'backstop' && !onBackstop)
		return `${node} is the backstop and is never qualified ("hokon remains the backstop", operator 2026-11-11)`;
	const own = drains?.[node];
	if (own)
		return (
			`${node} is already drained (kind=${own.kind ?? 'unset'}, ` +
			`reason=${JSON.stringify(own.reason ?? '')}); a qualification only runs on a node it emptied itself`
		);
	if (!drainsNode) return null;
	const other = Object.entries(drains ?? {}).find(
		([n, row]) =>
			n !== node &&
			typeof row?.reason === 'string' &&
			row.reason.startsWith(QUALIFY_DRAIN_REASON_PREFIX)
	);
	if (other) return `${other[0]} is being qualified now; one node at a time, fleet-wide`;
	return null;
}

/**
 * PURE. Which node `fleet qualify --next` takes tonight, or null with why.
 *
 * A node is DUE when any playlist test has never passed on it or last passed
 * longer ago than that test's `ttlDays`. Never the backstop; never a node
 * someone holds (any drain); never a node `prod` names (prod work, from the
 * fleet's own data: qualify-prod-guard.mjs `prodHoldOf`); never anything while
 * another qualification runs. Among the due nodes the one whose LAST ATTEMPT is oldest goes first,
 * a never-attempted node before any attempted one, so a node that was too
 * busy to open its window last night waits behind the rest instead of
 * taking every night.
 *
 * `due` is every due node in that order, so a caller that refuses the first on
 * what the node itself shows (its hosting.slice) can take the next.
 *
 * @param {{ manifest: object, results: Record<string, any>, drains: Record<string, any>,
 *   tests: {id: string, ttlDays: number}[], nowMs: number,
 *   prod?: Record<string, string | null> }} a
 * @returns {{ node: string|null, why: string, due: string[], skipped: {node: string, why: string}[] }}
 */
export function nextNode({ manifest, results, drains, tests, nowMs, prod = {} }) {
	const machines = Object.entries(manifest?.machines ?? {});
	const busy = Object.entries(drains ?? {}).find(
		([, row]) =>
			typeof row?.reason === 'string' && row.reason.startsWith(QUALIFY_DRAIN_REASON_PREFIX)
	);
	if (busy) return { node: null, why: `${busy[0]} is being qualified now`, due: [], skipped: [] };
	const due = [];
	const skipped = [];
	for (const [name, m] of machines) {
		if (m?.role === 'backstop' || drains?.[name]) continue;
		if (prod?.[name]) {
			skipped.push({ node: name, why: prod[name] });
			continue;
		}
		let lastAttempt = null;
		let isDue = false;
		for (const t of tests) {
			const e = results?.[`${name}::${t.id}`];
			const tried = Date.parse(e?.last?.at ?? '');
			if (Number.isFinite(tried)) lastAttempt = Math.max(lastAttempt ?? 0, tried);
			const passed = Date.parse(e?.lastPass?.at ?? '');
			if (!Number.isFinite(passed) || nowMs - passed > t.ttlDays * 86_400_000) isDue = true;
		}
		if (isDue) due.push({ name, lastAttempt });
	}
	if (!due.length) return { node: null, why: 'no node is due', due: [], skipped };
	due.sort((a, b) => (a.lastAttempt ?? -1) - (b.lastAttempt ?? -1) || a.name.localeCompare(b.name));
	const pick = due[0];
	return {
		node: pick.name,
		why:
			pick.lastAttempt === null
				? 'never attempted'
				: `last attempted ${new Date(pick.lastAttempt).toISOString()}`,
		due: due.map((d) => d.name),
		skipped,
	};
}

/**
 * Why `node` may not run a `hold: 'node'` test, or null: prod work by the
 * fleet's data, then by the node itself. `blind` marks a read that failed,
 * which also keeps the test off but is "could not look", not "it hosts".
 */
async function prodWhy({ node, prod, deps }) {
	if (prod) return { why: prod, blind: false };
	let seen;
	try {
		seen = deps.observeHosting
			? await deps.observeHosting(node)
			: { prod: null, why: 'no observeHosting dep is wired, so the hosting.slice was never read' };
	} catch (e) {
		seen = { prod: null, why: `the hosting.slice read threw: ${reasonOf(e)}` };
	}
	if (seen?.prod === false) return null;
	return seen?.prod
		? {
				why: `${seen.why}; a qualification never drains or reboots a hosting node`,
				blind: false,
			}
		: {
				why: `${seen?.why ?? 'the hosting.slice read returned nothing'}; refusing rather than drain a node that may carry prod work`,
				blind: true,
			};
}

/**
 * Run one qualification window.
 *
 * @param {object} a
 * @param {string} a.node
 * @param {object} a.machine the node's manifest entry
 * @param {object} a.manifest
 * @param {object[]} a.tests the playlist (qualify-playlist.mjs QUALIFY_TESTS, or a test's own)
 * @param {number} a.windowMinutes
 * @param {boolean} [a.dryRun] report what would run; drain nothing, run nothing
 * @param {string|null} [a.prod] `prodHoldOf`'s reason from the fleet's own data
 * @param {string[]} [a.earned] the labels the node earned; the manifest's record when absent
 * @param {(m: string) => void} a.log
 * @param {{ held?: string|null }} [a.state] `held` names the node while drained, for a signal handler
 * @param {object} a.deps
 *   readDrains() → node → row; isDrained/drain/undrain/waitQuiet (underIdleHold's);
 *   observeHosting(node) → {prod: boolean|null, why} (qualify-prod-guard.mjs, read
 *   from the node; REQUIRED for a `hold: 'node'` test, and null keeps it off);
 *   runOn(node, script, {as, timeoutMs}) → {ok, stdout, stderr} (a test reaches it only as ctx.exec); runScript(name, args) → {doc|null, why} (one of this package's scripts, --json);
 *   now() → ms
 * @returns {Promise<{ status: 'ran'|'refused'|'could-not-look'|'dry-run', reason: string|null,
 *   results: {id: string, status: string, reason: string, metrics: object}[], undrainFailed?: string }>}
 */
export async function runQualification(a) {
	const { node, machine, manifest, tests, windowMinutes, dryRun = false, log, deps } = a;
	const state = a.state ?? {};
	const notRun = (reason) =>
		tests.map((t) => ({ id: t?.id ?? 'unknown', status: 'could-not-look', reason, metrics: {} }));

	// REFUSALS FIRST: the backstop is refused whatever the playlist holds.
	let drains;
	try {
		drains = deps.readDrains();
	} catch (e) {
		const reason = `could not read the drain state: ${reasonOf(e)}`;
		return { status: 'could-not-look', reason, results: notRun(reason) };
	}
	const drainsNode = (list) => list.some((t) => t?.hold !== 'none');
	const onBackstop = tests.length > 0 && tests.every((t) => t?.onBackstop === true);
	const refused = refusal({ node, machine, drains, drainsNode: drainsNode(tests), onBackstop });
	if (refused) return { status: 'refused', reason: refused, results: [] };

	const invalid = tests
		.map((t) => [t?.id ?? '(no id)', validateTest(t)])
		.filter(([, bad]) => bad.length);
	if (invalid.length) {
		const reason = `playlist breaks the test contract: ${invalid.map(([id, bad]) => `${id}: ${bad.join('; ')}`).join(' | ')}`;
		return { status: 'could-not-look', reason, results: notRun(reason) };
	}
	if (!tests.length)
		return {
			status: 'could-not-look',
			reason: 'no qualification tests are registered',
			results: [],
		};

	// WHAT DOES NOT APPLY HERE, before anything drains (a dry run judges it too,
	// so it says what a real run would do). `apart` holds those results by id.
	const apart = new Map();
	const earned = a.earned ?? machine?.$capabilities?.earned ?? [];
	for (const t of tests) {
		const why = t.appliesTo?.({ node, machine, manifest, earned }) ?? null;
		if (why) apart.set(t.id, { id: t.id, status: 'skipped', reason: why, metrics: {} });
	}
	const whole = tests.filter((t) => t.hold === 'node' && !apart.has(t.id));
	if (whole.length) {
		const kept = await prodWhy({ node, prod: a.prod ?? null, deps });
		for (const t of kept ? whole : [])
			apart.set(t.id, {
				id: t.id,
				status: kept.blind ? 'could-not-look' : 'skipped',
				reason: kept.why,
				metrics: {},
			});
	}
	const runnable = tests.filter((t) => !apart.has(t.id));
	if (!runnable.length)
		return {
			status: 'refused',
			reason: [...new Set([...apart.values()].map((r) => r.reason))].join('; '),
			results: [],
		};
	/** The window's results with the ones set apart, back in the asked order. */
	const inOrder = (ran) => {
		const by = new Map([...apart, ...ran.map((r) => [r.id, r])]);
		return tests.map((t) => by.get(t.id));
	};

	if (dryRun) {
		let used = 0;
		const results = runnable.map((t) => {
			used += t.minutes;
			return {
				id: t.id,
				status: 'could-not-look',
				reason:
					used > windowMinutes
						? `dry run: would NOT start (${used} min > the ${windowMinutes}-min window)`
						: `dry run: would run as ${t.runsAs}, up to ${t.minutes} min`,
				metrics: {},
			};
		});
		return {
			status: 'dry-run',
			reason: `${runnable.length} test(s), ${used} min budgeted`,
			results: inOrder(results),
		};
	}

	const play = () =>
		runPlaylist({ node, machine, manifest, tests: runnable, windowMinutes, log, deps });
	// A window of read-only tests (the disk SMR and SMART checks: seconds, no
	// load) drains nothing; the refusals above still hold.
	if (!drainsNode(runnable)) return { status: 'ran', reason: null, results: inOrder(await play()) };

	const ids = runnable.map((t) => t.id);
	const held = await underIdleHold(node, ids, deps, play, state, {
		reason: `${QUALIFY_DRAIN_REASON_PREFIX} ${ids.join(', ')} (returns when the window ends)`,
	});
	if (held.status !== 'measured') {
		const reason = `the qualification window never opened: ${held.reason}`;
		return {
			status: 'could-not-look',
			reason,
			results: inOrder(notRun(reason).filter((r) => !apart.has(r.id))),
			...(held.undrainFailed ? { undrainFailed: held.undrainFailed } : {}),
		};
	}
	return {
		status: 'ran',
		reason: null,
		results: inOrder(held.result),
		...(held.undrainFailed ? { undrainFailed: held.undrainFailed } : {}),
	};
}

/** The tests, in order, inside an open window. */
async function runPlaylist({ node, machine, manifest, tests, windowMinutes, log, deps }) {
	const started = deps.now();
	const results = [];
	for (const t of tests) {
		const elapsedMin = (deps.now() - started) / 60_000;
		if (elapsedMin + t.minutes > windowMinutes) {
			results.push({
				id: t.id,
				status: 'could-not-look',
				reason:
					`not started: ${Math.round(elapsedMin)} min used, it budgets ${t.minutes}, ` +
					`and the window is ${windowMinutes}`,
				metrics: {},
			});
			continue;
		}
		log(`── ${node}  ${t.id}  (as ${t.runsAs}, up to ${t.minutes} min)`);
		const samplers = [];
		const ctx = testContext({ node, machine, manifest, test: t, deps, log, samplers });
		let result;
		try {
			result = normalizeResult(await t.run(ctx));
		} catch (e) {
			result = { status: 'could-not-look', reason: `the test threw: ${reasonOf(e)}`, metrics: {} };
		} finally {
			// A sampler the test did not stop is stopped here, so a test that throws
			// mid-step cannot leave one running.
			for (const s of samplers) if (!s.stopped) await s.stop().catch(() => {});
		}
		log(`   ${result.status.toUpperCase()}: ${result.reason}`);
		results.push({ id: t.id, ...result });
	}
	return results;
}

/** What a test is handed. Everything on the node runs as the test's declared role. */
function testContext({ node, machine, manifest, test, deps, log, samplers }) {
	// Bound to this node and to the role the test declared; a test never names a user.
	const exec = (script, o = {}) =>
		deps.runOn(node, script, { timeoutMs: 120_000, ...o, as: test.runsAs });
	return {
		node,
		machine,
		manifest,
		log,
		nowMs: deps.now(),
		exec,
		/** One of this package's own scripts with --json: `{ doc, why }`, doc null when it gave none. */
		script: (name, args) => deps.runScript(name, args),
		/**
		 * `count` copies of one real job, side by side, on this node, through
		 * `fleet prove-job --under-own-drain --no-record`. Each entry is the run's
		 * outcome; a copy that produced no JSON says why.
		 */
		async mintJob({ repo, workflow, job, ref = 'main', count = 1, timeoutMin = 40 }) {
			const args = [
				'--node',
				node,
				'--repo',
				repo,
				'--workflow',
				workflow,
				'--job',
				job,
				'--ref',
				ref,
			];
			args.push('--timeout-min', String(timeoutMin), '--under-own-drain', '--no-record', '--json');
			const runs = await Promise.all(
				Array.from({ length: count }, () => deps.runScript('prove-job.mjs', args))
			);
			return runs.map((r) =>
				r.doc === null
					? {
							ok: false,
							verdict: 'error',
							reason: `fleet prove-job did not produce JSON: ${r.why}`,
						}
					: {
							ok: r.doc.ok === true,
							verdict: r.doc.verdict ?? null,
							runId: r.doc.runId ?? null,
							durationSec: r.doc.durationSec ?? null,
							jobConclusion: r.doc.jobConclusion ?? null,
							ranOnTarget: r.doc.ranOnTarget === true,
							reason: r.doc.proofInconclusive ?? r.doc.verdict ?? null,
						}
			);
		},
		/** Start the node-side sampler; `stop()` returns its rows (lib/qualify-sampler.mjs). */
		async sample({ everySec = 5, maxMinutes = 180 } = {}) {
			const started = await exec(startSamplerScript({ everySec, maxMinutes }));
			const dir = started.stdout?.match(/^SAMPLER (\S+)$/m)?.[1];
			if (!started.ok || !dir)
				throw new Error(
					`the sampler did not start: ${(started.stderr || started.stdout || '').trim().slice(-300)}`
				);
			const handle = {
				stopped: false,
				async stop() {
					handle.stopped = true;
					const r = await exec(stopSamplerScript(dir));
					if (!r.ok)
						throw new Error(
							`the sampler did not stop cleanly: ${(r.stderr || '').trim().slice(-300)}`
						);
					return parseSamples(r.stdout);
				},
			};
			samplers.push(handle);
			return handle;
		},
	};
}
