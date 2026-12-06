/**
 * The `_work` line of the space probe reserves a root-disk storage zone's quota
 * (fleet-manager#141), run as the real shell against real `df`.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { parseSpaceProbe, spaceProbeCmd } from '../runners/ephemeral-shared.js';

/** Run the probe with HOME and the zone dir under one temp dir (one filesystem), or the zone on /dev/shm. */
function probe(reserve: string | null, zoneElsewhere = false): number | null {
	const home = mkdtempSync(join(tmpdir(), 'space-probe-'));
	// /dev/shm is its own mount: a reserve there is on another filesystem.
	const zone = zoneElsewhere
		? mkdtempSync(join('/dev/shm', 'space-probe-zone-'))
		: join(home, 'storage-root');
	try {
		if (!zoneElsewhere) mkdirSync(zone);
		if (reserve !== null) writeFileSync(join(zone, 'garage.reserve-mb'), reserve);
		const out = execFileSync('bash', ['-c', `echo 1000; ${spaceProbeCmd(zone)}`], {
			encoding: 'utf8',
			env: { ...process.env, HOME: home },
		});
		return parseSpaceProbe(out).workFreeMb;
	} finally {
		rmSync(home, { recursive: true, force: true });
		if (zoneElsewhere) rmSync(zone, { recursive: true, force: true });
	}
}

const plainFree = (): number => {
	const home = mkdtempSync(join(tmpdir(), 'space-probe-'));
	try {
		return Number(
			execFileSync('bash', ['-c', `df -Pm ${home} | awk 'NR==2{print $4}'`], { encoding: 'utf8' })
		);
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
};

// Free space moves while the rest of the suite writes to the same disk, so
// each figure is compared within TOL, and the reserve is large beside it.
const TOL = 256;
const near = (got: number | null, want: number): [boolean, string] => [
	got !== null && Math.abs(got - want) <= TOL,
	`${got} vs ${want} (±${TOL} MB)`,
];

test('no reserve file: the plain free figure', () => {
	assert.ok(...near(probe(null), plainFree()));
});

test('a reserve on the same filesystem is subtracted, floored at 0', () => {
	const free = plainFree();
	const reserve = Math.floor(free / 2);
	assert.ok(reserve > 4 * TOL, `the test disk has too little free space to tell (${free} MB)`);
	assert.ok(...near(probe(`${reserve}\n`), free - reserve));
	assert.equal(probe(String(free * 10)), 0);
});

test('a reserve that is not digits, or a zone on another filesystem, subtracts nothing', () => {
	const free = plainFree();
	assert.ok(...near(probe('lots'), free));
	assert.ok(...near(probe('100', true), free));
});

/** The probe with HOME a temp dir and an fstab whose lines are `lines(home)`. */
function probeWithFstab(lines: (home: string) => string): ReturnType<typeof parseSpaceProbe> {
	const home = mkdtempSync(join(tmpdir(), 'space-probe-'));
	const etc = mkdtempSync(join(tmpdir(), 'space-probe-etc-'));
	try {
		const fstab = join(etc, 'fstab');
		writeFileSync(fstab, lines(realpathSync(home)));
		const out = execFileSync(
			'bash',
			['-c', `echo 1000; ${spaceProbeCmd(join(home, 'storage-root'), fstab)}`],
			{ encoding: 'utf8', env: { ...process.env, HOME: home } }
		);
		return parseSpaceProbe(out);
	} finally {
		rmSync(home, { recursive: true, force: true });
		rmSync(etc, { recursive: true, force: true });
	}
}

test('a CI home fstab names but nothing mounted there: _work is unreadable, /tmp still read', () => {
	const r = probeWithFstab(
		(h) =>
			`UUID=abc /srv/storage/X ext4 defaults,nofail 0 2\n/srv/storage/X/home ${h} none bind,nofail 0 0\n`
	);
	assert.equal(r.workFreeMb, null);
	assert.equal(typeof r.tmpFreeMb, 'number');
});

test('an fstab that does not name the home, or names it only in a comment: the plain free figure', () => {
	const free = plainFree();
	assert.ok(...near(probeWithFstab(() => 'UUID=abc / ext4 defaults 0 1\n').workFreeMb, free));
	assert.ok(
		...near(probeWithFstab((h) => `# /srv/storage/X/home ${h} none bind 0 0\n`).workFreeMb, free)
	);
});

test('a home fstab names that IS mounted reads its own free space (HOME=/, always a mount point)', () => {
	const etc = mkdtempSync(join(tmpdir(), 'space-probe-etc-'));
	try {
		const fstab = join(etc, 'fstab');
		writeFileSync(fstab, 'UUID=abc / ext4 defaults 0 1\n');
		const out = execFileSync(
			'bash',
			['-c', `echo 1000; ${spaceProbeCmd(join(etc, 'none'), fstab)}`],
			{
				encoding: 'utf8',
				env: { ...process.env, HOME: '/' },
			}
		);
		const rootFree = Number(
			execFileSync('bash', ['-c', "df -Pm / | awk 'NR==2{print $4}'"], { encoding: 'utf8' })
		);
		assert.ok(...near(parseSpaceProbe(out).workFreeMb, rootFree));
	} finally {
		rmSync(etc, { recursive: true, force: true });
	}
});

test('a home the probe cannot enter (the empty 0000 mount point) still counts as named by fstab', () => {
	const home = mkdtempSync(join(tmpdir(), 'space-probe-'));
	const etc = mkdtempSync(join(tmpdir(), 'space-probe-etc-'));
	try {
		const fstab = join(etc, 'fstab');
		writeFileSync(fstab, `/srv/storage/X/home ${home} none bind,nofail 0 0\n`);
		chmodSync(home, 0o000);
		const out = execFileSync(
			'bash',
			['-c', `echo 1000; ${spaceProbeCmd(join(etc, 'none'), fstab)}`],
			{
				encoding: 'utf8',
				env: { ...process.env, HOME: home },
			}
		);
		assert.equal(parseSpaceProbe(out).workFreeMb, null);
	} finally {
		chmodSync(home, 0o700);
		rmSync(home, { recursive: true, force: true });
		rmSync(etc, { recursive: true, force: true });
	}
});
