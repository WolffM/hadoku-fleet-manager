import { test } from 'node:test';
import assert from 'node:assert/strict';

import { QUALIFY_DRAIN_REASON_PREFIX, proofDrainState } from './proof-drain.mjs';
import { nextNode, refusal, runQualification } from './qualify-runner.mjs';

const NODE = 'claw-fixture';
const CLAW = { role: 'claw', maxConcurrent: 2 };

/** A fleet of fakes: drains in memory, a settable clock, every remote call logged. */
function rig({
	drains = {},
	quiet = true,
	runOnReply = null,
	hosting = { prod: false, why: 'no hosting.slice' },
} = {}) {
	const calls = [];
	const observed = [];
	let clock = 1_000_000;
	const deps = {
		readDrains: () => ({ ...drains }),
		isDrained: (n) => Boolean(drains[n]),
		drain: (n, row) => {
			calls.push(['drain', n, row.kind, row.reason]);
			drains[n] = row;
			return { ok: true };
		},
		undrain: (n) => {
			calls.push(['undrain', n]);
			delete drains[n];
			return { ok: true };
		},
		waitQuiet: async () =>
			quiet ? { drained: true } : { drained: false, reason: 'timed out after 45 min' },
		runOn: async (n, script, o) => {
			calls.push(['runOn', n, o.as, script.split('\n')[0]]);
			if (runOnReply) return runOnReply(script);
			if (script.includes('mktemp -d'))
				return { ok: true, stdout: 'SAMPLER /tmp/qualify-sample.abc123\n' };
			if (script.includes('touch "$d/stop"'))
				return {
					ok: true,
					stdout: 'S 1 cpu10=1 cpu300=2 io10=0 mem10=0 workers=0 throttle=0\nE\nSAMPLER-END\n',
				};
			return { ok: true, stdout: 'ok\n' };
		},
		runScript: async (script, args) => {
			calls.push([script, ...args]);
			return {
				doc: {
					ok: true,
					verdict: 'pass',
					runId: 7,
					durationSec: 600,
					jobConclusion: 'success',
					ranOnTarget: true,
				},
			};
		},
		// The node's own hosting.slice read; kept out of `calls` so the sequence
		// assertions below read only what touched the node's service state.
		observeHosting: async (n) => {
			observed.push(n);
			if (hosting instanceof Error) throw hosting;
			return hosting;
		},
		now: () => clock,
	};
	return { deps, calls, drains, observed, advance: (min) => (clock += min * 60_000) };
}

const T = (id, run, extra = {}) => ({
	id,
	group: 'stress',
	hold: 'node',
	runsAs: 'ci',
	ttlDays: 21,
	minutes: 10,
	run,
	...extra,
});

const go = (r, tests, extra = {}) =>
	runQualification({
		node: NODE,
		machine: CLAW,
		manifest: { machines: { [NODE]: CLAW } },
		tests,
		windowMinutes: 60,
		log: () => {},
		deps: r.deps,
		...extra,
	});

void test('the backstop is never qualified, and nothing is drained', async () => {
	const r = rig();
	const out = await go(r, [T('a', async () => ({ status: 'pass', reason: 'x' }))], {
		machine: { role: 'backstop' },
	});
	assert.equal(out.status, 'refused');
	assert.match(out.reason, /hokon remains the backstop/);
	assert.deepEqual(r.calls, []);
});

