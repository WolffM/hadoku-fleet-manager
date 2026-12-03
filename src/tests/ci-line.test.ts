/**
 * fleet-manager#191: a hosting node's CI line (runners.slice memory.high)
 * holds heavy pairing to what it can carry. The numbers are claw-8's, measured
 * 2026-12-02: line 8,235 MB (13,867 MB slice less cardtable 4,096 and
 * watchparty 1,536), node reserve 4,096 MB, three slots, so the pairing rule
 * alone would take a second Forge job with no hold. That pair is what froze
 * every job on the node for 20-51 min.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	ciLineMb,
	ciLineProbe,
	heavyFitOnLine,
	jobsFitOnLine,
	takeCiLine,
} from '../runners/ci-line.js';
import { choosePlacement } from '../runners/placement.js';
import { HEAVY_PAIR_MIN_SLOTS } from '../runners/placement-slow.js';
import { probeNodeMemory } from '../runners/ephemeral-tick-probe.js';
import type { EphemeralTickInput } from '../runners/ephemeral-shared.js';
import type { SharedHosting } from '../runners/hosting-record.js';
import type { HeavyModel } from '../runners/heavy-model.js';
import { m, installPlacementRig } from './helpers/placement-rig.js';

installPlacementRig();

const MIB = 1048576;
const CARDTABLE = 'WolffM/hadoku-cardtable';
const FORGE: HeavyModel = {
	isHeavy: (repo, job) => repo === CARDTABLE && (job ?? '').startsWith('forge-'),
	isHeavyRepo: (repo) => repo === CARDTABLE,
};
const CLAW8_LINE = 8235;

const place = (over: Parameters<typeof m>[1], jobName = 'forge-e2e') =>
	choosePlacement(['claw-8'], [m('claw-8', { heavyModel: FORGE, ...over })], [], CARDTABLE, {
		jobName,
		queuedSec: 0,
	});

test('the probe line rides the ssh and comes off it, in MiB, with "max" meaning no line', () => {
	assert.match(ciLineProbe(), /user@\$u\.service\/runners\.slice\/memory\.high/);
	const raw = `3000 15915\n4000 7800\n90000\nci-line ${8635023360}\nhosting-slice cardtable 1\n`;
	const { rest, line } = takeCiLine(raw);
	assert.deepEqual(line, { mb: CLAW8_LINE });
	assert.equal(rest, '3000 15915\n4000 7800\n90000\nhosting-slice cardtable 1\n');
	assert.equal(takeCiLine('ci-line max\n').line, 'none');
	assert.equal(takeCiLine('ci-line -\n').line, 'unread');
	// A reply without the line at all could not look: never "no line".
	assert.equal(takeCiLine('3000 15915\n').line, 'unread');
	assert.equal(takeCiLine(null).line, 'unread');
});

test('an unread line is the one CI_HEADROOM writes: the ceiling less every declared slice', () => {
	const heldSlices = [{ memoryMb: 4096 }, { memoryMb: 1536 }];
	assert.equal(ciLineMb({ read: { mb: 9000 }, sliceCeilingMb: 13867, heldSlices }), 9000);
	assert.equal(ciLineMb({ read: 'unread', sliceCeilingMb: 13867, heldSlices }), CLAW8_LINE);
	assert.equal(ciLineMb({ read: 'none', sliceCeilingMb: 13867, heldSlices }), undefined);
	assert.equal(ciLineMb({ read: 'unread', sliceCeilingMb: undefined, heldSlices }), undefined);
	assert.equal(
		ciLineMb({ read: 'unread', sliceCeilingMb: 4000, heldSlices }),
		undefined,
		'a line at or under zero is a manifest error, not a ceiling of zero'
	);
});

test('the fleet as measured on 12-02: only claw-8 stops pairing at a 4096 MB reserve', () => {
	// Every hosting claw's live line, read the day this shipped.
	assert.equal(heavyFitOnLine(CLAW8_LINE, 4096), 1);
	assert.equal(heavyFitOnLine(10245, 4096), 2, 'claw-10');
	assert.equal(heavyFitOnLine(12915, 4096), 2, 'claw-6');
	assert.equal(heavyFitOnLine(12953, 4096), 2, 'claw-4');
	assert.equal(heavyFitOnLine(23893, 4096), 5, 'claw-9');
	assert.equal(heavyFitOnLine(3000, 4096), 1, 'never refuses a lone heavy job');
});

test('claw-8: a second heavy job is refused on the line, though the pairing rule would take it', () => {
	const over = { maxConcurrent: HEAVY_PAIR_MIN_SLOTS, requiredMb: 4096, freeMb: 11000 };
	// REVERTED (no line): the pairing rule places it with no hold at all.
	assert.equal(place({ ...over, heavyJobs: 1 }).node, 'claw-8');
	const p = place({ ...over, heavyJobs: 1, ciLineMb: CLAW8_LINE });
	assert.equal(p.node, undefined);
	assert.deepEqual(p.passed, [
		{
			node: 'claw-8',
			reason:
				"memory: CI line: claw-8's CI slice throttles at 8235MB (memory.high), which holds " +
				'1 heavy job(s) at 4506MB each (4096MB + 10%), and 1 run here',
		},
	]);
	assert.equal(p.passed[0].holdSec, undefined, 'no clock lifts it');
	// However long it waited: the freezes came from jobs past every hold.
	const waited = choosePlacement(
		['claw-8'],
		[m('claw-8', { heavyModel: FORGE, ...over, heavyJobs: 1, ciLineMb: CLAW8_LINE })],
		[],
		CARDTABLE,
		{ jobName: 'forge-e2e', queuedSec: 86_400 }
	);
	assert.equal(waited.node, undefined);
});

test('claw-8: the line never refuses a lone heavy job, nor a light job beside one', () => {
	const over = { maxConcurrent: HEAVY_PAIR_MIN_SLOTS, requiredMb: 4096, freeMb: 11000 };
	assert.equal(place({ ...over, heavyJobs: 0, ciLineMb: CLAW8_LINE }).node, 'claw-8');
	assert.equal(
		place({ ...over, heavyJobs: 1, ciLineMb: CLAW8_LINE }, 'static').node,
		'claw-8',
		'a light job is not a heavy reserve'
	);
});

// fleet-manager#191 reopened: claw-8's line after Garage's guarantee came off
// it (5bee404), 7,024,410,624 bytes read live on 2026-12-03.
const CLAW8_LINE_GARAGE = 6699;

test('the fleet as read on 12-03: every job counts against the line, and only claw-8 loses a slot', () => {
	assert.equal(jobsFitOnLine(CLAW8_LINE_GARAGE, 4096), 1, 'claw-8');
	assert.equal(jobsFitOnLine(8235, 4096), 2, 'claw-10, which ran pairs at 0.4% PSI full');
	assert.equal(jobsFitOnLine(12353, 4096), 3, 'claw-4 (2 slots)');
	assert.equal(jobsFitOnLine(12317, 4096), 3, 'claw-6 (2 slots)');
	assert.equal(jobsFitOnLine(21251, 4096), 5, 'claw-9 (4 slots)');
	assert.equal(jobsFitOnLine(3000, 4096), 1, 'never refuses a first job');
	assert.equal(
		jobsFitOnLine(3000, 0),
		1,
		'a reserve that is not a number refuses nothing by itself'
	);
});

test('claw-8 12-03: a light job beside a running job is refused on the line, however long it waited', () => {
	const site = (over: Parameters<typeof m>[1], queuedSec = 0) =>
		choosePlacement(
			['claw-8'],
			[m('claw-8', { heavyModel: FORGE, ...over })],
			[],
			'WolffM/hadoku_site',
			{
				jobName: 'mgmt-api-tests',
				queuedSec,
			}
		);
	// The decision that minted it at 17:49:39Z: one unit (a cardtable unit shard) running.
	const at = {
		maxConcurrent: 3,
		requiredMb: 4096,
		freeMb: 11272,
		minFreeMb: 4009,
		liveUnits: 1,
		heavyJobs: 1,
	};
	// REVERTED (no line): admitted, which is what hung both jobs for two hours.
	assert.equal(site(at).node, 'claw-8');
	const p = site({ ...at, ciLineMb: CLAW8_LINE_GARAGE });
	assert.equal(p.node, undefined);
	assert.deepEqual(p.passed, [
		{
			node: 'claw-8',
			reason:
				"memory: CI line: claw-8's CI slice throttles at 6699MB (memory.high), which holds " +
				'1 job(s) at 4096MB each, and 1 run here',
		},
	]);
	assert.equal(
		site({ ...at, ciLineMb: CLAW8_LINE_GARAGE }, 86_400).node,
		undefined,
		'no clock lifts it'
	);
	// Alone on the node it is never refused.
	assert.equal(
		site({ ...at, liveUnits: 0, heavyJobs: 0, ciLineMb: CLAW8_LINE_GARAGE }).node,
		'claw-8'
	);
});

test('the line counts a busy warm listener and a listed heavy job the probe has not seen yet', () => {
	const over = { maxConcurrent: 3, requiredMb: 4096, freeMb: 11000, ciLineMb: CLAW8_LINE_GARAGE };
	assert.match(
		place({ ...over, warmBusy: 1 }, 'static').passed[0]?.reason ?? '',
		/^memory: CI line/
	);
	assert.match(
		place({ ...over, heavyJobs: 1 }, 'static').passed[0]?.reason ?? '',
		/^memory: CI line/
	);
	assert.equal(place({ ...over }, 'static').node, 'claw-8');
});

test('claw-10: a line that holds two reserves takes a second job, light or heavy, and no third', () => {
	const over = { maxConcurrent: 3, requiredMb: 4096, freeMb: 11000, ciLineMb: 8235 };
	assert.equal(place({ ...over, liveUnits: 1 }, 'static').node, 'claw-8');
	assert.match(
		place({ ...over, liveUnits: 2 }, 'static').passed[0]?.reason ?? '',
		/^memory: CI line/
	);
});

test("a line that holds two heavy reserves pairs exactly as before (claw-9's line)", () => {
	const over = { maxConcurrent: 4, requiredMb: 4096, freeMb: 20000, ciLineMb: 23893 };
	assert.equal(place({ ...over, heavyJobs: 1 }).node, 'claw-8');
	// Its fifth would be refused on the line; the third is the hold's business.
	assert.match(place({ ...over, heavyJobs: 5 }).passed[0].reason, /^memory: CI line/);
	assert.match(place({ ...over, heavyJobs: 2 }).passed[0].reason, /^heavy hold:/);
});

test('the tick probe reads the line on a hosting node only, and falls back when it is unread', async () => {
	const hosting = (tenant: string, memoryMb: number) =>
		({
			tenant,
			memoryMb,
			cores: 1,
			since: '2026-11-01T00:00:00Z',
			by: 't',
			reason: 't',
		}) as SharedHosting;
	const input = {
		nodes: {
			'claw-8': { minFreeMb: 2048 },
			'claw-9': { minFreeMb: 2048 },
			'claw-3': { minFreeMb: 2048 },
		},
	} as unknown as EphemeralTickInput;
	const asked: Record<string, string> = {};
	const replies: Record<string, string> = {
		'claw-8': `3000 15915\n4000 7800\n90000\nhosting-slice cardtable ${3850 * MIB}\nhosting-slice watchparty ${347 * MIB}\nci-line ${8635023360}\n`,
		'claw-9': `20000 32003\n4000 7800\n90000\nhosting-slice archivebot ${400 * MIB}\nci-line -\n`,
		'claw-3': '14000 15918\n4000 7800\n90000\n',
	};
	const sh = (node: string, cmd: string) => {
		asked[node] = cmd;
		return Promise.resolve(replies[node] ?? null);
	};
	const probe = await probeNodeMemory(['claw-8', 'claw-9', 'claw-3'], input, sh, {
		'claw-8': [hosting('cardtable', 4096), hosting('watchparty', 1536)],
		'claw-9': [hosting('archivebot', 1024)],
	});
	assert.equal(probe.ciLineMbByNode.get('claw-8'), CLAW8_LINE);
	// claw-9's read failed: the line CI_HEADROOM writes, 32003 - 2048 - 1024.
	assert.equal(probe.ciLineMbByNode.get('claw-9'), 28931);
	assert.equal(probe.ciLineMbByNode.has('claw-3'), false, 'no tenant, no line');
	assert.doesNotMatch(asked['claw-3'], /ci-line/, 'a node with no tenant is not asked');
	// The line comes off before the other parsers read the output.
	assert.equal(probe.freeMbByNode.get('claw-8'), 3000);
	assert.equal(probe.tmpFreeMbByNode.get('claw-8'), 4000);
});

void test("the tick probe holds a Garage zone's guarantee, read from the node, whole", async () => {
	const input = {
		nodes: { 'claw-10': { minFreeMb: 2048 }, 'claw-3': { minFreeMb: 2048 } },
	} as unknown as EphemeralTickInput;
	const asked: Record<string, string> = {};
	const replies: Record<string, string> = {
		// garage.slice guarantees 1536 MiB; no tenant asked about here.
		'claw-10': `9000 15915\n4000 7800\n90000\ntier1-min garage ${1536 * MIB}\n`,
		// Not a zone: the slice is absent, the probe reads 0.
		'claw-3': '14000 15918\n4000 7800\n90000\ntier1-min garage 0\n',
	};
	const sh = (node: string, cmd: string) => {
		asked[node] = cmd;
		return Promise.resolve(replies[node] ?? null);
	};
	const probe = await probeNodeMemory(['claw-10', 'claw-3'], input, sh, {});
	assert.match(asked['claw-3'], /garage\.slice\/memory\.min/, 'every node is asked');
	assert.deepEqual(probe.heldBackByNode.get('claw-10'), [{ tenant: 'garage', mb: 1536 }]);
	assert.equal(probe.heldBackByNode.has('claw-3'), false, 'nothing guaranteed, nothing held');
	// The tier-1 line comes off before the free/df parse reads the output.
	assert.equal(probe.freeMbByNode.get('claw-10'), 9000);
	assert.equal(probe.workFreeMbByNode.get('claw-10'), 90000);
});
