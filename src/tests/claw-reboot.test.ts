/**
 * What the controller's reboot cycle logs and pages.
 *
 * The cycle's safety properties are pinned in scripts/lib/reboot-cycle.test.mjs.
 * This pins the policy around it: a clean reboot is a NOTE, never a page; a
 * held node pages once per REPAGE_MS and recovers when it comes back; a
 * deferral or an unreadable node is logged only; a cycle that produces no
 * report pages after FAIL_PAGE_MS; and all of it survives a restart because
 * the state is on disk.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { __setHostForTesting } from '../host.js';
import { testHost, testStateDir } from './install-test-host.js';
import {
	clawRebootTick,
	rebootScriptPath,
	runRebootScript,
	FAIL_PAGE_MS,
	type RebootDoc,
	type RebootRunner,
} from '../claw-reboot.js';
import { DAY_MS as REPAGE_MS } from '../lib/job-runner.js';

let posts: string[] = [];
/** What went to the quiet ledger: verified maintenance and recoveries (#61). */
let quiet: string[] = [];
let infos: string[] = [];
let warns: string[] = [];
const STATE = join(testStateDir, 'claw-reboot-controller.json');

beforeEach(() => {
	posts = [];
	quiet = [];
	infos = [];
	warns = [];
	rmSync(STATE, { force: true });
	__setHostForTesting({
		...testHost,
		logger: { info: (m) => infos.push(m), warn: (m) => warns.push(m), error() {} },
		alerts: {
			post: async (content: string) => {
				posts.push(content);
				return { posted: true, sinkRecorded: true };
			},
			recordQuietly(content: string) {
				quiet.push(content);
			},
		},
		// Every tick now reports to the job sink (job-runner.ts's `finishTick`,
		// ported in with the rest of the runner). Stubbed for the same reason
		// scheduled-converger.test.ts stubs it: the real `recordJobResult`
		// fetches a live URL, and this suite must stay hermetic.
		jobs: { recordJobResult: async () => {} },
	});
});
afterEach(() => __setHostForTesting(testHost));

const T0 = 1_792_900_000_000;
const HOUR = 3_600_000;
const doc = (over: Partial<RebootDoc> = {}): RebootDoc => ({
	ok: true,
	nodes: [],
	findings: [],
	rebooted: [],
	...over,
});
const runner =
	(d: RebootDoc | null, why = ''): RebootRunner =>
	() =>
		Promise.resolve({ doc: d, why });

void test('a clean reboot is booked once, quietly, naming the kernels — never posted (#61)', async () => {
	const s = await clawRebootTick(
		runner(
			doc({
				nodes: [
					{
						node: 'claw-3',
						status: 'rebooted',
						reason: 'running 6.12.94+deb13-amd64, newest installed 6.12.113+deb13-amd64',
						kernel: { from: '6.12.94+deb13-amd64', to: '6.12.113+deb13-amd64' },
					},
				],
				rebooted: ['claw-3'],
			})
		),
		T0
	);
	assert.deepEqual(s, { ran: true, rebooted: 1, pages: 0, recoveries: 0 });
	assert.deepEqual(posts, [], 'maintenance that verified itself needs nobody');
	assert.equal(quiet.length, 1);
	assert.match(quiet[0], /^🔄 claw-3 rebooted .*6\.12\.94\+deb13-amd64 → 6\.12\.113\+deb13-amd64/);
});

void test('a held node pages once, again only after REPAGE_MS, and recovers when it is back', async () => {
	const held = doc({
		ok: false,
		nodes: [{ node: 'claw-5', status: 'held', why: 'booted 6.12.94, expected 6.12.113' }],
		findings: [
			{
				node: 'claw-5',
				kind: 'verify-failed',
				reason: 'booted 6.12.94, expected 6.12.113. The node STAYS DRAINED — a human puts it back.',
			},
		],
	});
	await clawRebootTick(runner(held), T0);
	await clawRebootTick(runner(held), T0 + HOUR);
	assert.equal(posts.length, 1);
	assert.match(posts[0], /^🔴 claw-5: .*verify-failed.*fleet drain claw-5 --undo/);
	assert.ok(
		warns.some(
			(l) => l === '[reboot] claw-5 HELD after its reboot: booted 6.12.94, expected 6.12.113'
		)
	);
	await clawRebootTick(runner(held), T0 + REPAGE_MS + 1);
	assert.equal(posts.length, 2);
	await clawRebootTick(
		runner(doc({ nodes: [{ node: 'claw-5', status: 'current' }] })),
		T0 + REPAGE_MS + 2 * HOUR
	);
	assert.equal(posts.length, 2, 'the recovery is not posted (#61)');
	assert.equal(quiet.length, 1);
	assert.match(quiet[0], /^✅ claw-5: back in service/);
});

