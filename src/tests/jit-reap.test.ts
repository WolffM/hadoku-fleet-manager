import { test } from 'node:test';
import assert from 'node:assert/strict';

import { reapJitRunners } from '../runners/ephemeral-exec-reap.js';
import { JIT_IDLE_LISTENER_MAX_MS } from '../lib/jit-reap-cadence.js';
import { fakeGh, fakeShell } from './helpers/fleet-fakes.js';
import { SWEEP_CONCURRENCY } from '../lib/concurrency.js';

const NOW = 1_787_797_008_000;
const mins = (n: number) => n * 60_000;

/** A JIT name minted `agoMs` before NOW. */
const name = (node: string, runId: number, agoMs: number) =>
	`jit-${node}-hadoku-rally-r${runId}-${Math.floor((NOW - agoMs) / 1000)}`;

function harness(opts: {
	runners: { id: number; name: string; busy?: boolean }[];
	liveUnits?: string[];
	unreachable?: string[];
}) {
	const gh = fakeGh({ runners: opts.runners });
	const sh = async (node: string, cmd: string) => {
		if (opts.unreachable?.includes(node)) return null;
		return fakeShell({ units: opts.liveUnits })(node, cmd);
	};
	// Deleted ids, recovered from the paths the shared fake recorded.
	const deleted = {
		get length() {
			return gh.writes.filter((w) => /\/actions\/runners\/\d+$/.test(w)).length;
		},
	};
	void deleted;
	return {
		get deleted() {
			return gh.writes
				.filter((w) => /\/actions\/runners\/(\d+)$/.test(w))
				.map((w) => Number(/(\d+)$/.exec(w)![1]));
		},
		sh,
		gh,
	};
}

test('an orphaned registration past its grace is removed', async () => {
	// A registration GitHub can see is one GitHub will SCHEDULE ONTO. An orphan
	// takes a job and nothing answers, so the job hangs to its timeout.
	const h = harness({ runners: [{ id: 1, name: name('claw-3', 7, mins(30)) }] });
	const r = await reapJitRunners(['WolffM/x'], ['claw-3'], 'tok', h.gh, h.sh, { nowMs: NOW });
	assert.deepEqual(h.deleted, [1]);
	assert.equal(r.reaped, 1);
});

test('a registration whose listener is alive is never touched', async () => {
	const live = name('claw-3', 7, mins(90));
	const h = harness({ runners: [{ id: 1, name: live }], liveUnits: [live] });
	const r = await reapJitRunners(['WolffM/x'], ['claw-3'], 'tok', h.gh, h.sh, { nowMs: NOW });
	assert.deepEqual(h.deleted, [], 'deleting this kills a job mid-flight');
	assert.equal(r.kept, 1);
});

/**
 * THE SAFETY CONTROL FOR ISSUE #22, AND THE ONE THIS FILE IS MUTATION-TESTED ON.
 *
 * Every other guard in the sweep is an inference: no live unit seen, a name too
 * old to vouch for, a node that answered. `busy` is not an inference — it is
 * GitHub saying it has ASSIGNED A JOB to this runner, from the party that did
 * the assigning. Delete the registration under it and the job dies mid-flight.
 *
 * The setup is deliberately the WORST case for every other guard at once: the
 * node is reachable and reports no unit by that name (so `liveUnits` says
 * orphan), and the mint epoch is half an hour past the ten-minute grace (so the
 * age says orphan). Under the pre-#22 sweep that registration is deleted. The
 * ONLY thing standing between the job and its death is `busy`, which is exactly
 * what makes reverting the check a test failure rather than a coverage note.
 */
test('a BUSY registration is never reaped, however orphaned it looks to the node', async () => {
	const h = harness({
		runners: [{ id: 1, name: name('claw-3', 7, mins(30)), busy: true }],
		liveUnits: [],
	});
	const r = await reapJitRunners(['WolffM/x'], ['claw-3'], 'tok', h.gh, h.sh, { nowMs: NOW });
	assert.deepEqual(
		h.deleted,
		[],
		'GitHub says a job is running on it; deleting the registration kills that job'
	);
	assert.equal(r.kept, 1);
});

