/**
 * ROLL A DRAIN THROUGH SEVERAL NODES, ONE AT A TIME (fleet-manager#265).
 *
 * `fleet drain claw-8 claw-9 claw-10 --kind lease --for 20m --reason "…"`
 * drains the first, waits until its drain has ended AND it serves each of its
 * tenants again, and only then drains the next. On 2026-12-11 a cardtable
 * install wrote three 20 min leases one minute apart, and cardtable ran on
 * hokon for 19 min; one at a time would have kept two claws serving
 * throughout. Each step is a plain `fleet drain <node>`, so every check that
 * guards one drain (the tenant's capacity, notice, the fleet's last carrier)
 * guards each step of a roll.
 *
 * HOW A STEP ENDS: by its `--for`, or by `--each "<cmd>"`, a command run once
 * the drain is written (the node's name in `$FLEET_NODE`; running jobs may
 * still be finishing, so a command that needs the node idle waits on
 * `fleet drain --status` itself); exit 0 lifts the drain and the
 * roll moves on. A step with neither would wait on somebody's `--undo`, so a
 * roll refuses that up front.
 *
 * "BACK SERVING" IS OBSERVED, from `fleet node-status --json`: a document
 * generated after the drain ended whose row reads `usable` for every tenant
 * with a primary on the node (`tenantUsableOn`, the backstop predicate). A
 * node that holds no tenant needs only its drain to have ended. A node that
 * does not come back within `serveWaitMs` STOPS the roll: the nodes after it
 * are not touched, and the exit says which.
 */
import { tenantUsableOn } from '../../dist/lib/tenant-usable.js';

/** How long a node gets to serve its tenants again after its drain ends. */
export const SERVE_WAIT_MS = 15 * 60_000;
/** Between looks, while a step's drain runs out or its tenant comes back. */
export const ROLL_POLL_MS = 30_000;

/**
 * Why these arguments cannot be rolled, or null. A roll's steps start when
 * the one before has finished, so a fixed `--until`, `--at` or `--in` would
 * give every node the same window: the opposite of a roll.
 */
export function rollRefusal({ nodes, has, value }) {
	if (!nodes.length) return '--each runs on the nodes named; name at least one.';
	if (new Set(nodes).size !== nodes.length) return 'a node is named twice.';
	for (const f of ['--until', '--at', '--in'])
		if (value(f) !== null)
			return `${f} gives every node the same window; a roll times each step itself. Use --for.`;
	if (has('--undo') || has('--status')) return 'name one node to --undo, or none for --status.';
	if (value('--for') === null && value('--each') === null)
		return (
			'each step must end on its own: --for 20m (the drain lapses) or --each "<cmd>" ' +
			'(run on each drained node; exit 0 lifts it).'
		);
	return null;
}

/**
 * Run the roll. Every effect is a dep, so the sequencing is tested without a
 * fleet:
 *   drain(node)          `fleet drain <node> …` → { ok, reason? }
 *   undrain(node)        `fleet drain <node> --undo --keep-planned` → { ok, reason? }
 *   each(node)           the `--each` command → { ok, reason? }; absent: no --each
 *   held(node)           does a drain still hold it? (the drain file)
 *   primaries(node)      tenants with a primary on it (the hosting file)
 *   status()             node-status document { generatedAt, nodes[] }, or { error }
 *   now(), sleep(ms), log(line)
 * Returns { ok, done: [nodes rolled], stoppedAt?, why?, untouched: [nodes] }.
 */
export async function runRoll(
	nodes,
	deps,
	{ serveWaitMs = SERVE_WAIT_MS, pollMs = ROLL_POLL_MS } = {}
) {
	const done = [];
	const stop = (node, why) => ({
		ok: false,
		done,
		stoppedAt: node,
		why,
		untouched: nodes.slice(done.length + 1),
	});
	for (const node of nodes) {
		deps.log(`── ${node}: draining (${done.length + 1} of ${nodes.length})`);
		const d = await deps.drain(node);
		if (!d.ok) return stop(node, `the drain was refused: ${d.reason}`);
		if (deps.each) {
			const e = await deps.each(node);
			if (!e.ok) return stop(node, `--each failed on it, so it stays drained: ${e.reason}`);
			const u = await deps.undrain(node);
			if (!u.ok) return stop(node, `could not lift its drain after --each: ${u.reason}`);
		}
		while (await deps.held(node)) await deps.sleep(pollMs);
		const released = deps.now();
		const tenants = await deps.primaries(node);
		if (tenants.length) {
			deps.log(`   ${node}: drain ended; waiting until it serves ${tenants.join(' and ')} again`);
			const back = await waitServing(node, tenants, released, deps, { serveWaitMs, pollMs });
			if (!back.ok) return stop(node, back.why);
		}
		deps.log(`   ${node}: back${tenants.length ? `, serving ${tenants.join(' and ')}` : ''}`);
		done.push(node);
	}
	return { ok: true, done, untouched: [] };
}

/** Until a status document from after `releasedMs` reads `usable` on `node` for every tenant. */
async function waitServing(node, tenants, releasedMs, deps, { serveWaitMs, pollMs }) {
	let last = 'no node-status document read yet';
	while (deps.now() - releasedMs <= serveWaitMs) {
		const doc = await deps.status();
		if (doc.error) last = `node-status could not be read: ${doc.error}`;
		else if (!(Date.parse(doc.generatedAt) > releasedMs))
			last = 'the newest node-status document is from before the drain ended';
		else {
			const row = (doc.nodes ?? []).find((r) => r.node === node);
			const verdicts = tenants.map((t) => ({ t, v: row ? tenantUsableOn(row, t) : null }));
			const not = verdicts.filter(({ v }) => v?.verdict !== 'usable');
			if (!not.length) return { ok: true };
			last = not
				.map(({ t, v }) => `${t}: ${v ? `${v.verdict}, ${v.why}` : 'no row for the node'}`)
				.join('; ');
		}
		await deps.sleep(pollMs);
	}
	return {
		ok: false,
		why: `not serving again ${Math.round(serveWaitMs / 60_000)} min after its drain ended (${last})`,
	};
}