void test('deferrals, an idle wait that timed out and an unreadable claw are logged, never paged', async () => {
	await clawRebootTick(
		runner(
			doc({
				ok: false,
				nodes: [
					{ node: 'claw-8', status: 'deferred', why: 'held by someone else: drained (lease)' },
					{ node: 'claw-1', status: 'unreadable', reason: 'ssh timed out' },
				],
				findings: [{ node: 'claw-1', kind: 'unreadable', reason: 'ssh timed out' }],
			})
		),
		T0
	);
	assert.deepEqual(posts, []);
	assert.ok(infos.some((l) => l.includes('claw-8 deferred')));
	assert.ok(warns.some((l) => l.includes('claw-1 unreadable')));
	assert.ok(infos.includes('[reboot] pass: claw-8=deferred claw-1=unreadable'), infos.join('\n'));
});

void test('a cycle with no report pages only after FAIL_PAGE_MS, then recovers', async () => {
	await clawRebootTick(runner(null, 'exit 1, no report'), T0);
	await clawRebootTick(runner(null, 'exit 1, no report'), T0 + FAIL_PAGE_MS - 1);
	assert.deepEqual(posts, []);
	await clawRebootTick(runner(null, 'exit 1, no report'), T0 + FAIL_PAGE_MS);
	assert.equal(posts.length, 1);
	assert.match(posts[0], /has not produced a report for 6h/);
	assert.ok(existsSync(STATE));
	await clawRebootTick(runner(doc()), T0 + FAIL_PAGE_MS + HOUR);
	assert.equal(posts.length, 1, 'the recovery is not posted (#61)');
	assert.match(quiet[0], /reporting again/);
});

void test('the real runner refuses under node --test, and points at the packaged script', async () => {
	assert.match(rebootScriptPath(), /scripts[/\\]reboot-claws\.mjs$/);
	const r = await runRebootScript();
	assert.equal(r.doc, null);
	assert.match(r.why, /refused under node --test/);
});

void test('job-runner.ts classify: ok/findings report succeeded, a first unavailable is held as skipped, broke reports failed', async () => {
	const sink: { jobName: string; jobState: string; verdict: unknown }[] = [];
	__setHostForTesting({
		...testHost,
		logger: { info() {}, warn() {}, error() {} },
		alerts: { post: async () => ({ posted: true, sinkRecorded: true }), recordQuietly() {} },
		jobs: {
			async recordJobResult(jobName, jobState, _durationMs, opts) {
				sink.push({
					jobName,
					jobState,
					verdict: (opts?.data as Record<string, unknown> | undefined)?.verdict,
				});
			},
		},
	});

	await clawRebootTick(runner(doc({ nodes: [{ node: 'claw-3', status: 'current' }] })), T0); // nothing wrong
	await clawRebootTick(
		runner(
			doc({
				ok: false,
				nodes: [{ node: 'claw-5', status: 'held' }],
				findings: [{ node: 'claw-5', kind: 'verify-failed', reason: 'bad kernel' }],
			})
		),
		T0
	);
	await clawRebootTick(
		runner(
			doc({
				ok: false,
				nodes: [{ node: 'claw-1', status: 'unreadable' }],
				findings: [{ node: 'claw-1', kind: 'unreadable', reason: 'ssh timed out' }],
			})
		),
		T0
	);
	await clawRebootTick(runner(null, 'exit 1, no report'), T0);

	assert.deepEqual(sink, [
		{ jobName: 'fleet:reboot-claws', jobState: 'succeeded', verdict: 'ok' },
		{ jobName: 'fleet:reboot-claws', jobState: 'succeeded', verdict: 'findings' },
		{ jobName: 'fleet:reboot-claws', jobState: 'skipped', verdict: 'unavailable' },
		{ jobName: 'fleet:reboot-claws', jobState: 'failed', verdict: 'broke' },
	]);
});

