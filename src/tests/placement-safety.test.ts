/**
 * Tests for `runners/placement.ts`: fork-safety (`isForkSafe`), the base
 * placement walk order, and the two reserve-admission issues over the
 * repo's own (possibly lower-bound) memory figure (#76, #77). Split out of
 * placement.test.ts (wave 5o lane B) — see
 * `src/tests/helpers/placement-rig.ts` for the shared `m()`/`ORDER` fixture.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { choosePlacement } from '../runners/placement.js';
import { isForkSafe } from '../runners/placement-fork-safety.js';
import { m, ORDER, installPlacementRig } from './helpers/placement-rig.js';
import { UNSEEN_JOB_FLOOR_HOLD_SEC, floorForJob, jobSplitOf } from '../lib/job-reserve.js';

installPlacementRig();

// --- B8: fork safety --------------------------------------------------------

test('a same-repo branch push is first-party', () => {
	assert.equal(
		isForkSafe({
			repository: { full_name: 'WolffM/hadoku_site' },
			head_repository: { full_name: 'WolffM/hadoku_site', fork: false },
			event: 'push',
		}).ok,
		true
	);
});

test('a fork PR is refused even when the fork flag is absent', () => {
	// Two independent signals, because relying on `fork` alone trusts one field
	// on a payload we did not generate.
	const r = isForkSafe({
		repository: { full_name: 'WolffM/hadoku_site' },
		head_repository: { full_name: 'someone/hadoku_site' },
		event: 'pull_request',
	});
	assert.equal(r.ok, false);
	assert.match(r.reason ?? '', /not WolffM\/hadoku_site/);
});

test('the fork flag alone is enough to refuse', () => {
	const r = isForkSafe({
		repository: { full_name: 'WolffM/x' },
		head_repository: { full_name: 'WolffM/x', fork: true },
	});
	assert.equal(r.ok, false);
	assert.match(r.reason ?? '', /is a fork/);
});

test('pull_request_target is refused outright', () => {
	const r = isForkSafe({
		repository: { full_name: 'WolffM/x' },
		head_repository: { full_name: 'WolffM/x' },
		event: 'pull_request_target',
	});
	assert.equal(r.ok, false);
});

test('a cron or dispatch run has no head repository and is first-party', () => {
	// Only someone with write access can trigger these, so absence of a head repo
	// is not absence of proof.
	assert.equal(isForkSafe({ repository: { full_name: 'WolffM/x' }, event: 'schedule' }).ok, true);
});

test('FAILS CLOSED on an unrecognisable run', () => {
	// The opposite polarity to every other guard here. A false skip costs work; a
	// false allow runs a stranger's code on a box holding vault credentials.
	assert.equal(isForkSafe({}).ok, false);
	assert.equal(isForkSafe({ head_repository: { full_name: 'x/y' } }).ok, false);
});

// --- B10: placement order ---------------------------------------------------

test('placement takes the first node in the order that can serve', () => {
	const p = choosePlacement(ORDER, [m('claw-2'), m('claw-1'), m('claw-3'), m('hokon')]);
	assert.equal(p.node, 'claw-2');
	assert.deepEqual(p.passed, []);
});

test('a full node falls through to the next one, and says why', () => {
	// All four EQUALLY busy (#102: busy outranks nothing else here, so this
	// keeps the walk in the order's own position, same as before busy was
	// ranked at all) — claw-1's own cap is raised so the tie does not ALSO
	// refuse it.
	const p = choosePlacement(ORDER, [
		m('claw-2', { liveUnits: 3 }),
		m('claw-1', { liveUnits: 3, maxConcurrent: 4 }),
		m('claw-3', { liveUnits: 3 }),
		m('hokon', { liveUnits: 3 }),
	]);
	assert.equal(p.node, 'claw-1');
	assert.equal(p.passed.length, 1);
	assert.match(p.passed[0].reason, /at capacity/);
});

test('the production host is reached only when everything above it is full', () => {
	// All four EQUALLY busy, for the same reason as the test above — hokon's
	// own cap is raised so the tie does not ALSO refuse the one node meant to
	// succeed.
	const p = choosePlacement(ORDER, [
		m('claw-2', { liveUnits: 3 }),
		m('claw-1', { liveUnits: 3, healthy: false }),
		m('claw-3', { liveUnits: 3, eligible: false }),
		m('hokon', { liveUnits: 3, maxConcurrent: 4 }),
	]);
	assert.equal(p.node, 'hokon');
	assert.deepEqual(
		p.passed.map((x) => x.node),
		['claw-2', 'claw-1', 'claw-3']
	);
});

test('memory pressure alone can push a job to the next node', () => {
	// The count cap would allow this; 3 GB of unreclaimable would not fit.
	const p = choosePlacement(ORDER, [
		m('claw-2', { freeMb: 3000, requiredMb: 2900 }),
		m('claw-1', { freeMb: 9000, requiredMb: 2900 }),
	]);
	assert.equal(p.node, 'claw-1');
	assert.match(p.passed[0].reason, /memory/);
});

// --- requiredMbByRepo: the repo's own (possibly lower-bound) reserve (#76) --

test('requiredMbByRepo overrides the node-level requiredMb for the repo it names', () => {
	// claw-2's node-level requiredMb (900) would admit; brave-quartet's own
	// known floor (6,313 MB, flagged a lower bound) does not fit claw-2's
	// 6,313 MB slice even alone — PLACEMENT, not the node-level number.
	const node = m('claw-2', {
		freeMb: 6313 + 1536,
		sliceCeilingMb: 6313,
		requiredMbByRepo: new Map([['WolffM/brave-quartet', { mb: 6313, lowerBound: true }]]),
	});
	const other = m('claw-1', { freeMb: 9000 });
	assert.equal(
		choosePlacement(ORDER, [node, other], [], 'WolffM/brave-quartet').node,
		'claw-1',
		'claw-2 is refused on the repo figure; a cheap job for claw-2 still works'
	);
	assert.equal(
		choosePlacement(ORDER, [node, other], [], 'WolffM/other-repo').node,
		'claw-2',
		'a repo absent from the map falls through to the node-level requiredMb, unchanged'
	);
});

// --- the floor is the JOB's, not the repo's (fleet-manager#187) -------------

/**
 * bomberman as it stood on 2026-11-29: `game-check` capped at 13,596 of a
 * 13,830 MB slice on claw-5, `update` never capped (p95 2,219 MB). The node
 * below has claw-5's 13,830 MB slice ceiling. `update` sat queued 53 minutes on the repo
 * floor while claw-1..5 were idle.
 */
