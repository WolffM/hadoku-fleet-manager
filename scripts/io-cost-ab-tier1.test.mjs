/**
 * The claw io.cost A/B's pure halves (claw-resource-ranks step 2): what it
 * reads from the node, a window's measurement, fio's pace, and the verdict.
 * The answers are shaped on claw-10's of 2026-12-03.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	TIER1_CGROUPS,
	burstMBps,
	ioCostVerbSh,
	readPreflight,
	readWindow,
	switchSh,
	verdict,
} from './io-cost-ab-tier1.mjs';
import { TIER1_IO_WEIGHT } from '../dist/lib/node-resources.js';

const PRE = (over = {}) =>
	Object.entries({
		disks: '8:0 ',
		qos: '',
		'weight.garage.slice': `default ${TIER1_IO_WEIGHT}`,
		'weight.hosting.slice': `default ${TIER1_IO_WEIGHT}`,
		meta: '/var/lib/garage/meta',
		metafs: '/dev/sda1',
		rootfs: '/dev/sda1',
		fio: '/usr/bin/fio',
		memTotalMb: '15915',
		end: '1',
		...over,
	})
		.filter(([, v]) => v !== null)
		.map(([k, v]) => `${k} ${v}`)
		.join('\n');

test('a zone with tier 1 weighed and its metadata on the root disk is ready, and its io.cost state is read', () => {
	assert.deepEqual(readPreflight(PRE({ 'sched.8:0': 'mq-deadline' })), {
		disks: ['8:0'],
		state: 'off',
		sched: { '8:0': 'mq-deadline' },
		meta: '/var/lib/garage/meta',
		memTotalMb: 15915,
	});
	const on = readPreflight(PRE({ qos: '8:0 enable=1 ctrl=auto rpct=0.00;' }));
	assert.equal(on.state, 'on');
	const off = readPreflight(PRE({ qos: '8:0 enable=0 ctrl=auto rpct=0.00;' }));
	assert.equal(off.state, 'off', 'io-cost.sh off leaves enable=0');
});

test('the A/B refuses a node where ON could prove nothing', () => {
	assert.match(
		readPreflight(PRE({ 'weight.garage.slice': 'default 100' })).why,
		/garage\.slice io\.weight/
	);
	assert.match(readPreflight(PRE({ metafs: '/dev/sdb1' })).why, /not the root filesystem/);
	assert.match(
		readPreflight(PRE({ metafs: '' })).why,
		/not the root filesystem/,
		'an unread mount is not a match'
	);
	assert.match(readPreflight(PRE({ meta: '' })).why, /not a zone/);
	assert.match(readPreflight(PRE({ fio: '' })).why, /fio/);
	assert.match(readPreflight(PRE({ end: null })).why, /did not finish/);
});

const WINDOW = (over = {}) =>
	[
		'a.garage.slice.some 2973856',
		'a.garage.slice.full 2967511',
		'a.hosting.slice.some 45979523',
		'a.hosting.slice.full 44850707',
		't0 1000000000000',
		over.cgroup ?? 'cgroup 0::/garage.slice/run-p523118-i8911023.scope',
		...(over.probes ?? [
			'probe 0.000247892 0.00343938',
			'probe 0.000264 0.00306',
			'probe 0.000294 0.0401',
		]),
		't1 1010000000000',
		'b.garage.slice.some 3973856',
		'b.garage.slice.full 2967511',
		'b.hosting.slice.some 46979523',
		'b.hosting.slice.full 44850707',
		'end 1',
	].join('\n');

test("a window is tier 1's stall share over the node's own clock, and the probe's p99 in ms", () => {
	const w = readWindow(WINDOW());
	assert.equal(w.seconds, 10);
	assert.deepEqual(w.tier1['garage.slice'], { some: 10, full: 0 });
	assert.deepEqual(w.tier1['hosting.slice'], { some: 10, full: 0 });
	assert.equal(w.tier1Some, 20);
	assert.deepEqual(w.probe, { samples: 3, fails: 0, writeP50: 3.4, writeP99: 40.1, readP99: 0.3 });
	assert.deepEqual(Object.keys(w.tier1), TIER1_CGROUPS);
});

test('a probe outside garage.slice, or one that mostly failed, measured nothing', () => {
	assert.match(
		readWindow(WINDOW({ cgroup: 'cgroup 0::/user.slice/x.scope' })).why,
		/not under garage\.slice/
	);
	assert.match(
		readWindow(WINDOW({ probes: ['probe x x', 'probe x 0.1', 'probe 0.1 0.1'] })).why,
		/failed 2 of 3/
	);
	assert.match(readWindow(WINDOW().replace('end 1', '')).why, /did not finish/);
});

test("fio's group-reported write bandwidth is CI's pace; anything else is unknown", () => {
	assert.equal(burstMBps('note: fio\n{"jobs":[{"write":{"bw_bytes":286600000}}]}'), 286.6);
	assert.equal(burstMBps(''), null);
	assert.equal(burstMBps('{"jobs":[]}'), null);
});

test('io-cost.sh is sent with its verb, never an arbitrary one', () => {
	const s = ioCostVerbSh('on', 'echo io-cost');
	assert.match(s, /^sudo -n bash "\$t" on; rc=\$\?$/m);
	assert.match(s, /echo io-cost\nIOCOST_EOF/);
	assert.throws(() => ioCostVerbSh('slices-on rm -rf', ''), /no io-cost verb/);
});

const win = (state, writeP99, tier1Some, ciMBps) => ({
	state,
	probe: { writeP99, readP99: 1 },
	tier1Some,
	ciMBps,
});

test("it ships only when Garage's p99 falls, tier 1 holds the band, and CI keeps its floor", () => {
	const ok = verdict([win('off', 60, 2, 280), win('on', 20, 2, 140)]);
	assert.equal(ok.ships, true, ok.why);
	assert.equal(ok.ciKept, 0.5);
	assert.match(verdict([win('off', 60, 2, 280), win('on', 109, 2, 140)]).why, /did not fall/);
	assert.match(verdict([win('off', 60, 2, 280), win('on', 20, 4, 140)]).why, /rose past the band/);
	assert.match(verdict([win('off', 60, 2, 280), win('on', 20, 2, 60)]).why, /kept 21%/);
	assert.match(verdict([win('off', 60, 2, null), win('on', 20, 2, 60)]).why, /no measured pace/);
	assert.equal(verdict([win('off', 60, 2, 280)]).ships, null);
});

test('each mode switches the root disks its own way, reads every write back, and puts back what it found', () => {
	const qosOn = switchSh('qos', 'on', ['8:0', '259:0'], { rlat: 5000, wlat: 10000 });
	for (const d of ['8:0', '259:0'])
		assert.match(
			qosOn,
			new RegExp(`^echo '${d} enable=1 ctrl=user rpct=95.00 rlat=5000 wpct=95.00 wlat=10000 `, 'm')
		);
	assert.match(qosOn, /grep -q 'enable=1 ctrl=user' \|\| \{/);
	assert.match(
		switchSh('qos', 'off', ['8:0']),
		/^echo '8:0 enable=0 ctrl=auto'/m,
		'the targets go with it'
	);

	const bfqOn = switchSh('bfq', 'on', ['8:0'], { sched: { '8:0': 'mq-deadline' } });
	assert.match(bfqOn, /^sudo -n modprobe bfq$/m);
	assert.match(bfqOn, /^echo bfq \| sudo -n tee \/sys\/dev\/block\/8:0\/queue\/scheduler/m);
	for (const c of TIER1_CGROUPS)
		assert.match(bfqOn, new RegExp(`/sys/fs/cgroup/${c}/io\\.bfq\\.weight`));
	const bfqOff = switchSh('bfq', 'off', ['8:0'], { sched: { '8:0': 'none' } });
	assert.match(bfqOff, /^echo none \| sudo -n tee/m, 'the scheduler it found, not a default');
	assert.doesNotMatch(bfqOff, /modprobe|io\.bfq\.weight/);
	assert.throws(() => switchSh('bfq', 'off', ['8:0'], { sched: {} }), /no scheduler to put back/);
	assert.throws(
		() => switchSh('bfq', 'off', ['8:0'], { sched: { '8:0': 'x; rm -rf /' } }),
		/no scheduler/
	);

	assert.match(switchSh('iocost', 'on', ['8:0']), /sudo -n bash "\$t" on/);
	assert.throws(() => switchSh('qos', 'maybe', ['8:0']), /no state/);
	assert.throws(() => switchSh('ionice', 'on', ['8:0']), /no mode/);
});
