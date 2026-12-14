/**
 * `tenantCapacityRefusal` (fleet-manager#265): a drain may not keep more than
 * one of a tenant's primary nodes out at once, by the tenant's own reading of
 * when a drain keeps it off a node.
 */
import { strict as assert } from 'node:assert';
import { test } from 'node:test';

import {
	TENANT_NOTICE_HORIZON_MS,
	TENANT_REFUSAL,
	tenantCapacityRefusal,
	tenantOutWindows,
	tenantRefusalLine,
	type DrainDoc,
	type DrainRecord,
} from '../runners/drain.js';
import type { HostingDoc, SharedHosting } from '../runners/hosting-record.js';

const MIN = 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const rec = { reason: 'test', by: 'hadoku' };

const slice = (tenant: string, role?: 'standby'): SharedHosting => ({
	tenant,
	memoryMb: 8192,
	cores: 4,
	port: 7621,
	since: '2026-11-01T00:00:00Z',
	by: 'hadoku',
	reason: 'declared',
	...(role ? { role } : {}),
});

/** The live layout on 2026-12-11: cardtable on three claws, services as primary + standby. */
const HOSTING: HostingDoc = {
	nodes: {
		'claw-8': [slice('cardtable'), slice('watchparty', 'standby')],
		'claw-9': [slice('cardtable'), slice('archivebot', 'standby')],
		'claw-10': [slice('cardtable')],
		'claw-6': [slice('watchparty'), slice('pygmalion', 'standby')],
		'claw-4': [slice('pygmalion'), slice('archivebot')],
	},
};

const lease = (sinceMs: number, untilMs: number): DrainRecord => ({
	...rec,
	since: iso(sinceMs),
	kind: 'lease',
	until: iso(untilMs),
});

test('2026-12-11 replayed: the second of three 20 min leases is refused, naming the first', () => {
	// fleet-drain.json as it stood after the first: claw-9 lease 01:42:11Z → 02:02:11Z.
	const t9 = Date.parse('2026-12-11T01:42:11Z');
	const doc: DrainDoc = { nodes: { 'claw-9': lease(t9, t9 + 20 * MIN) }, planned: [] };
	const t8 = Date.parse('2026-12-11T01:42:40Z');
	const why = tenantCapacityRefusal('claw-8', t8, t8 + 20 * MIN, 'lease', doc, HOSTING, t8);
	assert.match(why ?? '', /claw-8 serves cardtable/);
	assert.match(why ?? '', /claw-9 \(lease until 2026-12-11T02:02Z\) is already out/);
	assert.match(why ?? '', /2 of its 3 nodes/);
});

test('the same lease one node after the other goes in: the first has ended', () => {
	const t9 = Date.parse('2026-12-11T01:42:11Z');
	const doc: DrainDoc = { nodes: { 'claw-9': lease(t9, t9 + 20 * MIN) }, planned: [] };
	const after = t9 + 20 * MIN;
	assert.equal(
		tenantCapacityRefusal('claw-8', after, after + 20 * MIN, 'lease', doc, HOSTING, after),
		null
	);
});

