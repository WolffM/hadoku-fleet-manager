/**
 * CI's memory ceiling, the room above a node's floor, the tenants' held
 * memory and the CI line each have ONE answer, in src/lib/node-resources.ts (the resource manager's first
 * piece, claw-resource-ranks-2026-12-02). Until then it was summed in eleven
 * files, with the default floor spelled 1536 in six and 1024 in two, and four
 * of them disagreed. The behaviour tests pin the rule and the divergences;
 * the last test fails any file under src/ or scripts/ that subtracts a
 * `minFreeMb` or defaults one itself. Comments are blanked first, so writing
 * ABOUT the sum is allowed.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

import { blankComments } from './blank-comments.mjs';
import { nodeFit } from './queue-drain-hold.mjs';
import { fitProblems } from './hosting.mjs';
import {
	aboveFloorMb,
	ciCeilingMb,
	ciLineMb,
	declaredCeilingMb,
	NODE_FLOOR_DEFAULT_MB,
	nodeFloorMb,
	takeTier1Min,
	tenantMemoryMb,
	tier1HeldMb,
	TIER1_MIN_PROBE,
} from '../../dist/lib/node-resources.js';
import { effectiveSlices, sharedMbOn, slicesHeld } from '../../dist/runners/hosting-record.js';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

/** hokon and claw-9 as the live manifest has them on 2026-12-02. */
const HOKON = { role: 'backstop', minFreeMb: 8192, slice: { maxMb: 16384 } };
const CLAW9 = { role: 'claw', minFreeMb: 4096, slice: { unitMaxMb: 4096 } };

test('a claw: measured MemTotal less its floor', () => {
	assert.equal(ciCeilingMb(CLAW9, 32003), 27907);
	assert.equal(aboveFloorMb(CLAW9, 32003), 27907);
});

test('a declared allowance caps CI, and caps nothing else', () => {
	assert.equal(ciCeilingMb(HOKON, 63402), 16384);
	assert.equal(aboveFloorMb(HOKON, 63402), 55210);
	assert.equal(declaredCeilingMb(HOKON), 16384);
	assert.equal(declaredCeilingMb(CLAW9), null);
	// An allowance above what the box has is not room the box has.
	assert.equal(ciCeilingMb({ minFreeMb: 2048, slice: { maxMb: 99999 } }, 15910), 13862);
});

test('no declared floor is the default floor, in every reader', () => {
	assert.equal(nodeFloorMb({}), NODE_FLOOR_DEFAULT_MB);
	assert.equal(nodeFloorMb(null), 1536);
	assert.equal(ciCeilingMb({}, 7872), 6336);
	// The hosting fit check defaulted to 1024: 7000 MiB fitted an 8 GB box
	// there and not where CI was sized.
	assert.equal(
		fitProblems({ memoryMb: 7000, cores: 1 }, { memTotalMb: 7872, nproc: 4 }, {}).length,
		1
	);
});

test('unmeasured is no ceiling, and a box under its floor is not quietly zero', () => {
	for (const t of [null, undefined, 0, -1, Number.NaN]) assert.equal(ciCeilingMb(CLAW9, t), null);
	assert.equal(ciCeilingMb(CLAW9, 3000), -1096);
});

test("the queue's drain hold judges hokon at its slice, as the dispatcher does", () => {
	// It used to read MemTotal − minFreeMb, ~47 GB on hokon, and so counted
	// hokon a carrier for jobs its 16 GiB slice cannot hold.
	assert.equal(nodeFit({ ...HOKON, $measured: { memTotalMb: 63402 } }).ceilingMb, 16384);
	assert.equal(nodeFit({ ...CLAW9, $measured: { memTotalMb: 32003 } }).ceilingMb, 27907);
	assert.equal(nodeFit({ ...CLAW9 }).ceilingMb, undefined, 'no total, no ceiling');
});

test("claw-8's CI line: its ceiling less cardtable's and watchparty's slices", () => {
	const ceiling = ciCeilingMb({ minFreeMb: 2048 }, 15910);
	const held = tenantMemoryMb([{ memoryMb: 4096 }, { memoryMb: 1536 }]);
	assert.equal(ciLineMb(ceiling, held), 8230);
	assert.equal(ciLineMb(ceiling, 0), ceiling, 'no tenant, the line is the ceiling');
});

