import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	summariseQueue,
	summarisePending,
	groupHeldJobs,
	summariseUnlisted,
	queueFindings,
	isSaturated,
	readQueuedWithRetry,
	queuedSinceOf,
	FAIL_SECONDS,
} from './queue-health.mjs';
import { describeReadFailure, READ_ATTEMPTS } from './read-retry-policy.mjs';
import { isRateLimitFailure } from './gh-reserve.mjs';
// The BUILT copy: the backstop's backlog threshold must be THIS gate's fail
// floor, so the line that pages and the line that promotes hokon never drift.
import { BACKLOG_QUEUE_SECONDS } from '../../dist/runners/backstop.js';

test('the backstop promotes hokon on a backlog at the SAME floor this gate pages at', () => {
	assert.equal(
		BACKLOG_QUEUE_SECONDS,
		FAIL_SECONDS,
		'2026-10-21: the gate that declares the fleet "not serving work" and the gate that ' +
			'brings hokon in regardless of load read one number. Change both or neither.'
	);
});

const NOW = Date.parse('2026-09-02T12:00:00Z');
const STUCK_MS = 3_600_000;
/** A run queued `sec` seconds ago. */
const run = (repo, sec) => ({ repo, createdAt: new Date(NOW - sec * 1000).toISOString() });
const sum = (runs) => summariseQueue(runs, { stuckMs: STUCK_MS, nowMs: NOW });

test('an empty queue is a PASS, not a missing answer', () => {
	const s = sum([]);
	assert.deepEqual([s.queued, s.p50, s.p95, s.oldest], [0, 0, 0, 0]);
	assert.deepEqual(queueFindings(s, []), []);
});

test('THE OUTAGE: thirteen jobs at 11-19 minutes fails', () => {
	// 2026-09-01, reproduced. Every other gate was green through this: the sweep
	// passed, the census read claws_online=4, and label-floor reported clean
	// because the change had moved hadoku-builder into ephemeralOnly.
	const runs = Array.from({ length: 13 }, (_, i) => run(`WolffM/repo-${i}`, 660 + i * 40));
	const s = sum(runs);
	assert.equal(s.queued, 13);
	assert.ok(s.p95 > FAIL_SECONDS, `p95 ${s.p95}s must exceed the ${FAIL_SECONDS}s floor`);
	assert.match(queueFindings(s, [])[0], /not serving work/);
});

test('a legitimate JIT serve does NOT fail', () => {
	// MIN_QUEUED_MS 90s + a 60s fast-loop tick + a ~9s mint is the worst honest case.
	// A gate that reddens on this would fire on every healthy ephemeral node.
	const s = sum([run('WolffM/a', 160), run('WolffM/b', 120), run('WolffM/c', 95)]);
	assert.deepEqual(queueFindings(s, []), []);
});

test('STUCK runs are separated, not counted — or the gate is red forever', () => {
	// Two runs on this fleet have been queued since 2026-08-18. Folding them into
	// the percentile pins this permanently red, and a gate that is always red is
	// one nobody reads.
	const s = sum([
		run('WolffM/zombie', 370 * 3600),
		run('WolffM/zombie2', 339 * 3600),
		run('WolffM/live', 30),
	]);
	assert.equal(s.stuck.length, 2);
	assert.equal(s.queued, 1, 'only the live run counts toward the queue');
	assert.equal(s.p95, 30);
	assert.deepEqual(queueFindings(s, []), [], 'zombies alone must not fail the fleet');
});

test('one slow job does not condemn a moving fleet', () => {
	// p95 is the fleet's answer. A single outlier with everything else moving is
	// a placement problem for ONE job, not the fleet failing to serve work.
	const runs = [
		run('WolffM/slow', 900),
		...Array.from({ length: 30 }, (_, i) => run(`WolffM/r${i}`, 20)),
	];
	const s = sum(runs);
	assert.equal(s.oldest, 900, 'the outlier is still visible');
	assert.deepEqual(queueFindings(s, []), []);
});

test('but a fleet where MOST work is slow does fail', () => {
	const runs = Array.from({ length: 20 }, (_, i) => run(`WolffM/r${i}`, 400 + i));
	assert.ok(queueFindings(sum(runs), []).length === 1);
});

test('an unreadable repo is a FINDING, never an omission', () => {
	// A token that expired mid-sweep must not render as "nothing is queued".
	const s = sum([]);
	const f = queueFindings(s, ['WolffM/a', 'WolffM/b']);
	assert.equal(f.length, 1);
	assert.match(f[0], /could not read the queue for 2 repo/);
});

test('unreadable repos fail even when the queue that WAS read looks perfect', () => {
	const s = sum([run('WolffM/fine', 5)]);
	assert.equal(queueFindings(s, ['WolffM/blind']).length, 1);
});

/**
 * THE INVERSION. Excluding stuck runs from the p95 is right — two runs queued
 * since 2026-08-17/19 would pin this gate red forever — but it made the gate
 * PASS harder the worse the outage got. Measured 2026-09-07: the fleet served
 * nothing from 01:56 to 04:08, sixteen runs stacked up, and the gate reported
 * `ok: true, queued: 0` for the back half of it.
 */
const HOUR = 3600;
const at = (nowMs, ageSec) => new Date(nowMs - ageSec * 1000).toISOString();