test('a busy check is not a substitute for the age grace — an IDLE aged orphan still goes', async () => {
	// The other half of the control. A guard that kept everything would pass the
	// test above and disable the sweep, which is the leak §12.8 exists for: an
	// orphan GitHub will schedule onto, with nothing listening.
	const h = harness({
		runners: [{ id: 1, name: name('claw-3', 7, mins(30)), busy: false }],
		liveUnits: [],
	});
	const r = await reapJitRunners(['WolffM/x'], ['claw-3'], 'tok', h.gh, h.sh, { nowMs: NOW });
	assert.deepEqual(h.deleted, [1]);
	assert.equal(r.reaped, 1);
});

test('a fresh mint inside the grace survives — mgmt-api restarts ~5x a day', async () => {
	// The listener may not have appeared yet. Reaping on "no unit seen" alone
	// would clear a fleet's worth of healthy mints on every redeploy, which is
	// why the grace is read from the NAME rather than held in memory.
	const h = harness({ runners: [{ id: 1, name: name('claw-3', 7, mins(1)) }] });
	const r = await reapJitRunners(['WolffM/x'], ['claw-3'], 'tok', h.gh, h.sh, { nowMs: NOW });
	assert.deepEqual(h.deleted, []);
	assert.equal(r.kept, 1);
});

test('nothing belonging to an UNREACHABLE node is reaped', async () => {
	// We cannot know whether its listeners are alive, and deleting one mid-job
	// is the outage this workstream exists to avoid. Waiting costs one sweep.
	const h = harness({
		runners: [{ id: 1, name: name('claw-3', 7, mins(30)) }],
		unreachable: ['claw-3'],
	});
	const r = await reapJitRunners(['WolffM/x'], ['claw-3'], 'tok', h.gh, h.sh, { nowMs: NOW });
	assert.deepEqual(h.deleted, []);
	assert.deepEqual(r.unreachable, ['claw-3']);
});

test('one unreachable node does not freeze the sweep for the others', async () => {
	const h = harness({
		runners: [
			{ id: 1, name: name('claw-3', 7, mins(30)) },
			{ id: 2, name: name('claw-1', 8, mins(30)) },
		],
		unreachable: ['claw-3'],
	});
	await reapJitRunners(['WolffM/x'], ['claw-3', 'claw-1'], 'tok', h.gh, h.sh, { nowMs: NOW });
	assert.deepEqual(h.deleted, [2], 'claw-1 is reachable and its orphan goes');
});

test('a standing (non-JIT) runner is never considered', async () => {
	const h = harness({ runners: [{ id: 9, name: 'claw-3' }] });
	const r = await reapJitRunners(['WolffM/x'], ['claw-3'], 'tok', h.gh, h.sh, { nowMs: NOW });
	assert.deepEqual(h.deleted, [], 'reaping a standing registration would deregister a real runner');
	assert.equal(r.kept, 0, 'it is not even counted — it is not ours');
});

test('an unparseable jit name is reapable immediately — an unaged name cannot be vouched for', async () => {
	const h = harness({ runners: [{ id: 3, name: 'jit-claw-3-legacy-no-epoch' }] });
	await reapJitRunners(['WolffM/x'], ['claw-3'], 'tok', h.gh, h.sh, { nowMs: NOW });
	assert.deepEqual(h.deleted, [3]);
});

/**
 * THE SWEEP MUST NOT BE SEQUENTIAL.
 *
 * Every listing here carries a 10s fetch timeout, and the dispatcher holds
 * `dispatchInFlight` for the whole pass. One repo at a time across 27 repos is
 * therefore up to 270s in which nothing is discovered or minted — and discovery
 * latency IS queue latency under all-JIT.
 *
 * Not theoretical: on 2026-09-07, 866 of these listings timed out in two hours
 * and the fleet stopped serving work from 01:56 to 04:08, missing every
 * 10-minute runner-health tick in between.
 *
 * Bounded, though, not `Promise.all`: one token serves this sweep, the queued-
 * runs poll and runner-health, and a wide simultaneous burst trips GitHub's
 * SECONDARY rate limit — which stalls all three.
 */