// fleet-manager#256: the reboot cycle paged `@here` at 01:41Z on 2026-12-09
// for claw-3, dark since 00:35Z, an hour before runner-health's own page. A
// claw runner-health already has is no longer this job's could-not-look.
void test('an unreadable claw runner-health already pages is not a could-not-look', async () => {
	const sink: string[] = [];
	const infos: string[] = [];
	__setHostForTesting({
		...testHost,
		logger: { info: (m) => infos.push(m), warn() {}, error() {} },
		alerts: { post: async () => ({ posted: true, sinkRecorded: true }), recordQuietly() {} },
		jobs: {
			async recordJobResult(_jobName, jobState) {
				sink.push(jobState);
			},
		},
	});
	const downPage = join(testStateDir, 'runner-down-page.json');
	const now = Date.now();
	writeFileSync(
		downPage,
		JSON.stringify({
			'claw-3': {
				since: new Date(now - 3 * HOUR).toISOString(),
				lastPage: new Date(now - HOUR).toISOString(),
			},
		})
	);
	const dark = doc({
		ok: false,
		nodes: [
			{ node: 'claw-3', status: 'unreadable' },
			{ node: 'claw-1', status: 'current' },
		],
		findings: [{ node: 'claw-3', kind: 'unreadable', reason: 'No route to host' }],
	});
	try {
		await clawRebootTick(runner(dark), now);
		await clawRebootTick(runner(dark), now + 1);
		assert.deepEqual(sink, ['succeeded', 'succeeded']);
		assert.ok(
			infos.some((l) =>
				/^\[reboot\] claw-3 unreadable: skipped claw-3: down since .* paged by runner-health/.test(
					l
				)
			),
			infos.join('\n')
		);
	} finally {
		rmSync(downPage, { force: true });
	}
});

// fleet-manager#185 and #257. 2026-12-09: every could-not-look row of this job
// read `could not look` and nothing else, while mgmt-api's log named claw-3
// each pass. And a node held elsewhere outranked the dark one, reporting
// `succeeded` for a pass that could not read claw-3.
void test('a dark claw is named in the sink row, and a held node elsewhere does not hide it', async () => {
	const sink: { jobState: string; error?: string }[] = [];
	__setHostForTesting({
		...testHost,
		logger: { info() {}, warn() {}, error() {} },
		alerts: { post: async () => ({ posted: true, sinkRecorded: true }), recordQuietly() {} },
		jobs: {
			async recordJobResult(_jobName, jobState, _durationMs, opts) {
				sink.push({ jobState, error: opts?.error });
			},
		},
	});
	const dark = (extra: Partial<RebootDoc> = {}): RebootDoc =>
		doc({
			ok: false,
			nodes: [{ node: 'claw-3', status: 'unreadable' }, ...(extra.nodes ?? [])],
			findings: [
				{ node: 'claw-3', kind: 'unreadable', reason: 'No route to host' },
				...(extra.findings ?? []),
			],
		});
	const now = Date.now();
	await clawRebootTick(runner(doc({ nodes: [{ node: 'claw-1', status: 'current' }] })), now - 2);
	sink.length = 0;
	await clawRebootTick(runner(dark()), now - 1);
	await clawRebootTick(
		runner(
			dark({
				nodes: [{ node: 'claw-5', status: 'held' }],
				findings: [{ node: 'claw-5', kind: 'verify-failed', reason: 'bad kernel' }],
			})
		),
		now
	);
	assert.deepEqual(
		sink.map((s) => s.jobState),
		['skipped', 'failed']
	);
	for (const s of sink) assert.match(s.error ?? '', /could not read claw-3: No route to host/);
	assert.match(sink[1].error ?? '', /claw-5 verify-failed: bad kernel/);
});