test("a long lease's body does not take the claw: cardtable served through the 11-29 tournament", () => {
	// claw-9 leased for 20 h, started an hour ago: its end is far outside the horizon.
	const now = Date.parse('2026-11-29T12:30:00Z');
	const doc: DrainDoc = {
		nodes: { 'claw-9': lease(now - 60 * MIN, now + 20 * 60 * MIN) },
		planned: [],
	};
	assert.equal(
		tenantCapacityRefusal('claw-8', now, now + 60 * MIN, 'reboot', doc, HOSTING, now),
		null
	);
	// ...but a second drain whose end window overlaps claw-9's end window is refused.
	const end9 = now + 20 * 60 * MIN;
	assert.match(
		tenantCapacityRefusal('claw-8', now, end9 - 5 * MIN, 'lease', doc, HOSTING, now) ?? '',
		/claw-9 \(lease until/
	);
});

test('11-29 replayed: three tournament leases starting together would be refused at the second', () => {
	const now = Date.parse('2026-11-28T20:00:00Z');
	const from = Date.parse('2026-11-29T11:30:00Z');
	const until = Date.parse('2026-11-30T08:00:00Z');
	const doc: DrainDoc = {
		nodes: {},
		planned: [
			{
				...rec,
				node: 'claw-9',
				since: iso(now),
				from: iso(from),
				kind: 'lease',
				until: iso(until),
			},
		],
	};
	// cardtable went to hokon 11:00Z–11:30Z for exactly this: three start notices at once.
	assert.match(
		tenantCapacityRefusal('claw-8', from, until, 'lease', doc, HOSTING, now) ?? '',
		/at 2026-11-29T11:00Z/
	);
	// Staggered by an hour, the start windows no longer overlap. The ends still do.
	assert.match(
		tenantCapacityRefusal('claw-8', from + 60 * MIN, until, 'lease', doc, HOSTING, now) ?? '',
		/at 2026-11-30T07:30Z/
	);
	assert.equal(
		tenantCapacityRefusal('claw-8', from + 60 * MIN, until + 60 * MIN, 'lease', doc, HOSTING, now),
		null
	);
});

test('an open-ended maintenance drain holds its tenant off for good', () => {
	const now = Date.parse('2026-12-11T03:00:00Z');
	const doc: DrainDoc = {
		nodes: { 'claw-10': { ...rec, since: iso(now - 600 * MIN), kind: 'maintenance' } },
		planned: [],
	};
	assert.match(
		tenantCapacityRefusal('claw-8', now + 600 * MIN, null, 'training', doc, HOSTING, now) ?? '',
		/claw-10 \(maintenance\)/
	);
});

test('a planned drain on another claw is counted from its start notice, not from its start', () => {
	const now = Date.parse('2026-12-11T03:00:00Z');
	const from = now + 40 * MIN;
	const doc: DrainDoc = {
		nodes: {},
		planned: [
			{
				...rec,
				node: 'claw-10',
				since: iso(now),
				from: iso(from),
				kind: 'reboot',
				until: iso(from + 30 * MIN),
			},
		],
	};
	// A 15 min maintenance now ends before claw-10's start notice opens at +10 min? No: it runs to +15.
	assert.match(
		tenantCapacityRefusal('claw-8', now, now + 15 * MIN, 'maintenance', doc, HOSTING, now) ?? '',
		/claw-10 \(reboot until/
	);
	// One that ends before that notice opens is fine.
	assert.equal(
		tenantCapacityRefusal('claw-8', now, now + 5 * MIN, 'maintenance', doc, HOSTING, now),
		null
	);
});

test('a tenant with one primary is never refused: its standby is what takes over', () => {
	const now = Date.parse('2026-12-11T03:00:00Z');
	const doc: DrainDoc = { nodes: { 'claw-8': lease(now, now + 20 * MIN) }, planned: [] };
	// claw-6 is watchparty's primary; claw-8 holds only its standby.
	assert.equal(
		tenantCapacityRefusal('claw-6', now, now + 20 * MIN, 'lease', doc, HOSTING, now),
		null
	);
	// A node with no tenant at all.
	assert.equal(tenantCapacityRefusal('claw-1', now, null, 'maintenance', doc, HOSTING, now), null);
});

test('whole-box hosting counts as a primary of its tenant', () => {
	const now = Date.parse('2026-12-11T03:00:00Z');
	const doc: DrainDoc = {
		nodes: {
			'claw-5': {
				...rec,
				since: iso(now - 600 * MIN),
				kind: 'hosting',
				hosting: { tenant: 'cardtable', memoryMb: 8192, cores: 4, port: 7621 },
			},
		},
		planned: [
			{ ...rec, node: 'claw-5', since: iso(now), from: iso(now + 60 * MIN), kind: 'maintenance' },
		],
	};
	assert.match(
		tenantCapacityRefusal('claw-9', now + 60 * MIN, null, 'maintenance', doc, HOSTING, now) ?? '',
		/claw-9 serves cardtable, and claw-5 \(maintenance\)/
	);
});

test("a lease's windows: the horizon before its start and its end, never its body", () => {
	const s = Date.parse('2026-12-11T00:00:00Z');
	const h = TENANT_NOTICE_HORIZON_MS;
	assert.deepEqual(tenantOutWindows(s, s + 600 * MIN, 'lease'), [
		{ from: s - h, to: s },
		{ from: s + 600 * MIN - h, to: s + 600 * MIN },
	]);
	assert.deepEqual(tenantOutWindows(s, null, 'reboot'), [
		{ from: s - h, to: s },
		{ from: s, to: Infinity },
	]);
	assert.deepEqual(tenantOutWindows(s, s + MIN, 'hosting'), []);
});

test('the refusal line is found in a string, an Error, or a plain object, never in [object Object]', () => {
	const line = `${TENANT_REFUSAL} cardtable already has claw-4 out`;
	const stderr = `\x1b[31m${line}\x1b[0m\nmore detail`;
	assert.equal(tenantRefusalLine(stderr), line);
	assert.equal(tenantRefusalLine(new Error(`Command failed: fleet drain\n${line}`)), line);
	assert.equal(tenantRefusalLine({ reason: line })?.startsWith(TENANT_REFUSAL), true);
	assert.equal(tenantRefusalLine({ reason: 'disk full' }), null);
	assert.equal(tenantRefusalLine(undefined), null);
});
