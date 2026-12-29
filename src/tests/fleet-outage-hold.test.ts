/**
 * fleet-manager#327: the fleet-outage verdict as a state record, the hold rule
 * built on it, and the per-node could-not-look alerters that read it.
 *
 * The replay is 2026-12-22 02:55Z. hokon booted at 02:55Z and its fast loop
 * started at 02:55:26Z; every claw stayed off until 03:07Z. Before the first
 * pass, runner-health posted 13 queued runs and 8 "disk could not be read"
 * lines, and once the fleet was judged dark the hosting converger and the
 * 2-hour offline page posted per node too. With the verdict exported, that
 * boot posts exactly one thing: fleet-outage's raise. Everything else goes
 * to the ledger, and a condition that outlives the outage pages after it.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
	BOOT_HOLD_MS,
	OUTAGE_STALE_MS,
	fleetOutageHold,
	getFleetOutage,
	noteFastLoopStarted,
	setFleetOutage,
	__resetFleetOutageStoreForTesting,
} from '../fleet-outage-store.js';
import {
	observeFleetOutage,
	__resetFleetOutageForTesting,
	type OutageProbe,
} from '../fleet-outage.js';
import { createPager } from '../lib/job-runner.js';
import { createConverger } from '../scheduled-converger.js';
import { tick } from '../runner-health.js';
import {
	runOfflineNodeAlerts,
	__reloadDownPageForTesting,
} from '../runner-health-label-floor-nodes.js';
import { __setDiskReadingsForTesting } from '../runners/disk-watch.js';
import { __setFleetProbeForTesting } from '../fleet-probe-store.js';
import { OFFLINE_PAGE_MS } from '../lib/known-down.js';
import { flushWrites } from '../lib/atomic-json.js';
import { __setHostForTesting, stateDir } from '../host.js';
import { testHost } from './install-test-host.js';
import {
	installRunnerHealthRig,
	installFetch,
	discordPosts,
	quietRecords,
} from './helpers/runner-health-rig.js';
import { hokonLabels, minutesAgo } from './helpers/runner-health-fixtures.js';

installRunnerHealthRig();

/** What went to the host's quiet ledger (the alert-ledger and converger holds write there). */
let ledger: string[] = [];

beforeEach(() => {
	__resetFleetOutageForTesting();
	ledger = [];
	__setHostForTesting({
		...testHost,
		alerts: {
			post: testHost.alerts.post,
			recordQuietly: (content: string) => {
				ledger.push(content);
			},
		},
	});
});

const T0 = Date.parse('2026-12-22T02:55:26Z');
const verdict = (over: Partial<Parameters<typeof setFleetOutage>[0] & object> = {}) => ({
	at: new Date(T0).toISOString(),
	since: new Date(T0).toISOString(),
	dark: ['claw-1', 'claw-2', 'claw-4'],
	total: 3,
	outage: true,
	raised: false,
	...over,
});

// ── the hold rule ────────────────────────────────────────────────────────────

// hadoku_site#965, the 2026-12-26 episode as mgmt-api logged it: raised 11:40:52Z,
// over 11:43:49.254Z; the lease follower's pass sshed during the outage and
// posted 174 ms after the over.
const RAISED = Date.parse('2026-12-26T11:40:52Z');
const OVER = Date.parse('2026-12-26T11:43:49.254Z');
const darkThenClear = (raised: boolean) => {
	setFleetOutage(verdict({ at: new Date(RAISED).toISOString(), raised, dark: ['a', 'b', 'c'] }));
	setFleetOutage(
		verdict({ at: new Date(OVER).toISOString(), since: null, dark: [], outage: false })
	);
};

void test('fleetOutageHold: a pass that began while the fleet was dark is held after the over', () => {
	darkThenClear(true);
	const judged = OVER + 174;
	assert.match(
		fleetOutageHold(judged, { since: OVER - 15_000 }) ?? '',
		/this pass began while the fleet was dark \(3 of 3 in-service claws; outage over at 2026-12-26T11:43:49.254Z\)/
	);
	assert.equal(fleetOutageHold(judged), null, 'no since: the caller asked only about now');
	assert.equal(
		fleetOutageHold(OVER + 30_000, { since: OVER + 1 }),
		null,
		'a pass that began after the over is judged on its own'
	);
	assert.equal(
		fleetOutageHold(OVER + OUTAGE_STALE_MS + 1, { since: OVER - 1 }),
		null,
		'bounded: a pass that ran on long after the over is not held'
	);
});

void test('fleetOutageHold: a straddled pass is not held for an episode nobody saw raised', () => {
	darkThenClear(false);
	assert.equal(fleetOutageHold(OVER + 174, { since: OVER - 15_000 }), null);
});

void test('fleetOutageHold: nothing held in a process whose fast loop never started', () => {
	assert.equal(getFleetOutage(), null);
	assert.equal(fleetOutageHold(T0), null);
});