function bombermanNode(): ReturnType<typeof m> {
	return m('claw-2', {
		freeMb: 13830 + 1536,
		sliceCeilingMb: 13830,
		requiredMbByRepo: new Map([
			[
				'WolffM/hadoku-bomberman',
				{
					mb: 13596,
					lowerBound: true,
					jobFloorsMb: { 'game-check': 13596, 'publish-game': 6336 },
					unclippedJobs: ['changes', 'check', 'update'],
				},
			],
		]),
	});
}

test('#187: a job never capped is not held to its sibling job’s floor', () => {
	const p = choosePlacement(ORDER, [bombermanNode()], [], 'WolffM/hadoku-bomberman', {
		jobName: 'update',
	});
	assert.equal(p.node, 'claw-2', `update must place: ${JSON.stringify(p.passed)}`);
});

test('#187: the capped job itself is still refused on a slice its floor does not clear', () => {
	const p = choosePlacement(ORDER, [bombermanNode()], [], 'WolffM/hadoku-bomberman', {
		jobName: 'game-check',
	});
	assert.equal(p.node, undefined);
	assert.match(p.passed[0].reason, /^placement: job game-check's known floor is 13596MB/);
});

test('#187: a job name the metrics never saw keeps the repo floor', () => {
	// GitHub's display name (`name:`) is not GITHUB_JOB. An unmatched name,
	// or a shard whose job the metrics never saw, must never loosen the floor.
	for (const jobName of ['Game check', 'lint (22)', 'check (ubuntu, 22)', undefined]) {
		const p = choosePlacement(ORDER, [bombermanNode()], [], 'WolffM/hadoku-bomberman', {
			jobName,
		});
		assert.equal(p.node, undefined, `jobName ${String(jobName)}`);
		assert.match(p.passed[0].reason, /^placement: this repo's known floor is 13596MB/);
	}
});

/**
 * dataplatform on 2026-12-03: `pytest-gpu`/`train` capped at 8,192/8,833 MB,
 * and its first vibeCheck `Static Analysis` (labels `avx2`) never ran, so the
 * roster held no name for it. Run 47086788741 sat 7 h: claw-2's 6,336 MB
 * slice never clears 8,192 + 10%, and claw-8 never had 8,192 + 3,876 MB free.
 */
function dataplatformNodes(): ReturnType<typeof m>[] {
	const requiredMbByRepo = new Map([
		[
			'WolffM/hadoku-dataplatform',
			{
				mb: 8192,
				lowerBound: true,
				jobFloorsMb: { 'pytest-gpu': 8192, train: 8833 },
				unclippedJobs: ['e2e', 'lint', 'pytest', 'update'],
				jobNames: { 'pytest (gpu)': 'pytest-gpu' },
			},
		],
	]);
	return [
		m('claw-2', { freeMb: 6611, requiredMb: 3400, sliceCeilingMb: 6336, requiredMbByRepo }),
		// claw-8's figures, under a name the rig's ORDER walks.
		m('claw-1', {
			freeMb: 11084,
			requiredMb: 3400,
			minFreeMb: 3876,
			sliceCeilingMb: 13862,
			requiredMbByRepo,
		}),
	];
}

test('#187: a job with no history of its own is held to the repo floor, then places', () => {
	const ask = (queuedSec: number | undefined) =>
		choosePlacement(ORDER, dataplatformNodes(), [], 'WolffM/hadoku-dataplatform', {
			jobName: 'Static Analysis',
			queuedSec,
		});
	const young = ask(30);
	assert.equal(young.node, undefined, 'held while young: the floor may be an unpaired alias');
	assert.deepEqual(
		young.passed.filter((x) => x.node === 'claw-2' || x.node === 'claw-1').map((x) => x.holdSec),
		[UNSEEN_JOB_FLOOR_HOLD_SEC, UNSEEN_JOB_FLOOR_HOLD_SEC],
		'each refusal is one the clock lifts, so the dispatcher re-asks at the hold'
	);
	assert.match(young.passed[0].reason, /has no history of its own/);
	assert.equal(ask(undefined).node, undefined, 'an unknown queue age keeps the floor');
	const placed = ask(UNSEEN_JOB_FLOOR_HOLD_SEC);
	assert.ok(placed.node, `placed at the hold: ${JSON.stringify(placed.passed)}`);
	assert.equal(placed.node, 'claw-2', 'claw-2 takes it once its slice need not clear 8,192 MB');
	assert.equal(placed.requiredMb, undefined, 'as an ordinary job, at the node reserve');
});

test('#187: the lifted hold never loosens a job with history of its own', () => {
	for (const jobName of ['train', 'pytest (gpu)']) {
		const p = choosePlacement(ORDER, dataplatformNodes(), [], 'WolffM/hadoku-dataplatform', {
			jobName,
			queuedSec: 7 * 3600,
		});
		assert.equal(p.node, undefined, `${jobName} still clears its own floor`);
		assert.ok(
			p.passed.every((x) => x.holdSec === undefined),
			`${jobName}: no clock lifts a capped job's floor`
		);
	}
});

test('#187: a floor refusal for an unseen job that the node would refuse anyway is no hold', () => {
	// Full node: the floor is not what refuses, so the refusal carries no hold.
	const [, big] = dataplatformNodes();
	const full = { ...big, freeMb: 3000 };
	const p = choosePlacement(ORDER, [full], [], 'WolffM/hadoku-dataplatform', {
		jobName: 'Static Analysis',
		queuedSec: 30,
	});
	assert.equal(p.node, undefined);
	assert.equal(p.passed[0].holdSec, undefined);
});

test('#187: a roster without the split applies the repo floor to every job, as before', () => {
	const node = m('claw-2', {
		freeMb: 13830 + 1536,
		sliceCeilingMb: 13830,
		requiredMbByRepo: new Map([['WolffM/hadoku-bomberman', { mb: 13596, lowerBound: true }]]),
	});
	for (const queuedSec of [undefined, 7 * 3600]) {
		const p = choosePlacement(ORDER, [node], [], 'WolffM/hadoku-bomberman', {
			jobName: 'update',
			queuedSec,
		});
		assert.equal(p.node, undefined, 'no split cannot say which job was capped: never lifted');
	}
});

test('#187: a smaller job floor is still a floor', () => {
	// publish-game's own 6,336 MB floor does not clear a 6,336 MB slice with
	// 10% headroom, while game-check's larger figure is not what refused it.
	const node = m('claw-2', {
		freeMb: 6336 + 1536,
		sliceCeilingMb: 6336,
		requiredMbByRepo: bombermanNode().requiredMbByRepo,
	});
	const p = choosePlacement(ORDER, [node], [], 'WolffM/hadoku-bomberman', {
		jobName: 'publish-game',
	});
	assert.equal(p.node, undefined);
	assert.match(p.passed[0].reason, /job publish-game's known floor is 6336MB/);
});

test('requiredMbByRepo does nothing when no `repo` is supplied to choosePlacement', () => {
	const node = m('claw-2', {
		freeMb: 6313 + 1536,
		sliceCeilingMb: 6313,
		requiredMbByRepo: new Map([['WolffM/brave-quartet', { mb: 6313, lowerBound: true }]]),
	});
	assert.equal(
		choosePlacement(ORDER, [node]).node,
		'claw-2',
		'no repo means no lookup — today’s walk, unchanged'
	);
});

test('requiredMbByRepo is NEVER consulted for an ordinary (non-lowerBound) repo, above the node figure', () => {
	// A repo MEASURED above the node's hand-set requiredMb must NOT newly refuse
	// a node it fits on today — only a PROVEN lower bound may move anything
	// (manager scope correction, 2026-10-02). claw-2's node-level requiredMb is
	// 900 (the `m()` default); a repo whose own figure is 5,000 and NOT a lower
	// bound must still admit here exactly as it does with no map at all.
	const node = m('claw-2', {
		freeMb: 2600, // 900 fits (after 1536 >= minFreeMb); 5,000 would not
		requiredMbByRepo: new Map([['WolffM/measured-heavy', { mb: 5000, lowerBound: false }]]),
	});
	assert.equal(
		choosePlacement(ORDER, [node], [], 'WolffM/measured-heavy').node,
		'claw-2',
		'an ordinary repo above the node figure must not be refused on its own number'
	);
});

test('requiredMbByRepo is NEVER consulted for an ordinary (non-lowerBound) repo, below the node figure', () => {
	// The other direction: a repo measured BELOW the node figure must not pack
	// tighter than today either. claw-2 at 2,435 MB free clears 900 (leaving
	// 1,535, just under minFreeMb 1536 — refused on the NODE figure) but would
	// easily clear an (unconsulted) 200 MB repo figure if it were read.
	const node = m('claw-2', {
		freeMb: 2435,
		requiredMbByRepo: new Map([['WolffM/measured-light', { mb: 200, lowerBound: false }]]),
	});
	const p = choosePlacement(ORDER, [node], [], 'WolffM/measured-light');
	assert.equal(
		p.node,
		undefined,
		'refused on the NODE figure (900), not admitted on the repo one (200)'
	);
	assert.match(p.passed[0].reason, /memory/);
});

// --- Placement.requiredMb: the reserve admission actually used (#77) -------

test('a lower-bound placement carries the reserve ADMISSION ACTUALLY USED, not the node figure', () => {
	// claw-2's flat requiredMb is 900; brave-quartet's proven floor raises what
	// admission checks to max(900, 6313) = 6313. A caller decrementing freeMb by
	// the node figure instead of this would under-charge the tick by 5,413 MB —
	// exactly the double-book this issue is about.
	const node = m('claw-2', {
		freeMb: 6313 + 1536,
		sliceCeilingMb: 6313 + 1536,
		requiredMbByRepo: new Map([['WolffM/brave-quartet', { mb: 6313, lowerBound: true }]]),
	});
	const p = choosePlacement(ORDER, [node], [], 'WolffM/brave-quartet');
	assert.equal(p.node, 'claw-2');
	assert.equal(p.requiredMb, 6313, 'the reserve actually checked, not the node-level 900');
});

test('an ordinary repo leaves Placement.requiredMb undefined — the caller falls back to the node figure', () => {
	// No entry in the map at all.
	assert.equal(
		choosePlacement(ORDER, [m('claw-2')], [], 'WolffM/plain-repo').requiredMb,
		undefined
	);
	// An entry that exists but is not a lower bound — never consulted, same as
	// the refusal tests above.
	const node = m('claw-2', {
		requiredMbByRepo: new Map([['WolffM/measured-heavy', { mb: 5000, lowerBound: false }]]),
	});
	assert.equal(
		choosePlacement(ORDER, [node], [], 'WolffM/measured-heavy').requiredMb,
		undefined,
		'a non-lower-bound figure must not surface as the reserve used either'
	);
	// No repo supplied at all.
	assert.equal(choosePlacement(ORDER, [m('claw-2')]).requiredMb, undefined);
});

test('a lower-bound reserve below the node figure still surfaces the RAISED number, never a smaller one', () => {
	// max(node.requiredMb, own.mb): the override can only raise, so a floor
	// smaller than the node's own figure must report the node figure back, not
	// its own (smaller) number — the same invariant `refusalFor` enforces for
	// admission, now visible to the caller that reads it off Placement.
	const node = m('claw-2', {
		requiredMb: 4000,
		requiredMbByRepo: new Map([['WolffM/small-but-capped', { mb: 1000, lowerBound: true }]]),
	});
	assert.equal(choosePlacement(ORDER, [node], [], 'WolffM/small-but-capped').requiredMb, 4000);
});

test('a full fleet QUEUES rather than forcing a mint', () => {
	// Forcing here is the OOM this workstream exists to prevent.
	const p = choosePlacement(
		ORDER,
		ORDER.map((n) => m(n, { liveUnits: 3 }))
	);
	assert.equal(p.node, undefined);
	assert.match(p.reason ?? '', /no node/);
	assert.equal(p.passed.length, 4, 'every node is accounted for, not silently skipped');
});

test('a node in the order but absent from the fleet is reported, not crashed on', () => {
	// `claw-1` refuses too (unhealthy), so the walk actually REACHES `ghost`
	// rather than stopping before it — #102's re-rank tries every PLACEABLE,
	// KNOWN node before a name the fleet never heard of (see `choosePlacement`'s
	// own doc on why `unknown` sorts last), so a `ghost` the walk never reaches
	// is simply never reported, which is correct, not silently dropped.
	const p = choosePlacement(['ghost', 'claw-1'], [m('claw-1', { healthy: false })]);
	assert.equal(p.node, undefined);
	assert.match(p.passed[0].reason, /unhealthy/);
	assert.match(p.passed[1].reason, /not in the fleet/);
});

test('a node with no `repo` supplied never carries affinity', () => {
	// Every call site written before this parameter existed. Omitting it must
	// reproduce today's ordering bit for bit — nothing here is a breaking
	// change to a caller that has not been wired up yet.
	const p = choosePlacement(ORDER, [m('claw-2'), m('claw-1', { warmRepo: 'WolffM/hadoku_site' })]);
	assert.equal(p.node, 'claw-2');
	assert.equal(p.viaAffinity, false);
});

// --- a matrix shard is looked up as its job (fleet-manager#190) -------------

/**
 * cardtable on 2026-11-30: repo floor 8192 MB, `forge-e2e` 8192 and
 * `forge-pvp` 6336 capped, `unit` never capped. claw-2's slice (~6.2 GB) is
 * under every one of those floors, so only the shard's own entry decides.
 */
function cardtableClaw2(): ReturnType<typeof m> {
	return m('claw-2', {
		freeMb: 6200 + 1536,
		sliceCeilingMb: 6200,
		requiredMbByRepo: new Map([
			[
				'WolffM/hadoku-cardtable',
				{
					mb: 8192,
					lowerBound: true,
					jobFloorsMb: { 'forge-e2e': 8192, 'forge-pvp': 6336 },
					unclippedJobs: ['check', 'unit', 'update'],
				},
			],
		]),
	});
}

test("#190: `unit (1/2)` is cardtable's never-capped `unit`, not the repo floor", () => {
	for (const jobName of ['unit (1/2)', 'unit (2/2)']) {
		const p = choosePlacement(ORDER, [cardtableClaw2()], [], 'WolffM/hadoku-cardtable', {
			jobName,
		});
		assert.equal(p.node, 'claw-2', `${jobName} must place: ${JSON.stringify(p.passed)}`);
	}
});

test("#190: `forge-e2e (3)` carries forge-e2e's own floor", () => {
	const p = choosePlacement(ORDER, [cardtableClaw2()], [], 'WolffM/hadoku-cardtable', {
		jobName: 'forge-e2e (3)',
	});
	assert.equal(p.node, undefined);
	assert.match(p.passed[0].reason, /^placement: job forge-e2e's known floor is 8192MB/);
});

test("#190: an exact entry wins over the shard's kind", () => {
	const own = {
		mb: 8192,
		lowerBound: true,
		jobFloorsMb: { 'unit (1/2)': 9000 },
		unclippedJobs: ['unit'],
	};
	assert.deepEqual(floorForJob(own, 'unit (1/2)'), { mb: 9000, job: 'unit (1/2)' });
	assert.equal(floorForJob(own, 'unit (2/2)'), undefined);
	assert.deepEqual(floorForJob(own, 'forge-e2e (3)'), { mb: 8192, unseen: true });
});

// --- a display name is resolved to the job id it ran as (fleet-manager#190) --

/**
 * cardtable's live roster on 2026-12-02, with the display-name pairs the
 * runner join observed. Before them, every name below fell to the 8192 MB
 * repo floor: 1,868 refusals on 12-01 and 12-02.
 */
function cardtableWithNames(): ReturnType<typeof m> {
	return m('claw-2', {
		freeMb: 6200 + 1536,
		sliceCeilingMb: 6200,
		requiredMbByRepo: new Map([
			[
				'WolffM/hadoku-cardtable',
				{
					mb: 8192,
					lowerBound: true,
					jobFloorsMb: { 'forge-e2e': 8192, 'forge-pvp': 6336 },
					unclippedJobs: ['dispatch-redeploy', 'forge-jvm-judge', 'publish', 'report', 'unit'],
					jobNames: {
						'dispatch redeploy': 'dispatch-redeploy',
						'judge forge-jvm': 'forge-jvm-judge',
						'publish (game-ui, NPMJS_GAME_UI)': 'publish',
						'report main': 'report',
					},
				},
			],
		]),
	});
}

test('#190: a display name that is not its job id places as the job it ran as', () => {
	for (const jobName of [
		'publish (game-ui, NPMJS_GAME_UI)',
		'judge forge-jvm',
		'dispatch redeploy',
		'report main',
	]) {
		const p = choosePlacement(ORDER, [cardtableWithNames()], [], 'WolffM/hadoku-cardtable', {
			jobName,
		});
		assert.equal(p.node, 'claw-2', `${jobName} must place: ${JSON.stringify(p.passed)}`);
	}
});

test('#190: an observed pair is the only answer for its display name', () => {
	// `check` displays as `static`, and `static` is also another job's id: the
	// observed pair says which one ran, so the exact-name entry is not asked.
	const own = {
		mb: 8192,
		lowerBound: true,
		jobFloorsMb: { static: 9000 },
		unclippedJobs: ['check'],
		jobNames: { static: 'check' },
	};
	assert.equal(floorForJob(own, 'static'), undefined);
	// A pair to a job the roster holds neither way keeps the repo floor.
	assert.deepEqual(floorForJob({ ...own, jobNames: { static: 'gone' } }, 'static'), {
		mb: 8192,
		unseen: true,
	});
	// A display name with no pair is still asked as itself, then as its kind.
	assert.equal(floorForJob(own, 'check (1/2)'), undefined);
	assert.deepEqual(floorForJob(own, 'never seen'), { mb: 8192, unseen: true });
	assert.deepEqual(floorForJob(own, undefined), { mb: 8192 }, 'an unknown name is not unseen');
});

test('#190: jobSplitOf keeps the display-name pairs, and drops only them when malformed', () => {
	const split = { jobFloorsMb: { a: 9000 }, unclippedJobs: ['b'] };
	assert.deepEqual(jobSplitOf({ ...split, jobNames: { 'b (x)': 'b' } }), {
		...split,
		jobNames: { 'b (x)': 'b' },
	});
	assert.deepEqual(jobSplitOf({ ...split, jobNames: { 'b (x)': 7 } }), split);
	assert.deepEqual(jobSplitOf({ ...split, jobNames: ['b'] }), split);
	assert.deepEqual(jobSplitOf(split), split);
});
