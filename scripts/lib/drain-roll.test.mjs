/** The roll's sequencing (fleet-manager#265), with every effect a fake. */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { rollRefusal, runRoll } from './drain-roll.mjs';

const MIN = 60_000;

/**
 * A fleet where a drain holds its node for `holdPolls` looks, and the tenant
 * reads usable on it `backAfterPolls` status reads after the drain ends.
 */
function fleet({
	tenants = { a: ['cardtable'], b: ['cardtable'], c: [] },
	holdPolls = 2,
	backAfterPolls = 1,
	refuse = null,
	eachFails = null,
	each = false,
	neverBack = null,
} = {}) {
	let clock = 1_800_000_000_000;
	const events = [];
	const held = new Map();
	const releasedAt = new Map();
	const reads = new Map();
	const deps = {
		drain: (n) => {
			events.push(`drain ${n}`);
			assert.equal([...held.keys()].length, 0, `${n} drained while ${[...held.keys()]} was held`);
			if (refuse === n) return { ok: false, reason: 'drain: tenant-capacity: …' };
			held.set(n, each ? Infinity : holdPolls);
			return { ok: true };
		},
		undrain: (n) => {
			events.push(`undrain ${n}`);
			held.delete(n);
			releasedAt.set(n, clock);
			return { ok: true };
		},
		held: (n) => {
			if (!held.has(n)) return false;
			const left = held.get(n);
			if (left <= 0) {
				held.delete(n);
				releasedAt.set(n, clock);
				return false;
			}
			held.set(n, left - 1);
			return true;
		},
		primaries: (n) => tenants[n] ?? [],
		status: () => {
			const rows = Object.keys(tenants).map((n) => {
				const k = (reads.get(n) ?? 0) + (releasedAt.has(n) ? 1 : 0);
				reads.set(n, k);
				const back = releasedAt.has(n) && k > backAfterPolls && neverBack !== n;
				return {
					node: n,
					reachable: true,
					drain: null,
					tenants: (tenants[n] ?? []).map((t) => ({
						declared: { tenant: t },
						state: 'guaranteed',
						observed: { agent: back ? 'listening' : 'stopped' },
					})),
				};
			});
			events.push('status');
			return { generatedAt: new Date(clock).toISOString(), nodes: rows };
		},
		now: () => clock,
		sleep: (ms) => {
			clock += ms;
		},
		log: () => {},
	};
	if (each)
		deps.each = (n) => {
			events.push(`each ${n}`);
			return eachFails === n ? { ok: false, reason: 'exit 1' } : { ok: true };
		};
	return { deps, events, tick: () => clock };
}

test('one node at a time: the next is drained only once the last serves its tenant again', async () => {
	const f = fleet();
	const r = await runRoll(['a', 'b', 'c'], f.deps, { pollMs: MIN });
	assert.equal(r.ok, true);
	assert.deepEqual(r.done, ['a', 'b', 'c']);
	const order = f.events.filter((e) => e.startsWith('drain'));
	assert.deepEqual(order, ['drain a', 'drain b', 'drain c']);
	// a node with no tenant (c) needs no status read after its drain.
	assert.equal(f.events.at(-1), 'drain c');
});

test('--each: drain, run, lift, then wait for the tenant, then the next', async () => {
	const f = fleet({ each: true });
	const r = await runRoll(['a', 'b'], f.deps, { pollMs: MIN });
	assert.equal(r.ok, true);
	assert.deepEqual(
		f.events.filter((e) => !e.startsWith('status')),
		['drain a', 'each a', 'undrain a', 'drain b', 'each b', 'undrain b']
	);
});

test('a failed --each stops the roll with the node still drained, and the rest untouched', async () => {
	const f = fleet({ each: true, eachFails: 'a' });
	const r = await runRoll(['a', 'b', 'c'], f.deps, { pollMs: MIN });
	assert.equal(r.ok, false);
	assert.equal(r.stoppedAt, 'a');
	assert.match(r.why, /stays drained/);
	assert.deepEqual(r.untouched, ['b', 'c']);
	assert.ok(!f.events.includes('undrain a'));
});

test('a refused step stops the roll and says why', async () => {
	const f = fleet({ refuse: 'b' });
	const r = await runRoll(['a', 'b', 'c'], f.deps, { pollMs: MIN });
	assert.deepEqual([r.ok, r.done, r.stoppedAt, r.untouched], [false, ['a'], 'b', ['c']]);
	assert.match(r.why, /refused: drain: tenant-capacity/);
});

test('a node that does not serve again in time stops the roll, naming what it read', async () => {
	const f = fleet({ neverBack: 'a' });
	const r = await runRoll(['a', 'b'], f.deps, { pollMs: MIN, serveWaitMs: 5 * MIN });
	assert.equal(r.ok, false);
	assert.equal(r.stoppedAt, 'a');
	assert.match(
		r.why,
		/not serving again 5 min after its drain ended \(cardtable: unusable, the tenant is stopped\)/
	);
	assert.deepEqual(r.untouched, ['b']);
	assert.ok(!f.events.includes('drain b'));
});

test('a status document from before the drain ended is not evidence the node is back', async () => {
	const f = fleet();
	let first = true;
	const real = f.deps.status;
	f.deps.status = () => {
		const doc = real();
		if (first) {
			first = false;
			// Every slice listening, but generated before the release: must not count.
			return {
				generatedAt: new Date(0).toISOString(),
				nodes: doc.nodes.map((row) => ({
					...row,
					tenants: row.tenants.map((t) => ({ ...t, observed: { agent: 'listening' } })),
				})),
			};
		}
		return doc;
	};
	const r = await runRoll(['a'], f.deps, { pollMs: MIN, serveWaitMs: 0 });
	assert.equal(r.ok, false);
	assert.match(r.why, /from before the drain ended/);
});

test('rollRefusal: a roll times each step itself and every step must end', () => {
	const args = (values = {}, flags = []) => ({
		has: (f) => flags.includes(f),
		value: (f) => values[f] ?? null,
	});
	assert.equal(rollRefusal({ nodes: ['a', 'b'], ...args({ '--for': '20m' }) }), null);
	assert.equal(rollRefusal({ nodes: ['a'], ...args({ '--each': 'true' }) }), null);
	assert.match(rollRefusal({ nodes: ['a', 'a'], ...args({ '--for': '1h' }) }), /twice/);
	assert.match(
		rollRefusal({ nodes: ['a', 'b'], ...args({ '--at': 'x', '--for': '1h' }) }),
		/--at gives every node/
	);
	assert.match(rollRefusal({ nodes: ['a', 'b'], ...args({}) }), /must end on its own/);
	assert.match(
		rollRefusal({ nodes: ['a', 'b'], ...args({ '--for': '1h' }, ['--undo']) }),
		/--undo/
	);
	assert.match(rollRefusal({ nodes: [], ...args({ '--each': 'x' }) }), /name at least one/);
});
