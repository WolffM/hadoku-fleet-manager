import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
	REPAIRS,
	installScript,
	isVersionManaged,
	repairNeedsRoot,
	toolAppliesTo,
} from './toolchain-floor.mjs';
import { createReleaseLookup, lookupPinned, resolveInstallTarget } from './tool-release.mjs';
import { judgeTool } from './toolchain-doctor.mjs';
import {
	GARAGE_RELEASE,
	GARAGE_SECRET_DIR,
	GARAGE_SECRET_ITEMS,
	GARAGE_DATA_DIRS_FILE,
	GARAGE_REPAIR,
	garageToml,
	GARAGE_CONFIG,
	GARAGE_SLICE_PATH,
	GARAGE_SLICE_UNIT,
	GARAGE_STATE_LINK,
	GARAGE_UNIT,
	GARAGE_UNIT_PATH,
} from './toolchain-garage.mjs';
import {
	GARAGE_RESOURCES,
	TIER1_CPU_WEIGHT,
	TIER1_IO_WEIGHT,
} from '../../dist/lib/node-resources.js';

const garage = REPAIRS.garage;
// Eight days after the pin: past its seven-day debounce, whatever today is.
const NOW = Date.parse(GARAGE_RELEASE.publishedAt) + 8 * 86_400_000;
const TAILNET_IP = '192.0.2.10';
const earned = (ids) => ({ role: 'claw', $capabilities: { earned: ids } });

test('#153: the declared layout gates the entry, never the earned storage label', () => {
	// The membership itself, read from a declared layout: garage-membership.test.mjs.
	assert.equal(typeof garage.when, 'function');
	assert.equal(`${garage.when}`, 'a zone of garage-layout.json');
	assert.equal(toolAppliesTo('garage', earned(['storage'])), false, 'a label is not a zone');
	assert.equal(toolAppliesTo('garage', { role: 'backstop' }), false, 'the backstop');
});

test('#139: the release is pinned, debounced, and the repair refuses any other version', async () => {
	assert.ok(isVersionManaged(garage));
	assert.equal(repairNeedsRoot('garage'), true);
	assert.match(GARAGE_RELEASE.sha256, /^[0-9a-f]{64}$/);
	const target = await resolveInstallTarget(garage, { lookup: createReleaseLookup({ now: NOW }) });
	assert.deepEqual(target, {
		status: 'known',
		version: GARAGE_RELEASE.version,
		publishedAt: new Date(GARAGE_RELEASE.publishedAt).toISOString(),
	});
	// A pin younger than the debounce is not installable yet.
	const young = lookupPinned(
		{ version: '9.9.9', publishedAt: new Date(NOW - 86_400_000).toISOString() },
		{ now: NOW, minAge: 10080 }
	);
	assert.equal(young.status, 'unknown');
	assert.match(young.reason, /younger than minAge/);
	assert.equal(lookupPinned({ version: 'latest' }, { now: NOW }).status, 'unknown');

	assert.throws(() => installScript('garage'), /needs a resolved version/);
	const script = installScript('garage', GARAGE_RELEASE.version);
	assert.ok(script.includes(GARAGE_RELEASE.url) && script.includes(GARAGE_RELEASE.sha256));
	// Executed: another version stops before anything is fetched or written.
	const r = spawnSync('bash', ['-c', installScript('garage', '2.4.1')], { encoding: 'utf8' });
	assert.equal(r.status, 1);
	assert.match(r.stderr, /not the pinned release 2\.5\.0/);
});

test('#139: secrets are files systemd hands over, never config text, and the unit asserts them', () => {
	for (const item of GARAGE_SECRET_ITEMS) {
		assert.ok(GARAGE_UNIT.includes(`AssertFileNotEmpty=${GARAGE_SECRET_DIR}/${item}`), item);
		assert.match(GARAGE_UNIT, new RegExp(`LoadCredential=\\w+:${GARAGE_SECRET_DIR}/${item}$`, 'm'));
	}
	const toml = garageToml(null, TAILNET_IP);
	assert.match(toml, /^rpc_secret_file = /m);
	assert.match(toml, /^admin_token_file = /m);
	assert.doesNotMatch(toml, /^(rpc_secret|admin_token) =/m, 'no inline secret');
	assert.match(toml, /^replication_factor = 3$/m);
	assert.match(toml, /^\[admin\]\napi_bind_addr = "127\.0\.0\.1:3903"$/m, 'admin on loopback');
	assert.match(GARAGE_UNIT, /^DynamicUser=yes$/m);
	// #151: systemd's credentials are 0440 and Garage refuses them without this.
	assert.match(GARAGE_UNIT, /^Environment=GARAGE_ALLOW_WORLD_READABLE_SECRETS=true$/m);
	// The repair fails closed on missing secrets: stops the unit, never enables it.
	const failClosed = garage.repair.slice(garage.repair.indexOf('if [ -n "$missing" ]'));
	assert.ok(failClosed.indexOf('exit 1') < failClosed.indexOf('systemctl enable'));
});