test('an outage that outlasts the stuck ceiling still FAILS', () => {
	const now = Date.parse('2026-09-07T04:00:00Z');
	// Exactly the 04:00 shape: everything queued ~2h ago, nothing inside the
	// percentile, so p95 is 0 and the old rule reported a healthy fleet.
	const runs = ['a', 'b', 'c', 'd'].map((r) => ({
		repo: `WolffM/${r}`,
		createdAt: at(now, 2 * HOUR),
	}));
	const q = summariseQueue(runs, { stuckMs: HOUR * 1000, nowMs: now });
	assert.equal(q.p95, 0, 'the percentile really is empty — that was never the bug');
	assert.equal(q.stuck.length, 4, 'and `stuck` is unchanged for mgmt-api');

	const findings = queueFindings(q, [], FAIL_SECONDS);
	assert.ok(findings.length > 0, 'a fleet serving nothing for two hours must not read green');
	assert.match(findings.join(' '), /casualties|stopped serving/);
});

test('the two permanent zombies do NOT fail the gate', () => {
	// The whole reason the exclusion exists. A deleted branch and a label nothing
	// carries, ~20 days queued and uncancellable — folding them back in would pin
	// the gate red forever and undo the fix by overcorrecting.
	const now = Date.parse('2026-09-07T04:00:00Z');
	const runs = [
		{ repo: 'WolffM/hadoku-tenhands', createdAt: at(now, 20 * 24 * HOUR) },
		{ repo: 'WolffM/hadoku_site', createdAt: at(now, 19 * 24 * HOUR) },
	];
	const q = summariseQueue(runs, { stuckMs: HOUR * 1000, nowMs: now });
	assert.equal(q.zombie.length, 2);
	assert.equal(q.stranded.length, 0);
	assert.deepEqual(queueFindings(q, [], FAIL_SECONDS), [], 'zombies are reported, not failed');
});

test('zombies and fresh casualties in the same queue: the casualties still fail', () => {
	// The real 04:00 state — the mix is the normal case during an outage, and a
	// rule that only worked on a clean queue would never have fired.
	const now = Date.parse('2026-09-07T04:00:00Z');
	const q = summariseQueue(
		[
			{ repo: 'WolffM/hadoku-tenhands', createdAt: at(now, 20 * 24 * HOUR) },
			{ repo: 'WolffM/hadoku-scraper', createdAt: at(now, 90 * 60) },
		],
		{ stuckMs: HOUR * 1000, nowMs: now }
	);
	assert.equal(q.zombie.length, 1);
	assert.equal(q.stranded.length, 1);
	const findings = queueFindings(q, [], FAIL_SECONDS);
	assert.equal(findings.length, 1);
	assert.match(findings[0], /hadoku-scraper/);
	assert.doesNotMatch(findings[0], /tenhands/, 'the zombie is not named as a casualty');
});

test('a run created during the sweep never produces a negative age', () => {
	// The 2026-09-07 defect. `now` was stamped before a serial sweep of 27 repos,
	// so a run created while it was in flight read as negative — and a negative
	// sorts to the front of the percentile array and drags p50 DOWN, reporting
	// the queue healthier than it is.
	const NOW = 1_787_797_008_000;
	const q = summariseQueue(
		[
			{ repo: 'a', createdAt: new Date(NOW + 9_000).toISOString() },
			{ repo: 'b', createdAt: new Date(NOW - 15_000).toISOString() },
		],
		{ stuckMs: 3_600_000, nowMs: NOW }
	);
	assert.ok(
		q.waiting.every((w) => w.ageSec >= 0),
		'no queue age may be negative'
	);
	assert.ok(q.p50 >= 0, `p50 must not go negative, got ${q.p50}`);
	assert.equal(q.oldest, 15, 'the real oldest is unaffected by the clamp');
	assert.deepEqual(q.skewed, [], 'nine seconds is a slow sweep, not a broken clock');
});