test('the repo sweep is bounded-concurrent — neither serial nor a burst', async () => {
	let open = 0;
	let maxOpen = 0;
	const repos = Array.from({ length: 12 }, (_, i) => `WolffM/r${i}`);
	const gh = {
		get: async () => {
			open++;
			maxOpen = Math.max(maxOpen, open);
			await new Promise((r) => setTimeout(r, 5));
			open--;
			return { runners: [] };
		},
		write: async () => ({ ok: true, status: 204 }),
	};

	await reapJitRunners(repos, ['claw-3'], 'tok', gh as never, fakeShell({}), { nowMs: NOW });

	assert.ok(
		maxOpen > 1,
		`sequential sweep: at a 10s timeout each this is minutes of blocked dispatch (max open ${maxOpen})`
	);
	assert.ok(
		maxOpen <= SWEEP_CONCURRENCY,
		`must stay under the shared bound — a burst trips the SECONDARY limit (max open ${maxOpen})`
	);
});

/** A job-scoped JIT name — the format that names the job it was minted for. */
const jobName = (node: string, jobId: number, agoMs: number) =>
	`jit-${node}-hadoku-bomberma-j${jobId}-r40010762625-${Math.floor((NOW - agoMs) / 1000)}`;

/**
 * STRANDED, NOT ORPHANED (fleet-manager#2). On 2026-10-23 a hokon mint for
 * bomberman registered without `hadoku-builder`: listener alive, idle, its job
 * queued beside it. Every orphan guard kept it — the unit was live — and
 * "already has a runner in flight" held the job off every claw until a hand
 * delete 59 minutes later. MUTATION: drop `stranded` from the live-unit guard
 * and the first case fails; drop any one of its conditions and the case that
 * isolates it fails.
 */
test('a live idle JIT past the grace beside its still-queued job is released', async () => {
	const stuck = jobName('hokon', 120610233720, mins(15));
	const h = harness({ runners: [{ id: 1, name: stuck, busy: false }], liveUnits: [stuck] });
	const r = await reapJitRunners(['WolffM/hadoku-bomberman'], ['hokon'], 'tok', h.gh, h.sh, {
		nowMs: NOW,
		queuedJobIds: new Set([120610233720]),
	});
	assert.deepEqual(h.deleted, [1]);
	assert.equal(r.reaped, 1);
	// The evidence matrix-cap.ts learns a max-parallel cap from (#294).
	assert.deepEqual(
		r.idleBeside.map((e) => [e.repo, e.jobId]),
		[['WolffM/hadoku-bomberman', 120610233720]]
	);
});

test('an idle JIT whose job is no longer queued is no cap evidence', async () => {
	const unit = jobName('hokon', 120610233720, mins(15));
	const h = harness({ runners: [{ id: 1, name: unit, busy: false }], liveUnits: [unit] });
	const r = await reapJitRunners(['WolffM/hadoku-bomberman'], ['hokon'], 'tok', h.gh, h.sh, {
		nowMs: NOW,
		queuedJobIds: new Set([999]),
	});
	// MUTATION: record every idle unit and this names job 120610233720.
	assert.deepEqual(r.idleBeside, []);
});

/**
 * DISPLACED (fleet-manager#173). On 2026-11-27 dispatch minted a claw-8 unit
 * for fleet-manager `publish` (heavy) at 04:47:30Z; GitHub gave the job to an
 * idle claw-2 unit a second later. The claw-8 unit idled 390 min, holding a
 * slot and claw-8's heavy hold, and refused the node work for 2.5 h. MUTATION:
 * drop `displaced` from the live-unit guard and the first case fails; drop any
 * one of its conditions and the case that isolates it fails.
 */
