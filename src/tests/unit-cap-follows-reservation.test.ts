/**
 * fleet-manager#177: a claw unit's `MemoryMax` is THAT NODE's ceiling, the same
 * number admission reserved against there — never the fleet's smallest claw.
 *
 * Measured 2026-11-28 19:06:23Z on claw-10: cardtable's `e2e` job was admitted
 * against claw-10's ~13.8 GB ceiling with an 8192 MB lower-bound reserve, then
 * ran in a unit capped at claw-2's 6336 MB (`memory: usage 6488064kB, limit
 * 6488064kB`) and was memcg-OOM-killed. Admission promised the job memory the
 * unit was not permitted to use.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { RepoReserve } from '../lib/job-reserve.js';
import { dispatchEphemeral } from '../runners/ephemeral-tick.js';
import type { NodeState } from '../runners/placement-node-state.js';
import { refusalFor } from '../runners/placement-refusal.js';

const CARDTABLE = 'WolffM/hadoku-cardtable';
const SMALL = 'WolffM/hadoku-crossposter';

/** claw-2's shape (the fleet minimum) beside claw-10's, as the live manifest has them. */
const NODES = {
	'claw-small': { installed: 7872, minFreeMb: 1536 },
	'claw-big': { installed: 15915, minFreeMb: 2048 },
} as const;

const RESERVES = new Map<string, RepoReserve>([
	[CARDTABLE, { mb: 8192, basis: 'measured', runs: 5613, lowerBound: true }],
	[SMALL, { mb: 1047, basis: 'measured', runs: 101 }],
]);

async function tick() {
	const names = Object.keys(NODES) as (keyof typeof NODES)[];
	const seen: { nodes: NodeState[]; capFor: (repo: string, node: string) => number }[] = [];
	const input = {
		fleetProbe: new Map(names.map((n) => [n, { reachable: true, busyRepos: new Map() }])),
		ephemeral: new Set(names),
		nodes: Object.fromEntries(
			names.map((n) => [
				n,
				{
					labels: ['hadoku-builder'],
					maxConcurrent: 2,
					minFreeMb: NODES[n].minFreeMb,
					slice: { unitMaxMb: 4096 },
				},
			])
		),
		isSick: () => false,
		repos: [CARDTABLE, SMALL],
	};
	// `$7 $2`: available and installed, off one `free -m` line — the box idle —
	// then the space probe's `/tmp` (free, size) and `_work` free lines.
	const sh = async (n: keyof typeof NODES, cmd: string) => {
		const free = NODES[n].installed - 400;
		return cmd.includes('$7, $2') ? `${free} ${NODES[n].installed}\n9000 9000\n90000\n` : `${free}`;
	};
	const run = async (i: {
		nodes: NodeState[];
		memoryMaxMbFor: (repo: string, node: string) => number;
	}) => {
		seen.push({ nodes: i.nodes, capFor: i.memoryMaxMbFor });
		return { minted: 0, failed: 0, skipped: 0, inFlight: 0, reaped: 0 };
	};
	const gh = { get: async () => null, write: async () => ({ ok: true, status: 200 }) } as never;
	await dispatchEphemeral(input as never, 'tok', gh, sh as never, run as never, RESERVES);
	assert.equal(seen.length, 1, 'the tick must reach the dispatcher');
	return seen[0];
}

test('#177: each claw unit is capped at its OWN ceiling, not the smallest claw', async () => {
	const { capFor } = await tick();
	assert.equal(capFor(CARDTABLE, 'claw-big'), 15915 - 2048, 'claw-10 shape: MemTotal − minFreeMb');
	assert.equal(capFor(CARDTABLE, 'claw-small'), 7872 - 1536, 'claw-2 shape keeps its own');
});

test('#177: wherever admission places a job, the unit can hold the whole reservation', async () => {
	const { nodes, capFor } = await tick();
	let admittedSomewhere = 0;
	for (const repo of [CARDTABLE, SMALL]) {
		for (const ns of nodes) {
			const verdict = refusalFor(ns, ['hadoku-builder'], repo);
			if (verdict.reason !== null) continue;
			admittedSomewhere++;
			const reserved = verdict.requiredMb ?? ns.requiredMb;
			assert.ok(
				capFor(repo, ns.name) >= reserved,
				`${repo} on ${ns.name}: admitted at ${reserved} MB but the unit would be capped at ` +
					`${capFor(repo, ns.name)} MB — the kernel kills it inside its own reservation`
			);
		}
	}
	assert.ok(admittedSomewhere >= 3, 'the rig must actually admit work, or the loop proves nothing');
});

test('#177: a node that cannot give the lower-bound reserve is refused, not under-capped', async () => {
	const { nodes } = await tick();
	const small = nodes.find((n) => n.name === 'claw-small');
	const big = nodes.find((n) => n.name === 'claw-big');
	assert.ok(small && big);
	assert.match(refusalFor(small, ['hadoku-builder'], CARDTABLE).reason ?? '', /^placement:/);
	assert.equal(refusalFor(big, ['hadoku-builder'], CARDTABLE).reason, null);
});
