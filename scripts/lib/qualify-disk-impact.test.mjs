import assert from 'node:assert/strict';
import { test } from 'node:test';

import { judgeStep } from './qualify-concurrency.mjs';
import {
	IMPACT_IO_PSI_P90,
	IMPACT_TEMP_MARGIN_C,
	IMPACT_TIER_NOTE_PCT,
	impactResult,
	judgeLevel,
	ownHeat,
	RESYNC_LINK_MBPS,
	loadAt,
	tierNotes,
	tierStalls,
	tuningFor,
} from './qualify-disk-impact-judge.mjs';
import {
	loadStartScript,
	loadStopScript,
	makeImpactTest,
	parseRootProbe,
	parseTierSnapshot,
	TIER_SNAPSHOT_SCRIPT,
	rootProbeScript,
} from './qualify-disk-impact.mjs';
import { validateTest } from './qualify-registry.mjs';
import { CLAW1 } from './storage-fixtures.mjs';

const HELD = { verdict: 'held', reasons: [], metrics: { worstSec: 300 } };
const io = (...xs) => xs.map((x) => ({ ioSome10: x }));

void test("the load is Garage's default resync and scrub share of the zone's own rates", () => {
	// Resync tranquility 2 holds a third of the disk, scrub's 4 a fifth.
	assert.deepEqual(loadAt({ seqWriteMbps: 90, seqReadMbps: 160 }, 1), {
		writeMbps: 30,
		readMbps: 32,
	});
	assert.deepEqual(loadAt({ seqWriteMbps: 90, seqReadMbps: 160 }, 0.5), {
		writeMbps: 15,
		readMbps: 16,
	});
	// A resync arrives over the link: claw-8's NVMe (2253 MB/s) is written at
	// a third of what 1 GbE carries, never a third of its own rate. Scrub is
	// local and keeps the disk's rate.
	assert.deepEqual(loadAt({ seqWriteMbps: 2253, seqReadMbps: 2343 }, 1), {
		writeMbps: Math.floor(RESYNC_LINK_MBPS / 3),
		readMbps: 468,
	});
	assert.equal(tuningFor(1), null);
	// Half the default duty: (1+2)/0.5 − 1 = 5, (1+4)/0.5 − 1 = 9.
	assert.deepEqual(
		{ ...tuningFor(0.5), why: undefined },
		{ resyncTranquility: 5, scrubTranquility: 9, why: undefined }
	);
});