void test('fleetOutageHold: a started fast loop holds until its first pass, and not past BOOT_HOLD_MS', () => {
	noteFastLoopStarted(T0);
	assert.match(
		fleetOutageHold(T0 + 1_000) ?? '',
		/has not probed the fleet since this process started/
	);
	assert.equal(
		fleetOutageHold(T0 + BOOT_HOLD_MS),
		null,
		'a fast loop that never finishes a pass must not mute the alerters'
	);
});

void test('fleetOutageHold: a dark pass holds, a light one does not, a stale one does not', () => {
	noteFastLoopStarted(T0);
	setFleetOutage(verdict());
	assert.match(
		fleetOutageHold(T0 + 1_000) ?? '',
		/fleet outage, 3 of 3 in-service claws unreachable in the same pass \(not yet raised\)/
	);
	setFleetOutage(verdict({ raised: true }));
	assert.doesNotMatch(fleetOutageHold(T0 + 1_000) ?? '', /not yet raised/);
	assert.equal(
		fleetOutageHold(T0 + OUTAGE_STALE_MS + 1),
		null,
		'a stopped fast loop must not hold forever: no gate gets easier the worse the failure'
	);
	setFleetOutage(verdict({ outage: false, since: null, dark: ['claw-1'] }));
	assert.equal(fleetOutageHold(T0 + 1_000), null);
	__resetFleetOutageStoreForTesting();
});

// ── the pager's hold ─────────────────────────────────────────────────────────

void test('createPager hold: recorded once per window, never marked paged, pages once the hold lifts', async () => {
	const paged: Record<string, string> = {};
	const seen: Record<string, string> = {};
	const posts: string[] = [];
	const records: string[] = [];
	let reason: string | null = 'held: fleet outage';
	const pager = (now: number) =>
		createPager({
			paged,
			now,
			repageMs: 3_600_000,
			post: async (c) => posts.push(c),
			source: 'test',
			persist: () => undefined,
			hold: { reason: () => reason, record: (c) => records.push(c), seen },
		});
	await pager(T0).page('k', 'claw-1 did not answer');
	await pager(T0 + 60_000).page('k', 'claw-1 did not answer');
	assert.deepEqual(posts, []);
	assert.deepEqual(records, ['claw-1 did not answer\n(held: fleet outage)'], 'once per window');
	assert.deepEqual(paged, {}, 'a held page is not a page');

	reason = null;
	await pager(T0 + 120_000).page('k', 'claw-1 did not answer');
	assert.deepEqual(posts, ['claw-1 did not answer'], 'the condition outlived the outage');
	assert.ok(paged.k);
	assert.deepEqual(seen, {});
});

// ── the 12-22 02:55Z boot, replayed ──────────────────────────────────────────

const CLAWS = ['claw-1', 'claw-2', 'claw-4', 'claw-5', 'claw-6', 'claw-8', 'claw-9', 'claw-10'];
const NO_ROUTE =
	'did not answer (the node did not finish answering; ssh: connect to host port 22: No route to host)';
const darkProbe = (): Map<string, OutageProbe> =>
	new Map(CLAWS.map((n) => [n, { reachable: false, unreachableWhy: NO_ROUTE }]));
const litProbe = (): Map<string, OutageProbe> =>
	new Map(CLAWS.map((n) => [n, { reachable: true }]));

/** A queued run waiting on a label no online runner carries: the loud queued case. */
const queuedFetch = () =>
	installFetch({
		runners: {
			runners: [{ id: 1, name: 'hokon', status: 'online', busy: false, labels: hokonLabels() }],
		},
		runs: {
			workflow_runs: [
				{
					id: 4242,
					display_title: 'Forge',
					created_at: minutesAgo(1012),
					status: 'queued',
					html_url: 'https://gh/run/4242',
				},
			],
		},
		jobs: {
			jobs: [
				{
					id: 9,
					status: 'queued',
					started_at: null,
					labels: ['self-hosted', 'label-nobody-has'],
				},
			],
		},
	});

/** Every replay claw's _work disk unreadable, and no probe yet: the first minute after boot. */
function bootDisks(): void {
	__setDiskReadingsForTesting(
		new Map(CLAWS.map((n) => [n, { tmpFreeMb: null, workFreeMb: null }]))
	);
}

const converger = () =>
	createConverger({
		name: 'hosting',
		job: 'fleet:hosting-converge',
		intervalMs: 5 * 60_000,
		stateFile: 'outage-hold-hosting.json',
		deferPageMs: 3_600_000,
		repageMs: 86_400_000,
		firstPassMinMs: 1_000,
		words: {
			silent: (h: string) => `hosting silent ${h}`,
			reporting: 'hosting reporting',
			deferred: (r: { node: string }) => `hosting deferred ${r.node}`,
			unconverged: (r: { node: string; why?: string }) =>
				`🔴 hosting:cardtable: claw-1: ${r.why ?? ''}`,
			recovered: (node: string) => `hosting ok ${node}`,
		},
	});
const stuckDoc = () => ({
	doc: {
		ok: false,
		planned: [],
		converged: [],
		changed: [],
		deferred: [],
		unconverged: [{ node: 'claw-1', facet: 'hosting:cardtable', why: NO_ROUTE }],
		unreadable: [],
	},
	why: '',
});