test('a live idle JIT past the grace whose job is NOT queued is released — another runner took it', async () => {
	const lost = jobName('claw-8', 140318102996, mins(15));
	const h = harness({ runners: [{ id: 1, name: lost, busy: false }], liveUnits: [lost] });
	const stops: string[] = [];
	const sh = async (node: string, cmd: string) => {
		if (cmd.includes('systemctl --user stop')) stops.push(`${node}:${cmd}`);
		return h.sh(node, cmd);
	};
	const r = await reapJitRunners(['WolffM/hadoku-bomberman'], ['claw-8'], 'tok', h.gh, sh, {
		nowMs: NOW,
		queuedJobIds: new Set([999]),
	});
	assert.deepEqual(h.deleted, [1]);
	assert.equal(r.reaped, 1);
	assert.equal(stops.length, 1, 'the unit is stopped too, so it no longer holds its slot');
	assert.ok(stops[0].startsWith('claw-8:') && stops[0].includes(lost));
});

test('a displaced-looking JIT inside the grace is kept — its job may have just started on it', async () => {
	const fresh = jobName('claw-8', 140318102996, mins(3));
	const h = harness({ runners: [{ id: 1, name: fresh, busy: false }], liveUnits: [fresh] });
	await reapJitRunners(['WolffM/hadoku-bomberman'], ['claw-8'], 'tok', h.gh, h.sh, {
		nowMs: NOW,
		queuedJobIds: new Set([999]),
	});
	assert.deepEqual(h.deleted, []);
});

test('a displaced-looking JIT whose listing omits `busy` is kept — only a positive idle releases it', async () => {
	const unknown = jobName('claw-8', 140318102996, mins(15));
	const h = harness({ runners: [{ id: 1, name: unknown }], liveUnits: [unknown] });
	const gh = Object.assign(Object.create(h.gh) as typeof h.gh, {
		get: async (path: string, token: string, repo?: string) => {
			const list = (await h.gh.get(path, token, repo)) as { runners: { busy?: boolean }[] };
			return { runners: list.runners.map(({ busy: _busy, ...r }) => r) };
		},
	});
	await reapJitRunners(['WolffM/hadoku-bomberman'], ['claw-8'], 'tok', gh, h.sh, {
		nowMs: NOW,
		queuedJobIds: new Set([999]),
	});
	assert.deepEqual(h.deleted, []);
});

test('an idle JIT is kept when the pass read no queue at all — "could not look" is not "not queued"', async () => {
	const idle = jobName('claw-8', 140318102996, mins(15));
	const h = harness({ runners: [{ id: 1, name: idle, busy: false }], liveUnits: [idle] });
	await reapJitRunners(['WolffM/hadoku-bomberman'], ['claw-8'], 'tok', h.gh, h.sh, { nowMs: NOW });
	assert.deepEqual(h.deleted, []);
});

test('an idle proof runner (job id 0) past the grace is kept — it waits for its own dispatch', async () => {
	const proof = jobName('claw-8', 0, mins(15));
	const h = harness({ runners: [{ id: 1, name: proof, busy: false }], liveUnits: [proof] });
	await reapJitRunners(['WolffM/hadoku-bomberman'], ['claw-8'], 'tok', h.gh, h.sh, {
		nowMs: NOW,
		queuedJobIds: new Set([999]),
	});
	assert.deepEqual(h.deleted, []);
});

test('a live JIT inside the grace is kept even with its job queued — assignment takes seconds, not zero', async () => {
	const fresh = jobName('hokon', 120610233720, mins(3));
	const h = harness({ runners: [{ id: 1, name: fresh, busy: false }], liveUnits: [fresh] });
	await reapJitRunners(['WolffM/hadoku-bomberman'], ['hokon'], 'tok', h.gh, h.sh, {
		nowMs: NOW,
		queuedJobIds: new Set([120610233720]),
	});
	assert.deepEqual(h.deleted, []);
});