test('a slice past its until still holds memory until --remove, for every reader', () => {
	// It keeps its units and its MemoryMin until the record goes. The parent's
	// protection and the CI line counted it; admission and the warm cache did
	// not, and would admit CI into memory the slice was still guaranteed.
	const now = Date.now();
	const rec = (tenant, memoryMb, until) => ({
		tenant,
		memoryMb,
		cores: 1,
		port: 1,
		since: new Date(now - 86_400_000).toISOString(),
		by: 't',
		reason: 't',
		...(until ? { until } : {}),
	});
	const doc = {
		nodes: {
			'claw-4': [
				rec('pygmalion', 512),
				rec('archivebot', 1024, new Date(now - 3_600_000).toISOString()),
			],
		},
	};
	assert.equal(sharedMbOn(doc, 'claw-4'), 1536);
	assert.equal(slicesHeld(doc)['claw-4'].length, 2);
	assert.equal(effectiveSlices(doc, now)['claw-4'].length, 1, 'placement still sees it ended');
});

test('the tier-1 probe runs in a real shell and reads an absent slice as nothing guaranteed', () => {
	// This box has no garage.slice: the read must say 0, never fail the probe.
	const r = spawnSync('bash', ['--noprofile', '--norc', '-c', TIER1_MIN_PROBE], {
		encoding: 'utf8',
	});
	assert.equal(r.status, 0);
	assert.match(r.stdout, /^tier1-min garage \d+$/m);
	const { rest, holds } = takeTier1Min(`9000 15915\ntier1-min garage ${1536 * 1048576}\n`);
	assert.deepEqual(holds, [{ tenant: 'garage', mb: 1536 }]);
	assert.equal(rest.trim(), '9000 15915');
	assert.deepEqual(takeTier1Min('tier1-min garage 0').holds, []);
	assert.equal(tier1HeldMb([{ tenant: 'garage', mb: 1536 }]), 1536);
});

function code(abs) {
	return blankComments(readFileSync(abs, 'utf8'));
}

function files(dir, out = []) {
	for (const entry of readdirSync(dir)) {
		if (entry === 'node_modules' || entry === 'dist' || entry === 'tests') continue;
		const p = join(dir, entry);
		if (statSync(p).isDirectory()) files(p, out);
		else if (/\.(ts|mjs|js)$/.test(entry) && !/\.test\.(ts|mjs)$/.test(entry)) out.push(p);
	}
	return out;
}

/**
 * A floor subtracted or defaulted, a node's jobs counted (`liveUnits` beside
 * `standingBusy`, or `warmBusy` added to a count), or a disk floor or fill line
 * defined, or an alert line on them, outside the one module that may.
 */
const SUM =
	/-\s*\(?\s*[\w.?]*\bminFreeMb\b|\bminFreeMb\s*\?\?\s*\d|\bminFreeMb\)?\s*\|\|\s*\d|\+\s*\w+\.memoryMb\s*,\s*0\)|\bliveUnits\s*\+\s*[\w.]*\bstandingBusy\b|\bstandingBusy\s*\+\s*[\w.]*\bliveUnits\b|\+\s*\(?[\w.]*\bwarmBusy\b|\bconst\s+\w*(?:FREE_FLOOR_MB|FILL_CEILING|POOL_FILL_\w*PCT|DISK_\w*FREE_PCT|CPU_OVERSUB_PCT|CPU_PRESSURE_LINE)\w*\s*=/;

test('nothing else sums or defaults the floor', () => {
	const offenders = [];
	for (const abs of [...files(join(ROOT, 'src')), ...files(join(ROOT, 'scripts'))]) {
		const rel = relative(ROOT, abs);
		if (rel === 'src/lib/node-resources.ts') continue;
		code(abs)
			.split('\n')
			.forEach((line, i) => {
				if (SUM.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
			});
	}
	assert.deepEqual(
		offenders,
		[],
		'call ciCeilingMb / aboveFloorMb / nodeFloorMb / tenantMemoryMb / slotsInFlight / jobsRunning'
	);
});

test('the guard sees a sum when one is written', () => {
	for (const s of [
		'const c = total - (m.minFreeMb ?? 1536);',
		'usableMb: installedMb - minFreeMb,',
		'const f = Number(ctx.machine?.minFreeMb) || 0;',
		'const held = recs.reduce((s, r) => s + r.memoryMb, 0);',
		'const inFlight = i.liveUnits + i.standingBusy;',
		'busy: m2.standingBusy + m2.liveUnits,',
		'const busy = c.busy + (c.warmBusy ?? 0);',
		'export const TMP_FREE_FLOOR_MB = 2048;',
		'export const FILL_CEILING = 0.8;',
		'export const POOL_FILL_FULL_PCT = 85;',
		'export const DISK_BLOCKING_FREE_PCT = 10;',
		'export const CPU_OVERSUB_PCT = 20;',
	])
		assert.ok(SUM.test(s), s);
	assert.ok(!SUM.test('const minFreeMb = nodeFloorMb(m);'));
	assert.ok(!SUM.test('warmBusy: (m.warmBusy ?? 0) + Math.min(sib.warm, held),'));
});