/** Two claws offline for 3 h, as the 12-21 03:57Z @here pages saw them. */
function seedDownPages(): void {
	const since = new Date(Date.now() - OFFLINE_PAGE_MS - 60 * 60_000).toISOString();
	writeFileSync(
		join(stateDir(), 'runner-down-page.json'),
		JSON.stringify({ 'claw-1': { since }, 'claw-4': { since } })
	);
	__reloadDownPageForTesting();
}
const offlineListing = [
	{ id: 1, name: 'claw-1', status: 'offline', busy: false },
	{ id: 2, name: 'claw-4', status: 'offline', busy: false },
] as const;
async function offlinePass(): Promise<void> {
	runOfflineNodeAlerts(offlineListing, ['claw-1', 'claw-4'], new Set(), {}, false, 'hokon');
	await new Promise<void>((r) => setImmediate(r));
	await flushWrites();
}

void test('12-22 02:55Z boot replayed: one fleet-outage post, zero per-node posts; what outlives it pages after', async () => {
	const conv = converger();
	seedDownPages();

	// 02:55:26Z: the fast loop starts. Before its first pass lands, runner-health
	// ticks with no probe: the 13 queued runs and 8 disk lines of 02:55:30-02:56:11Z.
	noteFastLoopStarted();
	__setFleetProbeForTesting(null);
	queuedFetch();
	bootDisks();
	await tick('tok');
	assert.equal(discordPosts.join('\n'), '', 'nothing posts before the fleet has been judged');
	assert.ok(
		ledger.some((l) => l.includes('QUEUED') && l.includes('has not probed the fleet')),
		'the queued run is in the ledger, with why it waited'
	);
	assert.ok(ledger.some((l) => l.startsWith('🥀 **disk**') && l.includes('`claw-9`')));

	// Two dark passes: 8 of 8 claws `No route to host`. The first already holds.
	const pass = (probe: Map<string, OutageProbe>) =>
		observeFleetOutage({
			manifest: {},
			inService: CLAWS,
			probe,
			diagnose: async () => 'could not read the gateway: timeout',
		});
	assert.equal(await pass(darkProbe()), null);
	assert.equal(getFleetOutage()?.outage, true, 'dark on the first pass, before RAISE_AFTER');
	assert.equal(getFleetOutage()?.raised, false);
	const raised = await pass(darkProbe());
	assert.match(raised ?? '', /^🌑 FLEET OUTAGE: 8 of 8 in-service claws unreachable/);
	assert.match(raised ?? '', /No route to host/);
	assert.equal(getFleetOutage()?.raised, true);

	// While dark: runner-health again, the converger, the 2-hour offline page.
	await tick('tok');
	await conv.tick(async () => stuckDoc());
	await offlinePass();
	const perNode = discordPosts.filter((p) => !p.includes('FLEET OUTAGE'));
	assert.equal(perNode.join('\n'), '', 'every per-node could-not-look is held');
	assert.equal(discordPosts.filter((p) => p.includes('FLEET OUTAGE')).length, 1);
	assert.ok(
		ledger.some((l) => l.startsWith('🔴 hosting:cardtable') && l.includes('held: fleet outage'))
	);
	// The offline page records through its own seam, which the rig captures.
	assert.ok(
		quietRecords.some((l) => l.includes('@here') && l.includes('`claw-1`') && l.includes('held:'))
	);

	// 03:08Z: the claws answer. One recovery; a condition that is still true
	// (the converger's row, the queued run) now pages, once.
	const over = await pass(litProbe());
	assert.match(over ?? '', /^✅ FLEET OUTAGE over: 8 of 8 claws reachable again/);
	await conv.tick(async () => stuckDoc());
	assert.ok(discordPosts.some((p) => p.startsWith('🔴 hosting:cardtable')));
	await tick('tok');
	assert.equal(discordPosts.filter((p) => p.includes('QUEUED')).length, 1);
	assert.equal(
		discordPosts.filter((p) => p.includes('FLEET OUTAGE')).length,
		2,
		'raised once, recovered once'
	);
});

void test('a restart inside the outage does not raise it again; the next process says the recovery', async () => {
	installFetch({});
	const pass = (probe: Map<string, OutageProbe>) =>
		observeFleetOutage({ manifest: {}, inService: CLAWS, probe, diagnose: async () => 'x' });
	await pass(darkProbe());
	assert.ok(await pass(darkProbe()));
	await flushWrites();

	// A fresh process (the other color, 12-21 04:55Z) reads the episode from disk.
	__resetFleetOutageForTesting({ keepEpisode: true });
	for (let i = 0; i < 5; i++) assert.equal(await pass(darkProbe()), null, 'not raised again');
	assert.equal(getFleetOutage()?.raised, true, 'the record says raised, from disk');
	assert.match((await pass(litProbe())) ?? '', /^✅ FLEET OUTAGE over/);
	assert.equal(discordPosts.filter((p) => p.includes('FLEET OUTAGE')).length, 2);
});