/**
 * Run the detect against a fake garage, systemctl and tailscale, a secret dir,
 * and an installed config and unit (by default what this version renders) in
 * a tmp root. `ran`: systemd's state link exists, as on a node where Garage has
 * started before. Never the host's own path: some CI runners are pool members.
 */
function detectIn({
	installed = true,
	items = [],
	active = true,
	ran = true,
	toml = garageToml(null, TAILNET_IP),
	unit = GARAGE_UNIT,
	slice = GARAGE_SLICE_UNIT,
}) {
	const root = mkdtempSync(join(tmpdir(), 'garage-detect-'));
	try {
		const bin = join(root, 'bin');
		const secrets = join(root, 'secrets');
		spawnSync('mkdir', ['-p', bin, secrets]);
		const stub = (name, body) => {
			writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
			chmodSync(join(bin, name), 0o755);
		};
		if (installed) stub('garage', 'echo "garage v2.5.0 [features: lmdb]"');
		stub('systemctl', active ? 'exit 0' : 'exit 3');
		stub('tailscale', `[ "$*" = "ip -4" ] && printf '%s' '${TAILNET_IP}'`);
		for (const i of items) writeFileSync(join(secrets, i), 'x\n');
		// As systemd leaves it: a link into a /var/lib/private this user cannot enter.
		if (ran) symlinkSync('private/garage', join(root, 'state-link'));
		// The unit names the config and secret paths, so the installed copy moves with them.
		const here = (t) =>
			t
				.replaceAll(` ${GARAGE_STATE_LINK} ]`, ` ${join(root, 'state-link')} ]`)
				.replaceAll(GARAGE_SECRET_DIR, secrets)
				.replaceAll(GARAGE_DATA_DIRS_FILE, join(root, 'data-dirs.toml'))
				.replaceAll(GARAGE_CONFIG, join(root, 'garage.toml'))
				.replaceAll(GARAGE_UNIT_PATH, join(root, 'garage.service'))
				.replaceAll(GARAGE_SLICE_PATH, join(root, 'garage.slice'));
		writeFileSync(join(root, 'garage.toml'), toml);
		writeFileSync(join(root, 'garage.service'), here(unit));
		writeFileSync(join(root, 'garage.slice'), here(slice));
		const text = here(garage.detect);
		const r = spawnSync('bash', ['--noprofile', '--norc', '-c', text], {
			encoding: 'utf8',
			env: { PATH: `${bin}:/usr/bin:/bin` },
		});
		return r.stdout.split('\n')[0];
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test('#139: the detect fails closed and names the missing vault items for the doctor', () => {
	assert.equal(detectIn({ installed: false }), '', 'absent: no OK');
	const none = detectIn({});
	assert.match(none, /^WHY .*GARAGE_RPC_SECRET GARAGE_ADMIN_TOKEN/);
	assert.match(detectIn({ items: ['GARAGE_RPC_SECRET'] }), /^WHY .*\bGARAGE_ADMIN_TOKEN\b/);
	assert.doesNotMatch(detectIn({ items: ['GARAGE_RPC_SECRET'] }), /GARAGE_RPC_SECRET/);
	assert.equal(
		detectIn({ items: GARAGE_SECRET_ITEMS, active: false }),
		'WHY garage.service is not active'
	);
	assert.equal(detectIn({ items: GARAGE_SECRET_ITEMS }), 'OK');

	const j = judgeTool('garage', garage, { detect: none, login: none });
	assert.equal(j.finding, true);
	assert.match(j.reason, /GARAGE_RPC_SECRET GARAGE_ADMIN_TOKEN absent/);
});

// #221: claw-4, declared 2026-12-06 10:04Z, paged @here from bootcamp at 12:28Z
// for secrets only its apply (18:12Z) delivers.
test('#221: a zone not yet brought up is the floor done, held stopped; current files still judged', () => {
	const awaiting = detectIn({ ran: false, active: false });
	assert.equal(awaiting, 'OK');
	const seen = { detect: awaiting, login: awaiting, version: 'garage v2.5.0 [features: lmdb]' };
	const pinned = lookupPinned(garage.latest.source, { now: NOW });
	const j = judgeTool('garage', garage, seen, pinned);
	assert.equal(j.finding, false, JSON.stringify(j));
	// Its config is still the floor's to keep: drift reads as drift before the apply too.
	assert.match(
		detectIn({ ran: false, active: false, unit: `${GARAGE_UNIT}# old\n` }),
		/^WHY drift: .*garage\.service/
	);
	// One secret delivered and the other not is no plan: the apply writes both.
	assert.equal(detectIn({ ran: false, items: ['GARAGE_RPC_SECRET'], active: false }), 'OK');
	// Where Garage has run, missing secrets are a fault, as before.
	assert.match(
		detectIn({ ran: true, active: false }),
		/^WHY .*GARAGE_RPC_SECRET GARAGE_ADMIN_TOKEN/
	);
});

/**
 * Run the repair's missing-secrets span (from the secret check to its `fi`)
 * with `systemctl` and `sudo` stubbed, no secrets, and the state link present
 * or not. `{ status, calls, stderr }`.
 */
function missingSecretsSpan(ran) {
	const root = mkdtempSync(join(tmpdir(), 'garage-awaiting-'));
	try {
		const lines = GARAGE_REPAIR.split('\n');
		const from = lines.findIndex((l) => l === 'missing=""');
		const to = lines.findIndex(
			(l, i) => i > from && l === 'fi' && lines[i - 1]?.includes('exit 1')
		);
		assert.ok(from > 0 && to > from, 'the repair checks the secrets before it enables anything');
		spawnSync('mkdir', ['-p', join(root, 'secrets')]);
		if (ran) symlinkSync('private/garage', join(root, 'state-link'));
		const text = lines
			.slice(from, to + 1)
			.join('\n')
			.replaceAll(` ${GARAGE_STATE_LINK} ]`, ` ${join(root, 'state-link')} ]`)
			.replaceAll(GARAGE_SECRET_DIR, join(root, 'secrets'));
		const stubs = ['systemctl() { echo "systemctl $*"; return 1; }', 'sudo() { shift; "$@"; }'];
		const r = spawnSync(
			'bash',
			['--noprofile', '--norc', '-c', [...stubs, text, 'echo REACHED-ENABLE'].join('\n')],
			{
				encoding: 'utf8',
			}
		);
		return { status: r.status, calls: r.stdout.trim().split('\n'), stderr: r.stderr };
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test('#221: the repair on a zone not yet brought up succeeds, starts nothing, and says what it awaits', () => {
	const awaiting = missingSecretsSpan(false);
	assert.equal(awaiting.status, 0, awaiting.stderr);
	assert.ok(!awaiting.calls.includes('REACHED-ENABLE'), 'went on to enable and start');
	assert.match(
		awaiting.stderr,
		/held stopped: .*garage-layout --apply delivers vault item\(s\) GARAGE_RPC_SECRET GARAGE_ADMIN_TOKEN/
	);
	const fault = missingSecretsSpan(true);
	assert.equal(fault.status, 1);
	assert.ok(!fault.calls.includes('REACHED-ENABLE'));
	assert.match(
		fault.stderr,
		/NOT started: vault item\(s\) GARAGE_RPC_SECRET GARAGE_ADMIN_TOKEN absent/
	);
});

/**
 * Run the repair's own config-rendering lines in a tmp dir, with a data-dirs
 * file (or none) and a `tailscale` that prints `ip4` (or nothing).
 */
function renderToml(dataDirs, ip4 = TAILNET_IP) {
	const root = mkdtempSync(join(tmpdir(), 'garage-toml-'));
	try {
		const lines = GARAGE_REPAIR.split('\n');
		const from = lines.findIndex((l) => l.startsWith('cat > "$tmp/head"'));
		const to = lines.findIndex((l) => l.includes('> "$tmp/toml"'));
		assert.ok(from > 0 && to > from, 'the repair renders the config from head, data dirs, tail');
		const dd = join(root, 'data-dirs.toml');
		if (dataDirs !== null) writeFileSync(dd, dataDirs);
		const bin = join(root, 'bin');
		spawnSync('mkdir', ['-p', bin]);
		writeFileSync(
			join(bin, 'tailscale'),
			`#!/bin/sh\n[ "$*" = "ip -4" ] && printf '%s' '${ip4}'\n`
		);
		chmodSync(join(bin, 'tailscale'), 0o755);
		const text = [`tmp=${root}`, ...lines.slice(from, to + 1)]
			.join('\n')
			.replaceAll(GARAGE_DATA_DIRS_FILE, dd);
		const r = spawnSync('bash', ['--noprofile', '--norc', '-c', text], {
			encoding: 'utf8',
			env: { PATH: `${bin}:/usr/bin:/bin` },
		});
		let toml = null;
		try {
			toml = readFileSync(join(root, 'toml'), 'utf8');
		} catch (e) {
			if (e?.code !== 'ENOENT') throw e;
		}
		return { status: r.status, stderr: r.stderr, toml };
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

function renderedToml(dataDirs) {
	const r = renderToml(dataDirs);
	assert.equal(r.status, 0, r.stderr);
	return r.toml;
}

test('#141: the config on the node is garageToml() around its data-dirs file, byte for byte', () => {
	assert.equal(renderedToml(null), garageToml(null, TAILNET_IP));
	const dd = 'data_dir = [ { path = "/srv/storage/root/garage", capacity = "200000000000" } ]\n';
	assert.equal(renderedToml(dd), garageToml(dd, TAILNET_IP));
	assert.match(
		garageToml(dd, TAILNET_IP),
		/^metadata_dir = .*\ndata_dir = \[ \{ path = "\/srv\/storage\/root\/garage"/m
	);
	assert.doesNotMatch(garageToml(dd, TAILNET_IP), /\/var\/lib\/garage\/data/);
	// ProtectSystem=strict keeps /srv read-only unless the unit opens it.
	assert.match(GARAGE_UNIT, /^ReadWritePaths=-\/srv\/storage$/m);
});

test('#152: peers dial the node on its tailnet IPv4, and a node without one writes no config', () => {
	// claw-1 advertised its LAN address and its ufw dropped every peer that dialled it.
	const toml = renderedToml(null);
	assert.match(toml, /^rpc_bind_addr = "\[::\]:3901"\nrpc_public_addr = "192\.0\.2\.10:3901"$/m);
	assert.ok(
		toml.indexOf('rpc_public_addr') < toml.indexOf('[s3_api]'),
		'a top-level key, not inside a table'
	);
	for (const bad of ['', '2001:db8::1', 'not running']) {
		const r = renderToml(null, bad);
		assert.equal(r.status, 1, `tailscale printed ${JSON.stringify(bad)}`);
		assert.match(r.stderr, /no tailnet IPv4 on this node/);
		assert.equal(r.toml, null, 'no config written');
	}
});

test('#153: a running daemon whose config or unit is not what this version renders is drift', () => {
	const running = { items: GARAGE_SECRET_ITEMS };
	// claw-1/8/9 as measured: installed before #152, so no rpc_public_addr.
	const pre152 = garageToml(null, TAILNET_IP).replace(/^rpc_public_addr = .*\n/m, '');
	assert.match(
		detectIn({ ...running, toml: pre152 }),
		/^WHY drift: \S+\/garage\.toml not what this version renders$/
	);
	assert.match(
		detectIn({ ...running, unit: GARAGE_UNIT.replace('RestartSec=10', 'RestartSec=5') }),
		/^WHY drift: \S+\/garage\.service not what this version renders$/
	);
	assert.equal(detectIn(running), 'OK', 'what this version renders is not drift');
	const j = judgeTool('garage', garage, { detect: detectIn({ ...running, toml: pre152 }) });
	assert.equal(j.finding, true, 'the floor repairs drift');
});

test("Garage runs in a tier-1 slice of its own, at the resource manager's numbers", () => {
	// Top-level beside hosting.slice, so its weight is weighed against
	// user.slice, where CI runs; inside system.slice it would only outrank
	// other system services.
	assert.match(GARAGE_UNIT, new RegExp(`^Slice=${GARAGE_RESOURCES.slice}$`, 'm'));
	assert.ok(!GARAGE_RESOURCES.slice.includes('-'), 'a dash would nest it under another slice');
	assert.match(GARAGE_SLICE_UNIT, new RegExp(`^CPUWeight=${TIER1_CPU_WEIGHT}$`, 'm'));
	assert.match(GARAGE_SLICE_UNIT, new RegExp(`^IOWeight=${TIER1_IO_WEIGHT}$`, 'm'));
	for (const text of [GARAGE_SLICE_UNIT, GARAGE_UNIT])
		assert.match(text, new RegExp(`^MemoryMin=${GARAGE_RESOURCES.memoryMinMb}M$`, 'm'));
	assert.match(GARAGE_SLICE_UNIT, new RegExp(`^MemoryMax=${GARAGE_RESOURCES.memoryMaxMb}M$`, 'm'));
	assert.ok(GARAGE_RESOURCES.memoryMinMb < GARAGE_RESOURCES.memoryMaxMb);
});

test('a slice that is not what this version renders is drift, and the repair installs it', () => {
	assert.match(
		detectIn({
			items: GARAGE_SECRET_ITEMS,
			slice: GARAGE_SLICE_UNIT.replace('MemoryMin', 'MemoryLow'),
		}),
		/^WHY drift: .*garage\.slice/
	);
	assert.match(garage.repair, new RegExp(`install -D -m 0644 "\\$tmp/slice" ${GARAGE_SLICE_PATH}`));
});

/**
 * Run the repair's install-and-start span with `sudo` and `systemctl` stubbed
 * to record their calls, against installed files that differ from what this
 * version renders only where `differ` says. The calls, one per line.
 */
function installCalls(differ) {
	const root = mkdtempSync(join(tmpdir(), 'garage-install-'));
	try {
		const lines = GARAGE_REPAIR.split('\n');
		const from = lines.findIndex((l) => l.startsWith('if ! cmp -s "$tmp/toml"'));
		const to = lines.findIndex((l) => l.includes('set-property --runtime'));
		assert.ok(from > 0 && to > from, 'the repair installs, then starts, then sets the slice');
		const rendered = { toml: 'toml', unit: GARAGE_UNIT, slice: GARAGE_SLICE_UNIT };
		const installed = { toml: GARAGE_CONFIG, unit: GARAGE_UNIT_PATH, slice: GARAGE_SLICE_PATH };
		let text = lines.slice(from, to + 1).join('\n');
		for (const [k, path] of Object.entries(installed)) {
			writeFileSync(join(root, k), rendered[k]);
			writeFileSync(
				join(root, `installed-${k}`),
				differ.includes(k) ? `${rendered[k]}old` : rendered[k]
			);
			text = text.replaceAll(path, join(root, `installed-${k}`));
		}
		spawnSync('mkdir', ['-p', join(root, 'secrets')]);
		for (const item of GARAGE_SECRET_ITEMS) writeFileSync(join(root, 'secrets', item), 'x');
		text = text.replaceAll(GARAGE_SECRET_DIR, join(root, 'secrets'));
		const stubs = [
			`tmp=${root}`,
			'changed=0',
			'sudo() { shift; case "$1 $2" in "install -D") cp "$5" "$6";; "install -d") ;; *) "$@";; esac; }',
			'systemctl() { echo "systemctl $*"; }',
		];
		const r = spawnSync('bash', ['--noprofile', '--norc', '-c', [...stubs, text].join('\n')], {
			encoding: 'utf8',
		});
		assert.equal(r.status, 0, r.stderr);
		return r.stdout.trim().split('\n');
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

test('a slice-only change is set on the live slice, and Garage is not restarted', () => {
	const props = `CPUWeight=${TIER1_CPU_WEIGHT} IOWeight=${TIER1_IO_WEIGHT} MemoryMin=${GARAGE_RESOURCES.memoryMinMb}M MemoryMax=${GARAGE_RESOURCES.memoryMaxMb}M`;
	const slice = installCalls(['slice']);
	assert.ok(slice.includes('systemctl start garage.service'), slice.join('\n'));
	assert.ok(!slice.some((c) => c.includes('restart')), 'a slice change restarts nothing');
	assert.ok(slice.includes(`systemctl set-property --runtime ${GARAGE_RESOURCES.slice} ${props}`));

	const unit = installCalls(['unit']);
	assert.ok(unit.includes('systemctl restart garage.service'), 'a unit change still restarts');
	assert.ok(!unit.some((c) => c.includes('set-property')));

	const none = installCalls([]);
	assert.ok(none.includes('systemctl start garage.service'));
	assert.ok(!none.some((c) => c.includes('restart') || c.includes('set-property')));
});