void test('a node someone else already holds is refused, not measured under their drain', async () => {
	const r = rig({ drains: { [NODE]: { kind: 'maintenance', reason: 'operator: new fan' } } });
	const out = await go(r, [T('a', async () => ({ status: 'pass', reason: 'x' }))]);
	assert.equal(out.status, 'refused');
	assert.match(out.reason, /already drained \(kind=maintenance/);
	assert.deepEqual(r.calls, [], 'it drained or ran something anyway');
});

void test('one qualification at a time, fleet-wide', () => {
	const drains = {
		'claw-other': { kind: 'training', reason: `${QUALIFY_DRAIN_REASON_PREFIX} concurrency-ramp` },
	};
	assert.match(refusal({ node: NODE, machine: CLAW, drains }), /claw-other is being qualified now/);
	// Another kind of drain elsewhere is not a qualification.
	assert.equal(
		refusal({
			node: NODE,
			machine: CLAW,
			drains: { x: { kind: 'training', reason: 'fleet bootcamp: idle measurement: cargo-bevy' } },
		}),
		null
	);
});

void test('a window that drains nothing runs while another node is being qualified (#144)', async () => {
	const held = {
		'claw-other': {
			kind: 'training',
			reason: `${QUALIFY_DRAIN_REASON_PREFIX} disk-burnin (returns when the window ends)`,
		},
	};
	const r = rig({ drains: { ...held } });
	const out = await go(r, [
		T('disk-smr', async (ctx) => (await ctx.exec('true'), { status: 'pass', reason: 'cmr' }), {
			hold: 'none',
		}),
	]);
	assert.equal(out.status, 'ran', out.reason);
	assert.deepEqual(
		out.results.map((x) => [x.id, x.status]),
		[['disk-smr', 'pass']]
	);
	assert.ok(!r.calls.some(([c]) => c === 'drain' || c === 'undrain'), 'it drained something');
	assert.deepEqual(Object.keys(r.drains), ['claw-other'], 'the other hold was touched');
	// A draining window on the same fleet is still refused.
	const r2 = rig({ drains: { ...held } });
	const out2 = await go(r2, [T('concurrency-ramp', async () => ({ status: 'pass', reason: 'x' }))]);
	assert.equal(out2.status, 'refused');
	assert.match(out2.reason, /claw-other is being qualified now/);
	assert.deepEqual(r2.calls, []);
	// A mixed window drains, so it takes the lock.
	assert.match(
		refusal({ node: NODE, machine: CLAW, drains: held, drainsNode: true }),
		/one node at a time/
	);
	assert.equal(refusal({ node: NODE, machine: CLAW, drains: held, drainsNode: false }), null);
});

void test('an empty playlist is could-not-look, never a pass, and drains nothing', async () => {
	const r = rig();
	const out = await go(r, []);
	assert.equal(out.status, 'could-not-look');
	assert.match(out.reason, /no qualification tests are registered/);
	assert.deepEqual(r.calls, []);
});

void test('a test that breaks the contract stops the window before it opens', async () => {
	const r = rig();
	const out = await go(r, [{ id: 'Bad Id', group: 'stress', run: () => {} }]);
	assert.equal(out.status, 'could-not-look');
	assert.match(
		out.reason,
		/playlist breaks the test contract: Bad Id: id must be a kebab-case string/
	);
	assert.deepEqual(r.calls, []);
});

void test('the window drains with the qualify prefix, runs every test HELD, and undrains', async () => {
	const r = rig();
	const seen = [];
	const out = await go(r, [
		T('a', async () => {
			seen.push(r.drains[NODE]?.reason);
			return { status: 'pass', reason: 'held 15 min at 20%', metrics: { k: 2 } };
		}),
		T('b', async () => ({ status: 'fail', reason: 'package hit 96 °C at k=3' })),
	]);
	assert.equal(out.status, 'ran');
	assert.deepEqual(
		out.results.map((x) => [x.id, x.status]),
		[
			['a', 'pass'],
			['b', 'fail'],
		]
	);
	assert.deepEqual(out.results[0].metrics, { k: 2 });
	assert.ok(seen[0]?.startsWith(QUALIFY_DRAIN_REASON_PREFIX), `ran outside the drain: ${seen[0]}`);
	assert.deepEqual(r.calls.at(-1), ['undrain', NODE]);
	assert.deepEqual(r.drains, {}, 'the node was left out of service');
	// The drain it took is one prove-job --under-own-drain accepts.
	assert.deepEqual(proofDrainState({ kind: 'training', reason: r.calls[0][3] }, true), {
		drained: false,
	});
});

void test('a test that throws is could-not-look with its reason; the rest still run and the node comes back', async () => {
	const r = rig();
	const out = await go(r, [
		T('boom', async () => {
			throw new Error('ssh: connection reset');
		}),
		T('after', async () => ({ status: 'pass', reason: 'fine' })),
	]);
	assert.deepEqual(out.results[0], {
		id: 'boom',
		status: 'could-not-look',
		reason: 'the test threw: ssh: connection reset',
		metrics: {},
	});
	assert.equal(out.results[1].status, 'pass');
	assert.deepEqual(r.drains, {});
});

void test('a result outside the contract is could-not-look, never passed through', async () => {
	const r = rig();
	const out = await go(r, [
		T('no-reason', async () => ({ status: 'pass' })),
		T('odd-status', async () => ({ status: 'ok', reason: 'x' })),
	]);
	assert.match(out.results[0].reason, /returned pass with no reason/);
	assert.match(out.results[1].reason, /returned status "ok"/);
	assert.ok(out.results.every((x) => x.status === 'could-not-look'));
});

void test('a test that would overrun the window is not started, and says so', async () => {
	const r = rig();
	const out = await go(r, [
		T('long', async () => {
			r.advance(55);
			return { status: 'pass', reason: 'done' };
		}),
		T('next', async () => assert.fail('started past the window'), { minutes: 10 }),
	]);
	assert.equal(out.results[1].status, 'could-not-look');
	assert.match(
		out.results[1].reason,
		/not started: 55 min used, it budgets 10, and the window is 60/
	);
});

void test('a node that never goes quiet: the window never opens, every test could-not-look, drain lifted', async () => {
	const r = rig({ quiet: false });
	const out = await go(r, [T('a', async () => assert.fail('ran on a busy node'))]);
	assert.equal(out.status, 'could-not-look');
	assert.match(out.reason, /window never opened: never went quiet: timed out after 45 min/);
	assert.equal(out.results[0].status, 'could-not-look');
	assert.deepEqual(r.drains, {});
});

void test('ctx.exec acts as the role the test declares', async () => {
	const r = rig();
	await go(r, [
		T(
			'as-admin',
			async (ctx) => {
				await ctx.exec('true');
				return { status: 'pass', reason: 'x' };
			},
			{ runsAs: 'admin' }
		),
	]);
	assert.deepEqual(r.calls.find((c) => c[0] === 'runOn').slice(1, 3), [NODE, 'admin']);
});

void test('mintJob runs `count` real jobs on this node under the window, recording nothing', async () => {
	const r = rig();
	let runs;
	await go(r, [
		T('mint', async (ctx) => {
			runs = await ctx.mintJob({ repo: 'WolffM/x', workflow: 'ci.yml', job: 'test', count: 3 });
			return { status: 'pass', reason: 'x' };
		}),
	]);
	const proves = r.calls.filter((c) => c[0] === 'prove-job.mjs');
	assert.equal(proves.length, 3);
	for (const p of proves) {
		assert.equal(p[p.indexOf('--node') + 1], NODE);
		assert.ok(p.includes('--under-own-drain') && p.includes('--no-record'), p.join(' '));
	}
	assert.deepEqual(runs[0], {
		ok: true,
		verdict: 'pass',
		runId: 7,
		durationSec: 600,
		jobConclusion: 'success',
		ranOnTarget: true,
		reason: 'pass',
	});
});

void test('a sampler the test never stopped is stopped by the runner, even when the test throws', async () => {
	const r = rig();
	await go(r, [
		T('leaky', async (ctx) => {
			await ctx.sample({ everySec: 5 });
			throw new Error('mid-step failure');
		}),
	]);
	const remote = r.calls.filter((c) => c[0] === 'runOn').map((c) => c[3]);
	assert.equal(remote.length, 2, 'started and stopped');
	assert.ok(
		r.calls.some((c) => c[0] === 'runOn') && remote[1].startsWith("d='/tmp/qualify-sample.abc123'")
	);
});

void test('a stopped sampler returns parsed rows', async () => {
	const r = rig();
	let rows;
	await go(r, [
		T('sampled', async (ctx) => {
			const s = await ctx.sample();
			rows = await s.stop();
			return { status: 'pass', reason: 'x' };
		}),
	]);
	assert.equal(rows.length, 1);
	assert.equal(rows[0].cpuSome300, 2);
});

void test('--dry-run drains nothing, runs nothing, and says what would not fit', async () => {
	const r = rig();
	const out = await go(
		r,
		[
			T('a', async () => assert.fail('ran'), { minutes: 50 }),
			T('b', async () => assert.fail('ran'), { minutes: 20 }),
		],
		{ dryRun: true }
	);
	assert.equal(out.status, 'dry-run');
	assert.match(out.results[1].reason, /would NOT start \(70 min > the 60-min window\)/);
	assert.deepEqual(r.calls, []);
});

// ── fleet qualify --next: which node tonight ───────────────────────────────

const NOW_N = Date.parse('2026-11-20T09:00:00Z');
const day = (n) => new Date(NOW_N - n * 86_400_000).toISOString();
const RAMP = [{ id: 'concurrency-ramp', ttlDays: 21 }];
const FLEET_N = {
	machines: { 'claw-a': { role: 'claw' }, 'claw-b': { role: 'claw' }, hokon: { role: 'backstop' } },
};
const entry = ({ last, pass }) => ({
	last: last ? { at: day(last) } : null,
	lastPass: pass ? { at: day(pass) } : null,
});

void test('--next: never the backstop; a never-attempted node first', () => {
	const r = nextNode({
		manifest: FLEET_N,
		results: { 'claw-a::concurrency-ramp': entry({ last: 30, pass: 30 }) },
		drains: {},
		tests: RAMP,
		nowMs: NOW_N,
	});
	assert.equal(r.node, 'claw-b');
	assert.equal(r.why, 'never attempted');
	assert.deepEqual(r.due.sort(), ['claw-a', 'claw-b']);
});

void test('--next: a node inside its 21 days is not due; none due is said', () => {
	const results = {
		'claw-a::concurrency-ramp': entry({ last: 3, pass: 3 }),
		'claw-b::concurrency-ramp': entry({ last: 20, pass: 20 }),
	};
	assert.deepEqual(
		nextNode({ manifest: FLEET_N, results, drains: {}, tests: RAMP, nowMs: NOW_N }),
		{ node: null, why: 'no node is due', due: [], skipped: [] }
	);
});

void test('--next: a node too busy last night goes behind one attempted longer ago', () => {
	const results = {
		'claw-a::concurrency-ramp': entry({ last: 1, pass: 40 }), // tried last night, window never opened
		'claw-b::concurrency-ramp': entry({ last: 25, pass: 25 }),
	};
	assert.equal(
		nextNode({ manifest: FLEET_N, results, drains: {}, tests: RAMP, nowMs: NOW_N }).node,
		'claw-b'
	);
});

void test('--next: a drained node is skipped, and nothing runs while another qualification does', () => {
	assert.equal(
		nextNode({
			manifest: FLEET_N,
			results: {},
			drains: { 'claw-a': { kind: 'maintenance' } },
			tests: RAMP,
			nowMs: NOW_N,
		}).node,
		'claw-b'
	);
	const r = nextNode({
		manifest: FLEET_N,
		results: {},
		drains: { 'claw-a': { kind: 'training', reason: `${QUALIFY_DRAIN_REASON_PREFIX} x` } },
		tests: RAMP,
		nowMs: NOW_N,
	});
	assert.deepEqual([r.node, r.why], [null, 'claw-a is being qualified now']);
});

void test('a window of read-only tests drains nothing and still runs them', async () => {
	const r = rig();
	const out = await go(r, [
		T('disk-check', async () => ({ status: 'pass', reason: 'read only' }), { hold: 'none' }),
	]);
	assert.equal(out.status, 'ran');
	assert.deepEqual(
		out.results.map((x) => [x.id, x.status]),
		[['disk-check', 'pass']]
	);
	assert.ok(!r.calls.some((c) => /drain|waitQuiet/.test(c[0])), JSON.stringify(r.calls));
	// The refusals still apply: a backstop is refused even for a read.
	const b = await go(
		rig(),
		[T('d', async () => ({ status: 'pass', reason: 'x' }), { hold: 'none' })],
		{
			machine: { role: 'backstop' },
		}
	);
	assert.equal(b.status, 'refused');
});

// ── prod work is never qualified (2026-11-29: claw-9, cardtable's tournament) ──

const REBOOT = (ran) =>
	T('reboot-requalify', async () => {
		ran.push('reboot-requalify');
		return { status: 'pass', reason: 'rebooted' };
	});

void test('a node the fleet data names as prod work is refused before anything drains', async () => {
	const r = rig();
	const ran = [];
	const out = await go(r, [REBOOT(ran)], {
		prod: 'claw-fixture hosts prod work (cardtable; shared); a qualification never drains or reboots a hosting node',
	});
	assert.equal(out.status, 'refused');
	assert.match(out.reason, /hosts prod work \(cardtable/);
	assert.deepEqual(r.calls, [], 'it drained or ran something anyway');
	assert.deepEqual(ran, [], 'the reboot step ran');
});

void test("a live process under the node's hosting.slice refuses the window, dry run included", async () => {
	for (const dryRun of [false, true]) {
		const ran = [];
		const r = rig({
			hosting: {
				prod: true,
				why: 'claw-fixture runs prod work: 4 live process(es) under hosting.slice',
			},
		});
		const out = await go(r, [REBOOT(ran)], { dryRun });
		assert.equal(out.status, 'refused', `dryRun=${dryRun}`);
		assert.match(out.reason, /never drains or reboots a hosting node/);
		assert.deepEqual(r.observed, [NODE]);
		assert.deepEqual(r.calls, []);
		assert.deepEqual(ran, []);
	}
});

void test('could not look at the hosting.slice refuses: null, a throw, or no dep wired', async () => {
	const cases = [
		{
			hosting: { prod: null, why: 'could not look at claw-fixture: timed out' },
			re: /timed out; refusing/,
		},
		{ hosting: new Error('ssh exploded'), re: /threw: ssh exploded/ },
	];
	for (const c of cases) {
		const r = rig({ hosting: c.hosting });
		const out = await go(r, [REBOOT([])]);
		assert.equal(out.status, 'refused');
		assert.match(out.reason, c.re);
		assert.deepEqual(r.calls, []);
	}
	const r = rig();
	delete r.deps.observeHosting;
	const out = await go(r, [REBOOT([])]);
	assert.equal(out.status, 'refused');
	assert.match(out.reason, /no observeHosting dep is wired/);
	assert.deepEqual(r.calls, []);
});

void test('a clear node is observed once and then drained as before', async () => {
	const r = rig();
	const out = await go(r, [T('a', async () => ({ status: 'pass', reason: 'x' }))]);
	assert.equal(out.status, 'ran', out.reason);
	assert.deepEqual(r.observed, [NODE]);
	assert.equal(r.calls[0][0], 'drain');
});

void test('a read-only window on a prod node still runs: it loads and drains nothing', async () => {
	const r = rig({ hosting: { prod: true, why: 'live tenant' } });
	const out = await go(
		r,
		[T('disk-smr', async () => ({ status: 'pass', reason: 'cmr' }), { hold: 'none' })],
		{ prod: 'claw-fixture hosts prod work (cardtable; shared)' }
	);
	assert.equal(out.status, 'ran', out.reason);
	assert.deepEqual(r.observed, [], 'a read-only window has no reason to look');
	assert.ok(!r.calls.some(([c]) => c === 'drain'));
});

void test('--next skips a node the fleet data names as prod work, and says so', () => {
	const r = nextNode({
		manifest: FLEET_N,
		results: {},
		drains: {},
		tests: RAMP,
		nowMs: NOW_N,
		prod: { 'claw-a': 'claw-a hosts prod work (cardtable; shared)', 'claw-b': null },
	});
	assert.equal(r.node, 'claw-b');
	assert.deepEqual(r.due, ['claw-b']);
	assert.deepEqual(r.skipped, [
		{ node: 'claw-a', why: 'claw-a hosts prod work (cardtable; shared)' },
	]);
	const all = nextNode({
		manifest: FLEET_N,
		results: {},
		drains: {},
		tests: RAMP,
		nowMs: NOW_N,
		prod: { 'claw-a': 'a', 'claw-b': 'b' },
	});
	assert.equal(all.node, null);
	assert.equal(all.why, 'no node is due');
	assert.deepEqual(
		all.skipped.map((s) => s.node),
		['claw-a', 'claw-b']
	);
});

// ── one selection, any claw (2026-12-25): each test's hold decides ───────────

void test('a hosting claw runs the ci-hold tests of a mixed selection and skips the node-hold ones', async () => {
	const r = rig({ hosting: { prod: true, why: 'claw-fixture runs prod work' } });
	const ran = [];
	const mk = (id, hold) =>
		T(id, async () => (ran.push(id), { status: 'pass', reason: 'ok' }), { hold });
	const out = await go(r, [mk('ramp', 'node'), mk('canary-x', 'ci'), mk('read', 'none')]);
	assert.equal(out.status, 'ran', out.reason);
	assert.deepEqual(ran, ['canary-x', 'read']);
	assert.deepEqual(
		out.results.map((x) => [x.id, x.status]),
		[
			['ramp', 'skipped'],
			['canary-x', 'pass'],
			['read', 'pass'],
		],
		'the results keep the asked order'
	);
	assert.match(out.results[0].reason, /runs prod work; a qualification never drains/);
	const drain = r.calls.find((c) => c[0] === 'drain');
	assert.doesNotMatch(drain[3], /ramp/, 'the drain names what runs under it');
});

void test('a hosting read that failed keeps a node-hold test off as could-not-look, never skipped', async () => {
	const r = rig({ hosting: { prod: null, why: 'timed out' } });
	const ok = async () => ({ status: 'pass', reason: 'ok' });
	const out = await go(r, [T('ramp', ok), T('read', ok, { hold: 'none' })]);
	assert.deepEqual(
		out.results.map((x) => x.status),
		['could-not-look', 'pass']
	);
});

void test('ci-hold tests never read the hosting.slice, and the backstop takes only tests declared for it', async () => {
	const ok = async () => ({ status: 'pass', reason: 'ok' });
	const r = rig({ hosting: { prod: true, why: 'live tenant' } });
	assert.equal((await go(r, [T('c', ok, { hold: 'ci' })])).status, 'ran');
	assert.deepEqual(r.observed, []);
	const backstop = { machine: { role: 'backstop' } };
	const c = T('c', ok, { hold: 'ci', onBackstop: true });
	assert.equal((await go(rig(), [c], backstop)).status, 'ran');
	assert.equal((await go(rig(), [c, T('ramp', ok)], backstop)).status, 'refused');
});

void test('a test that does not apply is skipped with its reason; nothing left is a refusal', async () => {
	const ok = async () => ({ status: 'pass', reason: 'ok' });
	const no = T('jdk', ok, {
		hold: 'ci',
		appliesTo: ({ earned }) => (earned.includes('jdk21') ? null : 'jdk21 is not earned'),
	});
	const r = rig();
	const out = await go(r, [no]);
	assert.equal(out.status, 'refused');
	assert.match(out.reason, /jdk21 is not earned/);
	assert.deepEqual(r.calls, []);
	assert.equal((await go(rig(), [no], { earned: ['jdk21'] })).status, 'ran');
});