void test('a level holds only when every bar the node holds without the load still holds', () => {
	assert.equal(
		judgeLevel({ step: HELD, samples: io(1, 2, 3), rootP99Base: 10, rootP99Load: 18 }).verdict,
		'held'
	);
	const psi = judgeLevel({ step: HELD, samples: io(9, 12, 15), rootP99Base: 10, rootP99Load: 12 });
	assert.match(psi.reasons[0], new RegExp(`IO pressure p90 15% ≥ ${IMPACT_IO_PSI_P90}%`));
	// claw-8-like NVMe root crossing the CI fsync bar it otherwise holds.
	const root = judgeLevel({ step: HELD, samples: io(1), rootP99Base: 25, rootP99Load: 90 });
	assert.ok(root.reasons.some((r) => /> 80 ms \(25 ms without/.test(r)));
	// claw-1-like HDD root already over 80: judged against itself, not the bar it never held.
	assert.equal(
		judgeLevel({ step: HELD, samples: io(1), rootP99Base: 150, rootP99Load: 290 }).verdict,
		'held'
	);
	assert.equal(
		judgeLevel({ step: HELD, samples: io(1), rootP99Base: 150, rootP99Load: 320 }).verdict,
		'crossed'
	);
	const ramp = {
		verdict: 'crossed',
		reasons: ['slowest unit took 1.7x its time alone'],
		metrics: {},
	};
	assert.equal(
		judgeLevel({ step: ramp, samples: io(1), rootP99Base: 10, rootP99Load: 10 }).verdict,
		'crossed'
	);
	const blind = judgeLevel({ step: HELD, samples: [], rootP99Base: null, rootP99Load: 10 });
	assert.equal(blind.verdict, 'could-not-look');
});

void test('the result: the highest level held, with tuning below level 1; none held is a fail', () => {
	const lvl = (level, verdict) => ({
		level,
		verdict,
		load: { writeMbps: 50 * level, readMbps: 32 * level },
		reasons: verdict === 'crossed' ? ['IO pressure p90 15% ≥ 10%'] : [],
		metrics: {},
	});
	const full = impactResult('WD-A', [lvl(1, 'held')]);
	assert.equal(full.verdict, 'pass');
	assert.equal(full.tuning, null);
	const half = impactResult('WD-A', [lvl(1, 'crossed'), lvl(0.5, 'held')]);
	assert.equal(half.verdict, 'pass');
	assert.equal(half.tolerated, 0.5);
	assert.match(half.reason, /admit with resync-tranquility 5, scrub-tranquility 9/);
	const none = impactResult('WD-A', [lvl(1, 'crossed'), lvl(0.5, 'crossed'), lvl(0.25, 'crossed')]);
	assert.equal(none.verdict, 'fail');
	assert.equal(none.tolerated, 0);
	assert.equal(impactResult('WD-A', [lvl(1, 'could-not-look')]).verdict, 'blocked');
});

void test('the load is bounded, guarded and stoppable; the stop names only its own directory', () => {
	const s = loadStartScript({
		dir: '/srv/storage/root',
		serial: 'S6S2NS0TB21436H',
		writeMbps: 50,
		readMbps: 32,
		totalSec: 900,
	});
	// Direct, no fsync per block: Garage writes blocks without one.
	assert.match(s, /--rate=50m --direct=1 --size=2048M/);
	assert.match(s, /--name=scrub .* --rate=32m --direct=1/);
	assert.ok(s.indexOf('LOAD_REFUSE') < s.indexOf('setsid'), 'guards before the load');
	assert.match(s, /setsid nohup/);
	assert.throws(() =>
		loadStartScript({
			dir: '/srv/storage/root/garage',
			serial: 'X1',
			writeMbps: 1,
			readMbps: 1,
			totalSec: 1,
		})
	);
	assert.throws(() => loadStopScript('/srv/storage/root'), /unexpected load dir/);
	const stopper = loadStopScript('/srv/storage/root/qualify-impact.Ab12Cd');
	// The tree, never the group: `timeout` puts fio in a group of its own.
	assert.match(stopper, /tree\(\) \{ for c in \$\(pgrep -P/);
	assert.doesNotMatch(stopper, /kill -TERM -- "-/);
	assert.match(rootProbeScript(), /--sync=dsync/);
	assert.equal(
		parseRootProbe(
			'PROBE_BEGIN\n{"jobs":[{"error":0,"write":{"clat_ns":{"percentile":{"99.000000":25000000}}}}]}\nPROBE_RC 0\nPROBE_END'
		),
		25
	);
	assert.equal(parseRootProbe('PROBE_BEGIN\nPROBE_RC 1\nPROBE_END'), null);
});

const RAMP = {
	shape: { workers: 2, duty: 0.5, chunks: 3, chunkMb: 64, holdMb: 100, writeMb: 50 },
	steps: [{ worstSec: 300 }],
};
const READING = { seqWriteMbps: 60, seqReadMbps: 65 };
const PATHS = { rootZoneDir: '/srv/storage/root', mountPointFor: (s) => `/srv/storage/${s}` };
const PROBE = (p99) =>
	`PROBE_BEGIN\n${JSON.stringify({ jobs: [{ error: 0, write: { clat_ns: { percentile: { '99.000000': p99 * 1e6 } } } }] })}\nPROBE_RC 0\nPROBE_END`;

/**
 * TIER_SNAPSHOT_SCRIPT's answer: garage and one tenant, `ioUsec` of io stall
 * so far, `cpuUsec` of cpu stall, at `ns` on the node's clock.
 */
const SNAP = ({ ns, gio = 0, tio = 0, tcpu = 0, ci = 0 }) =>
	[
		'cg.read=1',
		`cg.tier1.garage.io.some=0.00,${gio}`,
		`cg.tier1.garage.io.full=0.00,${gio}`,
		`cg.tenant.cardtable.cpu.some=0.00,${tcpu}`,
		`cg.tenant.cardtable.io.some=0.00,${tio}`,
		`cg.ci.ci.io.some=0.00,${ci}`,
		`clock.ns=${ns}`,
	].join('\n');

function fakeNode({
	rootLoaded = 20,
	unitSec = 310,
	ioP = 2,
	loadFailed = '',
	heat = null,
	snaps = [],
} = {}) {
	const calls = [];
	let probes = 0;
	let snap = 0;
	return {
		calls,
		ctx: {
			node: 'claw-1',
			machine: { thermal: { noDieTemperature: heat === null } },
			log: () => {},
			exec: async (script) => {
				calls.push(script.split('\n')[0]);
				if (/QUALIFY_DISK_PROBE/.test(script)) return { ok: true, stdout: CLAW1 };
				if (/PROBE_BEGIN/.test(script))
					return { ok: true, stdout: PROBE(probes++ % 2 ? rootLoaded : 18) };
				if (/LOAD_DIR/.test(script))
					return { ok: true, stdout: 'LOAD_DIR /srv/storage/root/qualify-impact.Ab12Cd' };
				if (/DISK_IMPACT_STOP_EOF/.test(script))
					return { ok: true, stdout: `LOAD_STOPPED ${loadFailed ? `failed: ${loadFailed}` : ''}` };
				if (/^tierp \/sys\/fs\/cgroup$/m.test(script))
					return { ok: true, stdout: snaps[snap++] ?? '' };
				if (/EMU-T0/.test(script))
					return {
						ok: true,
						stdout: `EMU-T0 100\nUNIT 0 ${unitSec * 1000} 0 0\nEMU-T1 400\nOOMKILL 0 0\nEMU-END`,
					};
				return { ok: true, stdout: '' };
			},
			sample: async () => ({
				stopped: false,
				async stop() {
					this.stopped = true;
					if (!heat) return [{ at: 200, cpuSome10: 1, ioSome10: ioP, throttle: 0, temps: {} }];
					return Array.from({ length: 100 }, (_, i) => ({
						at: 200 + 5 * i,
						cpuSome10: 1,
						ioSome10: ioP,
						throttle: Math.round((heat.throttle * i) / 99),
						temps: { [DIE]: heat.temp },
					}));
				},
			}),
		},
	};
}

void test('the soak, on a root-only node: holds level 1, and stops its load every time', async () => {
	const t = makeImpactTest({
		zoneDisks: [{ serial: null, root: true }],
		benchOf: () => READING,
		ramp: RAMP,
		...PATHS,
		sleep: async () => {},
	});
	assert.deepEqual(validateTest(t), []);
	const n = fakeNode();
	const r = await t.run(n.ctx);
	assert.equal(r.status, 'pass', r.reason);
	assert.equal(r.metrics.disks[0].tolerated, 1);
	assert.equal(n.calls.filter((c) => /DISK_IMPACT_STOP/.test(c)).length, 1);
	assert.deepEqual(t.touched(r), ['SERIAL-claw-1-sda']);

	// IO pressure over the bar at every level: three levels, three stops, a fail.
	const hot = fakeNode({ ioP: 30 });
	const f = await t.run(hot.ctx);
	assert.equal(f.status, 'fail');
	assert.equal(hot.calls.filter((c) => /DISK_IMPACT_STOP/.test(c)).length, 3);

	// A load that died early is no reading, never a pass.
	const dead = await t.run(fakeNode({ loadFailed: 'the resync stream wrote 0 bytes' }).ctx);
	assert.equal(dead.status, 'could-not-look');
});

void test('without its own bench or ramp the soak could not look', async () => {
	const noRamp = makeImpactTest({ zoneDisks: null, benchOf: () => READING, ramp: null, ...PATHS });
	assert.match((await noRamp.run(fakeNode().ctx)).reason, /no concurrency-ramp k=1 result/);
	const noBench = makeImpactTest({
		zoneDisks: [{ serial: null, root: true }],
		benchOf: () => null,
		ramp: RAMP,
		...PATHS,
	});
	assert.match((await noBench.run(fakeNode().ctx)).reason, /no disk-bench reading/);
});

// #162: claw-1 as measured. Its ramp k=1 (the same unit, no disk load) and its node-impact levels.
const DIE = 'hwmon.3.coretemp.Package_id_0';
const CLAW1_ALONE = { tempMax: 98, throttleDelta: 109832, samples: 93, worstSec: 466.975 };
/** judgeStep's own output for one unit at `temp` °C, `throttle` events over 100 samples. */
const heatStep = (temp, throttle) =>
	judgeStep({
		k: 1,
		samples: Array.from({ length: 100 }, (_, i) => ({
			cpuSome10: 0.12,
			temps: { [DIE]: temp },
			throttle: Math.round((throttle * i) / 99),
		})),
		run: { complete: true, units: [{ wallSec: 470, exit: 0, timedOut: false }], oomKills: 0 },
		baselineSec: 466.975,
		noDieTemperature: false,
	});

void test("#162: a node's own heat at one job alone is not charged to Garage's load", () => {
	const step = heatStep(98, 122776);
	assert.equal(step.verdict, 'crossed', 'the absolute bars still fire on their own');
	assert.equal(step.reasons.length, 2, step.reasons.join('; '));
	const at = (alone, ioP = 2, rootLoad = 120) =>
		judgeLevel({ step, samples: io(ioP), rootP99Base: 108.53, rootP99Load: rootLoad, alone });

	// Without a baseline the old reading stands: both heat reasons count.
	assert.deepEqual(at(null).reasons, step.reasons);
	// claw-1's own k=1 already did this: the level is held, and says what it did not count.
	const own = at(CLAW1_ALONE);
	assert.equal(own.verdict, 'held', own.reasons.join('; '));
	assert.match(
		own.metrics.ownHeat,
		/package 98 °C \(98 °C alone\), 1228 throttles per sample \(1181 alone\)/
	);
	// The disk's crossings are still the load's: claw-1 at 0.25 as measured fails on them alone.
	const measured = at(CLAW1_ALONE, 13.44, 408.94);
	assert.equal(measured.verdict, 'crossed');
	assert.equal(measured.reasons.length, 2, measured.reasons.join('; '));
	assert.match(measured.reasons[0], /^IO pressure p90 13\.44% ≥ 10%$/);
	assert.match(measured.reasons[1], /^root 4k O_DSYNC write p99 408\.94 ms > 2× its 108\.53 ms/);

	// The load made it worse: hotter past the margin, or throttling faster, counts again.
	const hotter = ownHeat(heatStep(98 + IMPACT_TEMP_MARGIN_C + 1, 0).metrics, CLAW1_ALONE);
	assert.equal(hotter.temp, false);
	assert.equal(ownHeat(heatStep(98, 2 * 122776).metrics, CLAW1_ALONE).throttle, false);
	// A node cool alone (claw-8: 60 °C, no throttles) is judged by the bars as before.
	const cool = { tempMax: 60, throttleDelta: 0, samples: 77 };
	assert.deepEqual(ownHeat(step.metrics, cool), { temp: false, throttle: false, why: null });
	assert.equal(at(cool).reasons.length, 2);
});

void test('#162: the result names the heat it did not count', () => {
	const lvl = (level, verdict, ownHeatWhy) => ({
		level,
		verdict,
		load: { writeMbps: 8, readMbps: 5 },
		reasons: verdict === 'crossed' ? ['IO pressure p90 13.44% ≥ 10%'] : [],
		metrics: ownHeatWhy ? { ownHeat: ownHeatWhy } : {},
	});
	const why = "the node's own heat at one job without the load: package 98 °C (98 °C alone)";
	const fail = impactResult('JR1', [lvl(0.25, 'crossed', why)]);
	assert.match(fail.reason, /IO pressure p90 13\.44% ≥ 10%; not counted: the node's own heat/);
	const pass = impactResult('JR1', [lvl(1, 'held', why)]);
	assert.match(pass.reason, /held level 1 .*; not counted: the node's own heat/);
	assert.doesNotMatch(impactResult('JR1', [lvl(1, 'held')]).reason, /not counted/);
});

void test("#162: the soak passes the node's ramp k=1 to the judge", async () => {
	const t = (alone) =>
		makeImpactTest({
			zoneDisks: [{ serial: null, root: true }],
			benchOf: () => READING,
			ramp: { ...RAMP, steps: [{ ...alone, worstSec: 300 }] },
			...PATHS,
			sleep: async () => {},
		});
	const heat = { temp: 98, throttle: 122776 };
	const hot = await t(CLAW1_ALONE).run(fakeNode({ heat }).ctx);
	assert.equal(hot.status, 'pass', hot.reason);
	assert.match(hot.reason, /not counted: the node's own heat/);
	// The same heat on a node that is cool alone fails every level on it.
	const cool = await t({ tempMax: 60, throttleDelta: 0, samples: 77 }).run(fakeNode({ heat }).ctx);
	assert.equal(cool.status, 'fail');
	assert.match(cool.reason, /package reached 98 °C/);
});

void test("step 6: each tier's stall share over the loaded phase, CI left out", () => {
	const a = parseTierSnapshot(SNAP({ ns: 1e12, gio: 1e6, tio: 0, tcpu: 0, ci: 5e6 }));
	// 100 s later: garage 2 s more io stall, cardtable 14 s io and 0.5 s cpu.
	const b = parseTierSnapshot(SNAP({ ns: 1e12 + 1e11, gio: 3e6, tio: 14e6, tcpu: 5e5, ci: 9e7 }));
	const st = tierStalls(a.tiers, b.tiers, b.ns - a.ns);
	assert.deepEqual(st, [
		{ kind: 'tier1', name: 'garage', cpu: null, io: 2, memory: null },
		{ kind: 'tenant', name: 'cardtable', cpu: 0.5, io: 14, memory: null },
	]);
	assert.deepEqual(tierNotes(st), [`tenant cardtable io stalled 14% of the loaded phase`]);
	assert.ok(14 >= IMPACT_TIER_NOTE_PCT && 2 < IMPACT_TIER_NOTE_PCT);
	assert.equal(tierStalls(null, b.tiers, 1), null, 'a read that failed is no reading');
	assert.equal(parseTierSnapshot('cg.read=1\n'), null, 'no clock, no window');
	assert.match(TIER_SNAPSHOT_SCRIPT, /^tierp \/sys\/fs\/cgroup$/m);
	// A counter that went backwards (a cgroup recreated mid-phase) is unknown, not negative.
	assert.equal(tierStalls(b.tiers, a.tiers, 1e11)[0].io, null);
});

void test('step 6: a tenant that stalled under the load is NOTED on the result, never failed (quiet)', async () => {
	const t = makeImpactTest({
		zoneDisks: [{ serial: null, root: true }],
		benchOf: () => READING,
		ramp: RAMP,
		...PATHS,
		sleep: async () => {},
	});
	const n = fakeNode({
		snaps: [SNAP({ ns: 1e12 }), SNAP({ ns: 1e12 + 1e11, tio: 14e6 })],
	});
	const r = await t.run(n.ctx);
	assert.equal(r.status, 'pass', r.reason);
	assert.match(
		r.reason,
		/noted, not judged yet: tenant cardtable io stalled 14% of the loaded phase/
	);
	const lv = r.metrics.disks[0].levels[0];
	assert.deepEqual(lv.metrics.tierNotes, ['tenant cardtable io stalled 14% of the loaded phase']);
	assert.equal(
		n.calls.filter((c) => /^cgp\(\) \{$/.test(c)).length,
		2,
		'read at the start and the end'
	);

	const quiet = await t.run(fakeNode().ctx);
	assert.equal(quiet.status, 'pass');
	assert.doesNotMatch(quiet.reason, /noted/);
	assert.equal(
		quiet.metrics.disks[0].levels[0].metrics.tiers,
		undefined,
		'not read: nothing claimed'
	);
});