test('a run MINUTES ahead of the clock is a finding, not a silent clamp', () => {
	// Clamping is right for a stale read and wrong for real skew: if this box and
	// GitHub disagree by minutes then every age here is understated by that much,
	// which hides a queue rather than showing one.
	const NOW = 1_787_797_008_000;
	const q = summariseQueue([{ repo: 'a', createdAt: new Date(NOW + 600_000).toISOString() }], {
		stuckMs: 3_600_000,
		nowMs: NOW,
	});
	assert.equal(q.skewed.length, 1);
	assert.equal(q.skewed[0].aheadSec, 600);
	const findings = queueFindings(q, []);
	assert.ok(
		findings.some((f) => /ahead of this box's clock/.test(f)),
		`skew must surface as a finding, got ${JSON.stringify(findings)}`
	);
});

/**
 * THE RETRY AND THE REASON.
 *
 * Measured 2026-09-07: five `could not read` findings against ~3,900 calls
 * (0.13%), a different repo each time, every one recovering untouched on the
 * next 10-minute run. All five repos answered in ~0.45s against a 20s timeout,
 * none archived or renamed; 216 hand-run calls produced zero failures and 80
 * latency probes gave p50 0.344s / max 0.430s. A coin-flip, paging @here.
 *
 * And the old `catch { return null }` meant a finding could name the repo and
 * nothing else, so none of those five was diagnosable after the fact.
 */

test('a transient failure is retried and the read succeeds', () => {
	let calls = 0;
	const readOnce = () => {
		calls++;
		if (calls === 1) throw Object.assign(new Error('boom'), { status: 1, stderr: 'blip' });
		return ['2026-09-07T04:00:00Z'];
	};
	let slept = 0;
	const r = readQueuedWithRetry('WolffM/x', readOnce, { sleep: () => slept++ });
	assert.equal(r.ok, true, 'one blip must not fail the gate');
	assert.deepEqual(r.created, ['2026-09-07T04:00:00Z']);
	assert.equal(calls, 2);
	assert.equal(slept, 1, 'it waits before retrying — an instant retry hits the same blip');
});

test('a repo that fails EVERY attempt is still unreadable — the rule is not softened', () => {
	// The negative half. Retrying must not become tolerating: "I could not look"
	// still has to fail, or this trades a noisy gate for a blind one.
	const readOnce = () => {
		throw Object.assign(new Error('nope'), { status: 4, stderr: 'gh: Not Found' });
	};
	const r = readQueuedWithRetry('WolffM/gone', readOnce, { sleep: () => {} });
	assert.equal(r.ok, false);
	assert.match(r.reason, /Not Found/);
	assert.match(r.reason, /attempt 2\/2/, 'the reason says how hard we tried');
});

test('the reason distinguishes a timeout from an API error', () => {
	// A rate limit, a 20s timeout and a deleted repo are three different jobs for
	// whoever gets paged. Collapsing them to "could not read" is what made the
	// five real findings undiagnosable.
	const timedOut = describeReadFailure({ killed: true, signal: 'SIGTERM' }, 20_000);
	assert.match(timedOut, /timed out after 20s/);
	assert.doesNotMatch(timedOut, /exit/);

	const rateLimited = describeReadFailure(
		{ status: 1, stderr: 'gh: API rate limit exceeded for user ID 8714327.' },
		20_000
	);
	assert.match(rateLimited, /rate limit exceeded/);
	assert.match(rateLimited, /exit 1/);
});

test('the finding NAMES the reason, not just the repo', () => {
	const findings = queueFindings({ p95: 0 }, [{ repo: 'WolffM/x', reason: 'exit 1: rate limit' }]);
	assert.equal(findings.length, 1);
	assert.match(findings[0], /WolffM\/x/);
	assert.match(findings[0], /rate limit/, 'the repo alone is not actionable');
});

test('a bare repo name still renders — callers holding only names keep working', () => {
	const findings = queueFindings({ p95: 0 }, ['WolffM/x']);
	assert.equal(findings.length, 1);
	assert.match(findings[0], /WolffM\/x/);
});

// A run GitHub never expanded into jobs is not fleet work (2026-10-07): a
// scheduled hadoku_site run sat queued with zero jobs, refused cancel and
// force-cancel, and paged @here as "the fleet is not serving work" at 905 s.
test('a queued run with zero jobs is unscheduled, not fleet queue age', () => {
	const now = Date.parse('2026-10-07T17:10:00Z');
	const q = summariseQueue(
		[{ repo: 'WolffM/hadoku_site', createdAt: '2026-10-07T16:55:00Z', jobless: true }],
		{ stuckMs: 60 * 60 * 1000, nowMs: now }
	);
	assert.equal(q.queued, 0);
	assert.equal(q.p95, 0);
	assert.deepEqual(q.unscheduled, [{ repo: 'WolffM/hadoku_site', ageSec: 900 }]);
	assert.deepEqual(queueFindings(q), []);
});

test('a run whose jobs could not be read still counts as fleet work', () => {
	const now = Date.parse('2026-10-07T17:10:00Z');
	const q = summariseQueue(
		[{ repo: 'WolffM/hadoku_site', createdAt: '2026-10-07T16:55:00Z', jobless: undefined }],
		{ stuckMs: 60 * 60 * 1000, nowMs: now }
	);
	assert.equal(q.queued, 1);
	assert.equal(q.unscheduled.length, 0);
	assert.equal(queueFindings(q).length, 1);
});

// --- saturation: every runner that could take it is busy -------------------

const JDK = ['self-hosted', 'hadoku-builder', 'jdk21'];
const busy = (labels = JDK) => ({ status: 'online', busy: true, labels });
const idle = (labels = JDK) => ({ status: 'online', busy: false, labels });

test('isSaturated: every matching runner busy is saturation (2026-10-08: three jdk21 claws all running Forge)', () => {
	assert.equal(
		isSaturated(
			[{ labels: JDK }],
			[busy(), busy(), busy(), idle(['self-hosted', 'hadoku-builder'])]
		),
		true
	);
});

test('isSaturated: an IDLE matching runner is not saturation — that is the black hole, a stall', () => {
	assert.equal(isSaturated([{ labels: JDK }], [busy(), idle()]), false);
});

test('isSaturated: NO matching runner online is not saturation — nothing minted, or all offline', () => {
	assert.equal(isSaturated([{ labels: JDK }], [busy(['self-hosted', 'hadoku-builder'])]), false);
	assert.equal(
		isSaturated([{ labels: JDK }], [{ status: 'offline', busy: true, labels: JDK }]),
		false
	);
});

test('isSaturated: every queued job must be saturated, and an unread or empty input never is', () => {
	assert.equal(isSaturated([{ labels: JDK }, { labels: ['self-hosted', 'gpu'] }], [busy()]), false);
	assert.equal(isSaturated([], [busy()]), false, 'a run held by needs: has no queued job');
	assert.equal(isSaturated(undefined, [busy()]), false);
	assert.equal(isSaturated([{ labels: JDK }], undefined), false);
});

/**
 * #115. The 2026-10-15 22:40Z page, as GitHub listed cardtable's runners: the
 * three jdk21 claws busy on Forge, hokon promoted at 22:36:01 and idle with
 * every label, the job not offered to it until 22:48:42.
 */
const hokon = (b = false) => ({ name: 'hokon', status: 'online', busy: b, labels: JDK });
const claw = (n, b = true, labels = JDK) => ({
	name: `warm-claw-${n}-hadoku-cardtable`,
	status: 'online',
	busy: b,
	labels,
});
const BACKSTOP = { isBackstop: (name) => name === 'hokon' };

test('isSaturated: an idle BACKSTOP beside busy claws is a promotion in flight, not a stall (#115)', () => {
	const runners = [
		claw(4),
		claw(8),
		claw(9),
		claw(1, false, ['self-hosted', 'hadoku-builder']),
		hokon(),
	];
	assert.equal(isSaturated([{ labels: JDK }], runners, BACKSTOP), true);
	// MUTATION: without the predicate, hokon reads as the black hole it is not.
	assert.equal(isSaturated([{ labels: JDK }], runners), false);
});

test('isSaturated: an idle CLAW beside the backstop is still the black hole', () => {
	assert.equal(isSaturated([{ labels: JDK }], [claw(4), claw(8, false), hokon()], BACKSTOP), false);
});

test('isSaturated: the backstop alone is never saturation — no claw matching is an outage', () => {
	assert.equal(isSaturated([{ labels: JDK }], [hokon(false)], BACKSTOP), false);
	assert.equal(isSaturated([{ labels: JDK }], [hokon(true)], BACKSTOP), false);
	assert.equal(
		isSaturated([{ labels: JDK }], [claw(4, true, ['self-hosted']), hokon()], BACKSTOP),
		false,
		'busy claws that cannot run the job do not count'
	);
});

test('isSaturated: labels match case-insensitively, as GitHub does', () => {
	assert.equal(isSaturated([{ labels: ['Self-Hosted', 'JDK21'] }], [busy()]), true);
});

test('a saturated run leaves the p95 — the 21:10Z page (1609 s) does not fire', () => {
	const s = sum([
		{ ...run('WolffM/hadoku-cardtable', 1609), saturated: true },
		run('WolffM/hadoku-cardtable', 78),
	]);
	assert.deepEqual(queueFindings(s, []), []);
	assert.equal(s.saturated.length, 1);
	assert.equal(s.queued, 1);
});

test('a saturated run past the stuck ceiling with its pool UNCHECKED is STRANDED and fails — the strict direction', () => {
	const s = sum([{ ...run('WolffM/hadoku-cardtable', STUCK_MS / 1000 + 60), saturated: true }]);
	assert.equal(s.saturated.length, 0);
	assert.equal(s.stranded.length, 1);
	assert.match(queueFindings(s, []).join(' '), /stopped serving/);
});

test('an unsaturated old run still fails exactly as before', () => {
	const s = sum([run('WolffM/hadoku-cardtable', 497)]);
	assert.match(queueFindings(s, [])[0], /not serving work/);
});

// ── what the run's jobs say over what the run listing says (2026-10-11) ──────

test('a run listed queued whose jobs have all started is not waiting — the 13:00:17Z page (1392 s)', () => {
	const now = Date.parse('2026-10-11T13:00:17Z');
	const q = summariseQueue(
		[{ repo: 'WolffM/hadoku-cardtable', createdAt: '2026-10-11T12:37:05Z', started: true }],
		{ stuckMs: 60 * 60 * 1000, nowMs: now }
	);
	assert.equal(q.queued, 0);
	assert.deepEqual(q.started, [{ repo: 'WolffM/hadoku-cardtable', ageSec: 1392 }]);
	assert.deepEqual(queueFindings(q), []);
});

test('age runs from the first QUEUED job, not run creation — run 38131197998 waited 40 min, not 66', () => {
	const now = Date.parse('2026-10-11T11:20:00Z');
	const q = summariseQueue(
		[
			{
				repo: 'WolffM/hadoku-cardtable',
				createdAt: '2026-10-11T10:13:48Z',
				queuedSince: '2026-10-11T10:40:32Z',
				saturated: true,
			},
		],
		{ stuckMs: 60 * 60 * 1000, nowMs: now }
	);
	assert.deepEqual(q.stranded, [], 'a job that did not exist yet could not have been placed');
	assert.deepEqual(q.saturated, [{ repo: 'WolffM/hadoku-cardtable', ageSec: 2368 }]);
});

test('an unread or unparseable queuedSince falls back to run creation — the strict direction', () => {
	const now = Date.parse('2026-10-11T11:20:00Z');
	for (const queuedSince of [undefined, 'not-a-date']) {
		const q = summariseQueue(
			[{ repo: 'WolffM/hadoku-cardtable', createdAt: '2026-10-11T10:13:48Z', queuedSince }],
			{ stuckMs: 60 * 60 * 1000, nowMs: now }
		);
		assert.deepEqual(q.stranded, [{ repo: 'WolffM/hadoku-cardtable', ageSec: 3972 }]);
	}
});

// --- pending runs: the listing the dispatcher never reads (fleet-manager#6) --

// Both shapes are the two runs measured on 2026-10-24.
const SWEEP = Date.parse('2026-10-24T19:17:30Z');

test('#6: a pending run with jobs queued for a runner is INVISIBLE, and a finding', () => {
	// hadoku-task 40123491036: created 19:02:49, jobs queued 19:02:50, never served.
	const p = summarisePending(
		[
			{
				repo: 'WolffM/hadoku-task',
				id: '40123491036',
				createdAt: '2026-10-24T19:02:49Z',
				jobless: false,
				started: false,
				queuedSince: '2026-10-24T19:02:50Z',
			},
		],
		{ nowMs: SWEEP }
	);
	assert.deepEqual(p.invisible, [{ repo: 'WolffM/hadoku-task', id: '40123491036', ageSec: 880 }]);
	assert.deepEqual(p.held, []);
	// The queue the dispatcher sees is EMPTY — exactly what the gate reported
	// that afternoon — and the finding still fires.
	const q = summariseQueue([], { stuckMs: 60 * 60 * 1000, nowMs: SWEEP });
	const findings = queueFindings({ ...q, invisible: p.invisible });
	assert.equal(findings.length, 1);
	assert.match(findings[0], /WolffM\/hadoku-task run 40123491036 880s/);
	assert.match(findings[0], /gh run rerun/);
});

test('#6: a pending run with NO jobs is held by its concurrency group, not a finding', () => {
	// hadoku_site 40122856716: five minutes pending behind its predecessor, zero jobs.
	const p = summarisePending(
		[
			{
				repo: 'WolffM/hadoku_site',
				id: '40122856716',
				createdAt: '2026-10-24T19:00:00Z',
				jobless: true,
			},
		],
		{ nowMs: SWEEP }
	);
	assert.deepEqual(p.invisible, []);
	assert.deepEqual(p.held, [{ repo: 'WolffM/hadoku_site', id: '40122856716', ageSec: 1050 }]);
	assert.deepEqual(
		queueFindings({ ...summariseQueue([], { stuckMs: 3600000, nowMs: SWEEP }), ...p }),
		[]
	);
});

test('#6: a pending run under the floor costs nothing and says nothing', () => {
	const p = summarisePending(
		[{ repo: 'WolffM/x', id: '1', createdAt: '2026-10-24T19:15:00Z', jobless: false }],
		{ nowMs: SWEEP }
	);
	assert.deepEqual(p, { held: [], invisible: [], saturated: [], drainHeld: [] });
});

test('#6: a pending run whose job has started is not waiting', () => {
	const p = summarisePending(
		[
			{
				repo: 'WolffM/x',
				id: '1',
				createdAt: '2026-10-24T19:00:00Z',
				jobless: false,
				started: true,
			},
		],
		{ nowMs: SWEEP }
	);
	assert.deepEqual(p, { held: [], invisible: [], saturated: [], drainHeld: [] });
});

test('#6: a pending run whose jobs could not be read is INVISIBLE — the strict direction', () => {
	// No other reader lists pending runs, so "could not look" here must not pass.
	const p = summarisePending([{ repo: 'WolffM/x', id: '1', createdAt: '2026-10-24T19:00:00Z' }], {
		nowMs: SWEEP,
	});
	assert.equal(p.invisible.length, 1);
	assert.equal(p.held.length, 0);
});

test("#214: a pending run with jobs waiting for a runner gets the queued run's exemptions, under the ceiling", () => {
	const base = {
		repo: 'WolffM/x',
		createdAt: '2026-10-24T19:00:00Z',
		jobless: false,
		started: false,
	};
	const full = { busyNodes: ['n'], refusals: 'n: at capacity: 2/2 in flight' };
	const runs = [
		{ ...base, id: '1', admissionFull: full },
		{ ...base, id: '2', saturated: true },
		{ ...base, id: '3', noneQueued: true },
		{ ...base, id: '4', notFullWhy: 'check (9): latest row `in-flight` at T' },
		{ ...base, id: '5', jobsUnread: 'timed out', notFullWhy: 'ignored' },
	];
	const p = summarisePending(runs, { nowMs: SWEEP, stuckMs: 3600 * 1000 });
	assert.deepEqual(
		p.saturated.map((s) => [s.id, s.via, s.listed]),
		[
			['1', 'dispatcher', 'pending'],
			['2', undefined, 'pending'],
		]
	);
	assert.deepEqual(p.held, [
		{ repo: 'WolffM/x', id: '3', ageSec: 1050, why: 'no job queued for a runner' },
	]);
	assert.deepEqual(
		p.invisible.map((s) => [s.id, s.why]),
		[
			['4', 'check (9): latest row `in-flight` at T'],
			['5', 'its jobs could not be read: timed out'],
		]
	);
	// The finding carries the reason, as the p95 finding does.
	const findings = queueFindings({ p95: 0, invisible: p.invisible });
	assert.match(findings[0], /WolffM\/x run 4 1050s \(check \(9\): latest row `in-flight` at T\)/);

	// A caller that states no ceiling exempts nothing, and past it nothing is exempt.
	assert.equal(summarisePending(runs, { nowMs: SWEEP }).saturated.length, 0);
	const past = summarisePending(runs, { nowMs: SWEEP, stuckMs: 1000 * 1000 });
	assert.equal(past.saturated.length, 0);
	assert.deepEqual(
		past.invisible.filter((s) => s.id === '1' || s.id === '2').map((s) => s.why),
		['capacity, but past the stuck ceiling', 'capacity, but past the stuck ceiling']
	);
	// `noneQueued` never outranks a job that started, and a jobless run is still plain `held`.
	const started = summarisePending([{ ...base, id: '6', noneQueued: true, started: true }], {
		nowMs: SWEEP,
	});
	assert.deepEqual(started.held, []);
});

// Wave gates1 (2026-11-08), item 2. The PRIMARY run/pending listing path
// (`readRuns`/`runsIn`) was already reporting a spent budget correctly:
// all 11 real `gh: API rate limit exceeded` failures in
// `~/.pm2/logs/mgmt-api-error__2026-11-0*.log` read "could not read the queue
// for 33 repo(s): ... exit 1: gh: API rate limit exceeded ... (attempt 2/2)"
// — could-not-look, with the reason, exactly as intended. `isRateLimitFailure`
// (and the sweep-wide guard in `queue-read-guard.mjs` it feeds in
// check-queue-health.mjs) fixes two different things instead: (a) stops the
// REST of that sweep's repos from retrying 2x each into a budget already
// known spent, and (b) closes a LATENT gap in `readJobs`/`repoRunners` (the
// secondary, per-run/per-repo reads), which caught a failure but logged only
// `err.message.split('\n')[0]` — for `execFileSync` literally
// `"Command failed: gh api ..."` — discarding the real reason
// (`err.stderr`, the NEXT line of `message`) before anything could classify
// it. Nothing in the logs shows (b) was ever actually hit; it is closed
// before the day it is. This fixture exercises the classifier and the fixed
// path end to end through `readQueuedWithRetry` and `queueFindings`, with no
// GitHub token or fleet.

test("isRateLimitFailure recognises gh's own PRIMARY wording, and nothing else", () => {
	assert.equal(
		isRateLimitFailure('exit 1: gh: API rate limit exceeded for user ID 8714327. (attempt 2/2)'),
		true
	);
	assert.equal(isRateLimitFailure('exit 1: gh: Not Found (HTTP 404) (attempt 2/2)'), false);
	assert.equal(isRateLimitFailure('timed out after 20s (SIGTERM) (attempt 2/2)'), false);
	assert.equal(isRateLimitFailure(undefined), false, 'must not throw on a missing reason');
	assert.equal(isRateLimitFailure(''), false);
});

test('isRateLimitFailure does NOT classify a SECONDARY (burst) limit as the primary one', () => {
	// GitHub's secondary limiter uses different wording and clears in seconds —
	// narrower concurrency fixes it, not a sweep-wide stop. Classifying it as
	// primary would suppress every other read for the rest of the sweep over a
	// burst that had already passed (see isRateLimitFailure's doc).
	assert.equal(
		isRateLimitFailure(
			'exit 1: gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403) (attempt 2/2)'
		),
		false
	);
});

test('a rate-limited read becomes could-not-look, carrying the reason, after READ_ATTEMPTS', () => {
	// The exact shape `execFileSync` throws for a spent budget — see the real
	// stderr quoted in github-client-blackout.ts and reproduced in
	// 'the reason distinguishes a timeout from an API error' above.
	let calls = 0;
	const readOnce = () => {
		calls++;
		throw Object.assign(new Error('Command failed: gh api ...'), {
			status: 1,
			stderr: 'gh: API rate limit exceeded for user ID 8714327. (HTTP 403)',
		});
	};
	const read = readQueuedWithRetry('WolffM/x', readOnce, { sleep: () => {} });

	assert.equal(calls, READ_ATTEMPTS, 'a spent budget still gets looked at twice, not tolerated');
	assert.equal(read.ok, false);
	assert.ok(
		isRateLimitFailure(read.reason),
		`the reason must be classifiable as a rate limit, got: ${read.reason}`
	);

	// Wired exactly as check-queue-health.mjs's readJobs/repoRunners now do:
	// a rate-limited secondary read goes to `unreadable`, not a silent default.
	const findings = queueFindings(summariseQueue([], { stuckMs: 3_600_000, nowMs: SWEEP }), [
		{ repo: 'WolffM/x', reason: `jobs for run 123: ${read.reason}` },
	]);
	assert.equal(findings.length, 1);
	assert.match(findings[0], /could not read the queue/);
	assert.match(
		findings[0],
		/rate limit/i,
		'the operator-facing finding must carry WHY, not just that a repo failed'
	);
});

// Wave gates1, item 1: 16 "N run(s) created ahead of this box's clock by up
// to ~3,400-3,567s" fired 2026-11-01 08:10Z..10:10Z — the US DST fallback
// (2am PDT -> 1am PST, the 08:00-10:00Z window) — and never recurred
// (2026-11-02..11-08: zero). Investigated and NOT fixed here — the cause is
// not a local-time parse and not in this file:
//
//   - This box's own clock was independently correct throughout the window:
//     mgmt-api's own `[gh-budget]` log line (its ISO timestamp, from
//     `Date.now()`) landed within a second of GitHub's OWN
//     `x-ratelimit-reset` epoch at 07:10Z, 08:10Z, 09:10Z (straddling the
//     09:00Z fallback instant) and 10:10Z — i.e. this box agreed with
//     GitHub's rate-limit clock on both sides of the fold.
//   - `gh api` returns standard RFC3339 "Z" timestamps (confirmed live), and
//     both this file and check-queue-health.mjs only ever call `Date.parse`
//     on such strings, or `Date.now()` — both epoch-based and immune to a
//     local TZ fold; confirmed directly: `TZ=America/Los_Angeles node -e
//     'Date.parse("2026-11-01T08:50:46Z")'` and the 09:10:46Z/09:45:00Z
//     neighbours straddling the fold all come back correct and monotonic.
//   - The incident's own shape rules out a steadily-drifting clock too: the
//     COUNT of skewed runs climbed 1->20 while the MAX "ahead" amount held
//     near 3,300-3,570s (not shrinking) through the 08:10-09:10Z half, then
//     the count fell while the max shrank 2,500->1,265s through 09:10-10:10Z
//     — new GitHub-reported runs kept appearing roughly "an hour ahead"
//     during the repeated local hour, then stopped, and the existing ones
//     aged out as real time caught up to their stated `created_at`.
//   - GitHub's API still serves the bad data today, so this is not a
//     transient read either: hadoku_site run 41291060343 carries
//     created_at 2026-11-01T09:58:28Z and updated_at 09:00:45Z — UPDATED
//     before CREATED, which a correctly-stamped run cannot do. Run ids
//     around 41290xxx (created BEFORE the fold) carry created_at 09:44-09:58Z,
//     while the HIGHER ids around 41294xxx (created shortly after) carry the
//     LOWER created_at 09:41-09:54Z — ids and timestamps run in opposite
//     order across the fold. GitHub stamped created_at +1h on runs created in
//     the hour before the 09:00Z PDT->PST fold, and the stored records still
//     carry it. The gate's finding was a true observation of GitHub's own
//     (bad) data, not this box's clock or this file's arithmetic.
//
// This fixture pins the already-correct behaviour (a real skew, however it
// arose, must still fail the gate — AGENTS.md's rule, and "do not widen the
// tolerance to hide it") using the REAL incident's own numbers, so a future
// change that quietly widens CLOCK_SKEW_TOLERANCE_SEC or clamps skew away
// reddens this test. It does not flip red-to-green on its own: nothing in
// this file caused the incident, so nothing here was changed to fix it.
test('DST 2026-11-01: a run genuinely ahead by ~1h still fails, and age is never negative', () => {
	const now = Date.parse('2026-11-01T08:10:08Z');
	const runs = [
		// The real numbers from that morning's findings (cron-worker-error log).
		{ repo: 'WolffM/hadoku-cardtable', createdAt: new Date(now + 3567_000).toISOString() },
		{ repo: 'WolffM/hadoku-tenhands', createdAt: new Date(now + 3408_000).toISOString() },
	];
	const q = summariseQueue(runs, { stuckMs: 3_600_000, nowMs: now });

	assert.equal(q.skewed.length, 2);
	assert.ok(
		q.skewed.some((s) => s.aheadSec === 3567),
		'the real ~59m-ahead figure must survive unchanged, not be clamped'
	);
	assert.ok(
		q.waiting.every((w) => w.ageSec >= 0),
		'a run genuinely ahead of now must never report a negative age'
	);

	const findings = queueFindings(q, []);
	assert.ok(
		findings.some((f) => /ahead of this box's clock/.test(f) && /3567s/.test(f)),
		`a ~1h skew must still fail the gate with the real figure, got: ${JSON.stringify(findings)}`
	);
});

test('summariseUnlisted: the 2026-11-11 tenhands run — queued unfiltered, absent from both filters', () => {
	const nowMs = Date.parse('2026-11-11T17:31:00Z');
	const unfiltered = [
		// The incident: queued 11h, never in ?status=queued or ?status=pending.
		{
			repo: 'WolffM/hadoku-tenhands',
			id: '42971351168',
			status: 'queued',
			createdAt: '2026-11-11T06:17:07Z',
		},
		// Listed by a filter: already counted by the main sweep, not unlisted.
		{ repo: 'WolffM/hadoku-task', id: '1', status: 'queued', createdAt: '2026-11-11T17:00:00Z' },
		// Changed status between the two reads: seconds old, under the floor.
		{ repo: 'WolffM/hadoku-task', id: '2', status: 'pending', createdAt: '2026-11-11T17:30:30Z' },
		// Not waiting at all.
		{ repo: 'WolffM/hadoku-task', id: '3', status: 'completed', createdAt: '2026-11-11T06:00:00Z' },
		{
			repo: 'WolffM/hadoku-rally',
			id: '4',
			status: 'in_progress',
			createdAt: '2026-11-11T06:00:00Z',
		},
		// A pending run the filters missed counts the same way.
		{ repo: 'WolffM/hadoku-rally', id: '5', status: 'pending', createdAt: '2026-11-11T17:00:00Z' },
	];
	const unlisted = summariseUnlisted(unfiltered, ['1'], { nowMs });
	assert.deepEqual(
		unlisted.map((u) => [u.repo, u.id, u.status]),
		[
			['WolffM/hadoku-tenhands', '42971351168', 'queued'],
			['WolffM/hadoku-rally', '5', 'pending'],
		]
	);
	assert.equal(unlisted[0].ageSec, 40433);
});

test('summariseUnlisted: ids compare as strings, whichever side parsed them as numbers', () => {
	const nowMs = Date.parse('2026-11-11T12:00:00Z');
	const unfiltered = [{ repo: 'r', id: 42, status: 'queued', createdAt: '2026-11-11T11:00:00Z' }];
	assert.deepEqual(summariseUnlisted(unfiltered, ['42'], { nowMs }), []);
});

test('unlisted runs are ADVISORY: they never become a finding while the signal is quiet', () => {
	const unlisted = [{ repo: 'r', id: '1', status: 'queued', ageSec: 40000 }];
	const findings = queueFindings(
		{ p95: 0, stranded: [], invisible: [], skewed: [], unlisted },
		[],
		FAIL_SECONDS
	);
	assert.deepEqual(findings, []);
});

// tsunami-surfer run 45030742428, 2026-11-22: three browser parts created
// 14:15:35, held by their job-level concurrency group, then queued (by the
// webhook) 14:33:25, 14:39:43 and 14:43:28. At 14:40:52 the gate read the run
// as 1,517 s old, against ~70 s since GitHub queued the oldest part still waiting.
test('queuedSinceOf: a job a concurrency group held is aged from its queued delivery', () => {
	const created = '2026-11-22T14:15:35Z';
	const queuedAt = new Map([
		[137236919776, Date.parse('2026-11-22T14:39:43Z')],
		[137236919967, Date.parse('2026-11-22T14:43:28Z')],
	]);
	const r = queuedSinceOf(
		[
			{ id: 137236919776, created_at: created },
			{ id: 137236919967, created_at: created },
		],
		queuedAt
	);
	assert.equal(r.since, '2026-11-22T14:39:43.000Z');
	assert.deepEqual(r.held, [
		{ id: 137236919776, heldSec: 1448 },
		{ id: 137236919967, heldSec: 1673 },
	]);
	// The same jobs read through summarisePending: invisible before, not after.
	const at = Date.parse('2026-11-22T14:40:52Z');
	const base = {
		repo: 'WolffM/tsunami-surfer',
		id: '45030742428',
		createdAt: '2026-11-22T14:03:39Z',
		jobless: false,
		started: false,
	};
	assert.equal(
		summarisePending([{ ...base, queuedSince: created }], { nowMs: at }).invisible.length,
		1
	);
	assert.equal(
		summarisePending([{ ...base, queuedSince: r.since }], { nowMs: at }).invisible.length,
		0
	);
});

test('queuedSinceOf: no delivery recorded, or one before creation, credits nothing', () => {
	const created = '2026-11-22T10:00:00Z';
	const none = queuedSinceOf([{ id: 1, created_at: created }], new Map());
	assert.equal(none.since, '2026-11-22T10:00:00.000Z');
	assert.deepEqual(none.held, []);
	const early = queuedSinceOf(
		[{ id: 1, created_at: created }],
		new Map([[1, Date.parse('2026-11-22T09:59:58Z')]])
	);
	assert.equal(early.since, '2026-11-22T10:00:00.000Z');
	assert.deepEqual(early.held, []);
	// No map at all (the record could not be read) is the same strict answer.
	assert.equal(queuedSinceOf([{ id: 1, created_at: created }], undefined).since, none.since);
});

test('queuedSinceOf: the run waits from its EARLIEST queued job, held or not', () => {
	const r = queuedSinceOf(
		[
			{ id: 1, created_at: '2026-11-22T10:00:00Z' },
			{ id: 2, created_at: '2026-11-22T10:05:00Z' },
			{ id: 3, created_at: 'not a date' },
		],
		new Map([[1, Date.parse('2026-11-22T10:20:00Z')]])
	);
	assert.equal(r.since, '2026-11-22T10:05:00.000Z');
	assert.equal(queuedSinceOf([], new Map()).since, undefined);
});

// --- fleet-manager#133: a job a JOB-level concurrency group holds ---------
//
// tsunami-surfer 2026-11-23. Run 45226287468's browser parts were created
// 17:39:41 while run 45223198488's same parts held check-browser-N-<ref>.

const T = (iso) => Date.parse(iso);
const part = (id, n) => ({ id, name: `browser (${n}/6)`, created_at: '2026-11-23T17:39:41Z' });

test('#133: held with nothing delivered, while the twin runs, is group-held', () => {
	const queued = [part(1, 1), part(3, 3), part(4, 4)];
	const live = new Set(['browser (1/6)', 'browser (3/6)', 'browser (4/6)']);
	const held = groupHeldJobs(queued, {
		present: true,
		queuedAt: new Map(),
		holderOf: (name) => live.has(name),
	});
	assert.deepEqual([...held].sort(), [1, 3, 4]);
	const p = summarisePending(
		[
			{
				repo: 'WolffM/tsunami-surfer',
				id: 45226287468,
				createdAt: '2026-11-23T17:39:41Z',
				groupHeld: true,
			},
		],
		{ nowMs: T('2026-11-23T18:13:00Z') }
	);
	assert.equal(p.invisible.length, 0, 'not a finding');
	assert.equal(p.held.length, 1);
	assert.equal(p.held[0].why, 'job concurrency group');
	// REVERTED (no groupHeld branch): invisible=1 at 2,000 s, the page.
});

test('#133: released then queued (a delivery) is aged from the delivery, never group-held', () => {
	// 45233684227's 4/6: delivered 18:51:48, a minute after its holder ended.
	const held = groupHeldJobs([part(4, 4)], {
		present: true,
		queuedAt: new Map([[4, T('2026-11-23T18:51:48Z')]]),
		holderOf: () => true,
	});
	assert.equal(held.size, 0);
});

test('#133: delivered at once (nothing ahead) is not group-held', () => {
	// 45223198488: all six delivered within 1 s of creation.
	const held = groupHeldJobs([part(1, 1)], {
		present: true,
		queuedAt: new Map([[1, T('2026-11-23T17:18:38Z')]]),
		holderOf: () => true,
	});
	assert.equal(held.size, 0);
});

test('#133: a lost webhook with no live holder stays strict', () => {
	// No delivery and nothing of that name running elsewhere: a stuck job.
	for (const holder of [false, undefined]) {
		const held = groupHeldJobs([part(1, 1)], {
			present: true,
			queuedAt: new Map(),
			holderOf: () => holder,
		});
		assert.equal(held.size, 0, `holder ${holder}`);
	}
});

test('#133: with no delivery record at all, nothing is group-held', () => {
	const held = groupHeldJobs([part(1, 1)], {
		present: false,
		queuedAt: new Map(),
		holderOf: () => true,
	});
	assert.equal(held.size, 0);
});
