import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { decideRecord, degradedFinding } from './benchmark-inventory.mjs';

test('an UNPRIVILEGED capture that loses a field is told to re-run with root', () => {
	assert.match(
		degradedFinding({ node: 'hokon', lost: ['disk.smartHealth'], rooted: 'no' }),
		/^hokon: needs a rooted capture — .*disk\.smartHealth/
	);
	// A capture from before capture.root existed makes no claim either way.
	assert.doesNotMatch(
		degradedFinding({ node: 'claw-9', lost: ['x'], rooted: null }),
		/rooted capture/
	);
});

/** A capture's disk keys: `[device, model, mountpoints, extra]` per drive. */
function capture(disks) {
	const r = { 'capture.root': 'yes' };
	for (const [d, model, mounts, extra = {}] of disks) {
		r[`disk.${d}.model`] = model;
		r[`disk.${d}.mountpoints`] = mounts;
		for (const [k, v] of Object.entries(extra)) r[`disk.${d}.${k}`] = v;
	}
	return r;
}
const stored = (node, r) => ({
	nodes: { [node]: { value: decideRecord(node, r, { stored: { nodes: {} } }).record } },
});

test('the root disk is the drive mounted at /, not the first drive with any mount (#359)', () => {
	// claw-10 before its 12-21 reboot: a storage-pool data disk enumerated first.
	const r = capture([
		['sda', 'WDC WD1002FAEX-0', '/srv/storage/DATA-1'],
		['sdb', 'ST3000DM001-1CH1', 'none'],
		['sdc', 'Samsung SSD 870', '/,[SWAP]'],
	]);
	const d = decideRecord('claw-10', r, { stored: { nodes: {} } });
	assert.equal(d.record.rootDisk.device, 'sdc');
	assert.equal(d.record.rootDisk.model, 'Samsung SSD 870');
	// / reached through a child (a crypt or LVM volume) is still listed on the drive.
	const nested = capture([
		['nvme0n1', 'Data NVMe', '/mnt/data'],
		['nvme1n1', 'Root NVMe', '/boot/efi,/,[SWAP]'],
	]);
	assert.equal(
		decideRecord('x', nested, { stored: { nodes: {} } }).record.rootDisk.device,
		'nvme1n1'
	);
	// No drive holds /: no root disk, never a guess.
	const none = capture([['sda', 'Data', '/srv/storage/DATA-1']]);
	assert.equal(decideRecord('x', none, { stored: { nodes: {} } }).record.rootDisk, null);
});

test('a different root drive is a new measurement, not a lost field (#359)', () => {
	// Stored: the data disk read as root, pendingSectors 0. Now: the real root,
	// a drive that reports no attribute 197 at all.
	const before = capture([['sda', 'WDC WD1002FAEX-0', '/,[SWAP]', { pendingSectors: '0' }]]);
	const after = capture([
		['sda', 'Samsung SSD 870', '/,[SWAP]'],
		['sdb', 'WDC WD1002FAEX-0', '/srv/storage/DATA-1', { pendingSectors: '0' }],
	]);
	const d = decideRecord('claw-10', after, { stored: stored('claw-10', before) });
	assert.equal(d.ok, true, `refused: ${d.lost}`);
	assert.equal(d.record.rootDisk.model, 'Samsung SSD 870');
});

test('the SAME root drive losing a field is still refused, whatever its letter now is', () => {
	const before = capture([['sda', 'WDC WD1002FAEX-0', '/', { pendingSectors: '0' }]]);
	const after = capture([
		['sda', 'Other', 'none'],
		['sdb', 'WDC WD1002FAEX-0', '/'],
	]);
	const d = decideRecord('n', after, { stored: stored('n', before) });
	assert.equal(d.ok, false);
	assert.deepEqual(d.lost, ['rootDisk.pendingSectors']);
});