test('a BUSY JIT is never released as stranded — GitHub gave it some job', async () => {
	const busy = jobName('hokon', 120610233720, mins(30));
	const h = harness({ runners: [{ id: 1, name: busy, busy: true }], liveUnits: [busy] });
	await reapJitRunners(['WolffM/hadoku-bomberman'], ['hokon'], 'tok', h.gh, h.sh, {
		nowMs: NOW,
		queuedJobIds: new Set([120610233720]),
	});
	assert.deepEqual(h.deleted, []);
});

test('a live JIT with a pre-job-scoped name is never released — it cannot say which job it is for', async () => {
	const legacy = name('hokon', 40010762625, mins(30));
	const h = harness({ runners: [{ id: 1, name: legacy, busy: false }], liveUnits: [legacy] });
	await reapJitRunners(['WolffM/x'], ['hokon'], 'tok', h.gh, h.sh, {
		nowMs: NOW,
		queuedJobIds: new Set([40010762625]),
	});
	assert.deepEqual(h.deleted, []);
});

/**
 * IDLE TOO LONG (fleet-manager#116). The unit backstop went from 6.5 h to five
 * days so it stops killing long jobs; an idle listener keeps its old 6.5 h bound
 * here instead. MUTATION: drop `idleExpired` from the live-unit guard and the
 * first case fails; accept an ABSENT `busy` and the second does.
 */
test('a live JIT GitHub reports idle past JIT_IDLE_LISTENER_MAX_MS is released', async () => {
	const idle = jobName('claw-1', 135447582122, JIT_IDLE_LISTENER_MAX_MS + mins(1));
	const h = harness({ runners: [{ id: 1, name: idle, busy: false }], liveUnits: [idle] });
	const r = await reapJitRunners(['WolffM/x'], ['claw-1'], 'tok', h.gh, h.sh, { nowMs: NOW });
	assert.deepEqual(h.deleted, [1]);
	assert.equal(r.reaped, 1);
});

test('an old live JIT whose listing omits `busy` is kept — only a positive idle releases it', async () => {
	const old = jobName('claw-1', 135447582122, JIT_IDLE_LISTENER_MAX_MS + mins(1));
	const h = harness({ runners: [{ id: 1, name: old }], liveUnits: [old] });
	// The shared fake fills `busy: false`; strip it, as a changed serialisation would.
	const gh = Object.assign(Object.create(h.gh) as typeof h.gh, {
		get: async (path: string, token: string, repo?: string) => {
			const list = (await h.gh.get(path, token, repo)) as { runners: { busy?: boolean }[] };
			return { runners: list.runners.map(({ busy: _busy, ...r }) => r) };
		},
	});
	await reapJitRunners(['WolffM/x'], ['claw-1'], 'tok', gh, h.sh, { nowMs: NOW });
	assert.deepEqual(h.deleted, []);
});

test('a BUSY JIT eight hours in is kept — that is a long job, the #116 casualty', async () => {
	const long = jobName('claw-1', 135447582122, mins(8 * 60));
	const h = harness({ runners: [{ id: 1, name: long, busy: true }], liveUnits: [long] });
	await reapJitRunners(['WolffM/x'], ['claw-1'], 'tok', h.gh, h.sh, { nowMs: NOW });
	assert.deepEqual(h.deleted, []);
});

test('with no queue reading, a live idle JIT younger than JIT_IDLE_LISTENER_MAX_MS is kept', async () => {
	const young = jobName('claw-1', 135447582122, JIT_IDLE_LISTENER_MAX_MS - mins(1));
	const h = harness({ runners: [{ id: 1, name: young, busy: false }], liveUnits: [young] });
	await reapJitRunners(['WolffM/x'], ['claw-1'], 'tok', h.gh, h.sh, { nowMs: NOW });
	assert.deepEqual(h.deleted, []);
});
