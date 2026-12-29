/**
 * service-host's workload proof (scripts/prove-service-host.mjs,
 * lib/service-host-rehearsal.mjs), EXECUTED.
 *
 * Two halves. The node half runs for real where it can without a node: the
 * app is started and asked over HTTP, the tunnel-rule edit is run with awk on
 * a config rendered by service-tunnels.mjs itself, and every script the
 * rehearsal sends is parsed by bash. The orchestration half runs the real CLI
 * against an ssh shim that answers each script by its end marker, the shape
 * bootcamp-fixtures uses: what it records, when it skips, and that a teardown
 * which leaves anything behind fails the proof whatever came before.
 *
 * The node half was also run on claw-1 on 2026-12-11 (no pm2 there): the
 * door's deploy stopped at the pm2 unit, the teardown left no user, group,
 * unit, slice, home or file, and runners.slice's MemoryHigh was back to
 * infinity.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

import {
	beside,
	appJs,
	REHEARSAL_HOSTNAME,
	REHEARSAL_PORT,
	REHEARSAL_REPLY,
	TUNNEL_RULE_AWK,
	evidenceLine,
	forgetUserScript,
	judgeRehearsal,
	parseRehearsal,
	preflightProblem,
	preflightScript,
	rehearsalScript,
	rehearsalSpec,
} from './lib/service-host-rehearsal.mjs';
import { REHEARSAL_TENANT_USER } from './lib/tenant-registry.mjs';
import { renderConfig } from './lib/service-tunnels.mjs';
import { capability } from '../dist/lib/capability-registry.js';
import { workloadGatedCapabilities } from '../dist/lib/workload-gate.js';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'prove-service-host.mjs');
const NODE = 'fixture-svc-1.invalid';
const spec = rehearsalSpec();

/** Everything a pass prints, as the rehearsal script would on a node that serves. */
const PASSING = {
	unit: 'active',
	started: 'yes',
	saved: 'yes',
	served: 'yes',
	listenerUser: spec.user,
	listenerInSlice: 'yes',
	restarted: 'yes',
	resurrected: 'yes',
	tunnel: 'aaaa-bbbb',
	route: `http://127.0.0.1:${REHEARSAL_PORT}`,
};
const kvText = (kv) =>
	`${Object.entries(kv)
		.map(([k, v]) => `${k}=${v}`)
		.join('\n')}\nREHEARSAL-END\n`;

test('the rehearsal tenant is a pm2 service derived like a real one, with a cache home and no ingress', () => {
	assert.equal(spec.user, 'svccanary-svc');
	assert.equal(spec.user, REHEARSAL_TENANT_USER, 'node-users reads the same name');
	assert.equal(spec.service, 'pm2-svccanary-svc.service');
	assert.equal(spec.slice, 'hosting-svccanary.slice');
	assert.equal(spec.homeIsCache, true, 'the teardown deletes its home');
	assert.equal(spec.ingress, 'none', 'nothing opens a port to it');
	assert.equal(spec.port, REHEARSAL_PORT);
});

test('its slice is one level under the parent, where hostingSliceCgroup looks', () => {
	assert.doesNotMatch(spec.app, /-/, 'systemd nests a hyphenated slice name one level deeper');
	assert.match(
		rehearsalScript(spec),
		/^cd \/$/m,
		'the app never starts in a home ProtectHome hides'
	);
});

test('service-host is workload-gated by its nodeProof, in shadow, and its evidence line matches', () => {
	const cap = capability('service-host');
	assert.equal(cap.jobProof, undefined, 'one proof per capability');
	assert.equal(cap.nodeProof.script, 'prove-service-host.mjs');
	assert.equal(cap.nodeProof.budget.shadow, true);
	assert.ok(workloadGatedCapabilities().includes('service-host'));
	assert.match(evidenceLine('claw-11', 'aaaa-bbbb', 31), new RegExp(cap.nodeProof.evidence, 'i'));
});

test('every script the rehearsal sends parses as bash', () => {
	for (const script of [preflightScript(), rehearsalScript(spec), forgetUserScript(spec)]) {
		const r = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' });
		assert.equal(r.status, 0, r.stderr);
	}
});

/** A free loopback port, released before it is returned. */
const freePort = () =>
	new Promise((res) => {
		const s = createServer().listen(0, '127.0.0.1', () => {
			const { port } = s.address();
			s.close(() => res(port));
		});
	});

test('the app the tenant runs answers its reply on loopback', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'svccanary-app-'));
	const port = await freePort();
	writeFileSync(join(dir, 'server.js'), appJs(port));
	const child = spawn(process.execPath, [join(dir, 'server.js')], { stdio: 'ignore' });
	try {
		let body = null;
		for (let i = 0; i < 50 && body === null; i++) {
			try {
				body = await (await fetch(`http://127.0.0.1:${port}/`)).text();
			} catch {
				await new Promise((r) => setTimeout(r, 100));
			}
		}
		assert.equal(body, `${REHEARSAL_REPLY}\n`);
	} finally {
		child.kill();
		rmSync(dir, { recursive: true, force: true });
	}
});

test('the tunnel edit adds exactly the rule service-tunnels would render for the rehearsal, before the others', () => {
	const id = '11111111-2222-3333-4444-555555555555';
	const live = [{ id: 'pygmalion', hostname: 'pygmalion.hadoku.me', port: '3010' }];
	const canary = { id: 'svccanary', hostname: REHEARSAL_HOSTNAME, port: String(REHEARSAL_PORT) };
	const edited = execFileSync(
		'awk',
		['-v', `h=${REHEARSAL_HOSTNAME}`, '-v', `p=${REHEARSAL_PORT}`, TUNNEL_RULE_AWK],
		{ input: renderConfig(id, live), encoding: 'utf8' }
	);
	assert.equal(edited, renderConfig(id, [canary, ...live]));
});

test('judgeRehearsal: a full pass is no finding, and each step a placement needs is its own', () => {
	assert.deepEqual(judgeRehearsal(spec, parseRehearsal(kvText(PASSING))), []);
	const cases = {
		unit: ['failed', /pm2 unit .* is failed/],
		started: ['no', /could not start the app/],
		saved: ['no', /could not save its dump/],
		served: ['no', /never answered/],
		listenerUser: ['root', /runs as root/],
		listenerInSlice: ['no', /not in hosting-svccanary\.slice/],
		restarted: ['no', /did not restart/],
		resurrected: ['no', /did not come back from its dump/],
		tunnel: ['', /no tunnel ID/],
		route: ['', /routes svccanary\.invalid to nothing/],
	};
	for (const [key, [value, want]] of Object.entries(cases)) {
		const f = judgeRehearsal(spec, parseRehearsal(kvText({ ...PASSING, [key]: value })));
		assert.equal(f.length, 1, `${key}=${value}: ${f.join('; ')}`);
		assert.match(f[0], want);
	}
	assert.match(
		judgeRehearsal(spec, parseRehearsal('unit=active\n'))[0],
		/did not run to its end/,
		'a cut-off answer is never read as the parts it got to'
	);
});

/**
 * A fixture: a manifest with the node and the controller, an empty state dir,
 * and an ssh shim answering each script the CLI sends by its end marker.
 * `answers` overrides one answer; `calls` lists which scripts arrived.
 */
function fixture({
	rehearsal = kvText(PASSING),
	leftovers = '',
	preflight = 'portBusy=0\nslices=0\nparentMb=0\nfreeMb=9000',
	hosting = null,
} = {}) {
	const root = mkdtempSync(join(tmpdir(), 'fleet-prove-svc-'));
	const manifestDir = join(root, 'manifests');
	const stateDir = join(root, 'state');
	const bin = join(root, 'bin');
	for (const d of [manifestDir, stateDir, bin]) mkdirSync(d, { recursive: true });
	writeFileSync(
		join(manifestDir, 'fleet-runner-manifest.json'),
		JSON.stringify({
			toolchain: { capabilities: [] },
			machines: {
				[NODE]: {
					role: 'claw',
					labels: [],
					maxConcurrent: 2,
					minFreeMb: 1024,
					cores: 4,
					ramGb: 16,
				},
				hokon: {
					role: 'backstop',
					labels: [],
					maxConcurrent: 2,
					minFreeMb: 1024,
					lan: { ip: '192.0.2.1' },
				},
			},
		})
	);
	if (hosting) writeFileSync(join(stateDir, 'fleet-hosting.json'), JSON.stringify(hosting));
	const calls = join(root, 'calls.log');
	const sent = join(root, 'sent.log');
	const answer = (marker, text) => {
		const f = join(root, `${marker}.out`);
		writeFileSync(f, `${text}\n${marker}\n`);
		return `  *"echo ${marker}"*) echo ${marker} >>${JSON.stringify(calls)}; cat ${JSON.stringify(f)} ;;`;
	};
	const rehearsalFile = join(root, 'REHEARSAL.out');
	writeFileSync(rehearsalFile, rehearsal);
	writeFileSync(
		join(bin, 'ssh'),
		[
			'#!/bin/sh',
			'script="$(cat)"',
			`printf '%s\\n' "$script" >>${JSON.stringify(sent)}`,
			'case "$script" in',
			answer('PREFLIGHT-END', preflight),
			`  *"echo REHEARSAL-END"*) echo REHEARSAL-END >>${JSON.stringify(calls)}; cat ${JSON.stringify(rehearsalFile)} ;;`,
			answer('HOSTING-DEPLOYED', ''),
			answer('HOSTING-REMOVED', ''),
			answer('FORGET-END', ''),
			answer('LEFTOVERS-END', leftovers),
			'  *) echo "unexpected script" >&2; exit 3 ;;',
			'esac',
			'',
		].join('\n')
	);
	chmodSync(join(bin, 'ssh'), 0o755);
	return {
		stateDir,
		sent: () => readFileSync(sent, 'utf8'),
		calls: () => readFileSync(calls, 'utf8').trim().split('\n'),
		run: (args = []) => {
			const r = spawnSync(process.execPath, [SCRIPT, '--node', NODE, '--json', ...args], {
				encoding: 'utf8',
				env: {
					...process.env,
					FLEET_MANIFEST_DIR: manifestDir,
					HADOKU_STATE_DIR: stateDir,
					PATH: `${bin}:${process.env.PATH}`,
				},
			});
			return { status: r.status, doc: JSON.parse(r.stdout), stderr: r.stderr };
		},
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

test('a rehearsal that serves and leaves nothing passes, prints its evidence and records $proof', () => {
	const fx = fixture();
	try {
		const { status, doc } = fx.run();
		assert.equal(status, 0, JSON.stringify(doc.findings));
		assert.equal(doc.verdict, 'pass');
		assert.match(
			doc.evidence[0],
			/^SERVICE-HOST-CANARY ok host=fixture-svc-1\.invalid tunnel=aaaa-bbbb /
		);
		assert.equal(doc.proofRecord.verdict, 'pass');
		assert.equal(doc.proofRecord.capability, 'service-host');
		assert.deepEqual(fx.calls(), [
			'PREFLIGHT-END',
			'HOSTING-DEPLOYED',
			'REHEARSAL-END',
			'HOSTING-REMOVED',
			'FORGET-END',
			'LEFTOVERS-END',
		]);
		const recorded = readFileSync(join(fx.stateDir, 'proof.json'), 'utf8');
		assert.match(recorded, /"service-host"/);
	} finally {
		fx.cleanup();
	}
});

test('a teardown that leaves anything behind fails the proof, after a rehearsal that passed', () => {
	const fx = fixture({
		leftovers: 'LEFT unit file /etc/systemd/system/pm2-svccanary-svc.service',
	});
	try {
		const { status, doc } = fx.run(['--no-record']);
		assert.equal(status, 1);
		assert.equal(doc.verdict, 'fail');
		assert.deepEqual(doc.evidence, []);
		assert.ok(doc.findings.some((f) => /teardown left unit file/.test(f.message)));
	} finally {
		fx.cleanup();
	}
});

test('a failed step is a fail, and the teardown still runs', () => {
	const fx = fixture({ rehearsal: kvText({ ...PASSING, resurrected: 'no' }) });
	try {
		const { doc } = fx.run(['--no-record']);
		assert.equal(doc.verdict, 'fail');
		assert.ok(doc.findings.some((f) => /did not come back from its dump/.test(f.message)));
		assert.ok(fx.calls().includes('HOSTING-REMOVED') && fx.calls().includes('LEFTOVERS-END'));
	} finally {
		fx.cleanup();
	}
});

test('a taken port is inconclusive and places nothing; an unrecorded slice cgroup is a skip', () => {
	const busy = fixture({ preflight: 'portBusy=1\nslices=0' });
	try {
		const { status, doc } = busy.run();
		assert.equal(status, 1);
		assert.equal(doc.verdict, 'inconclusive');
		assert.deepEqual(busy.calls(), ['PREFLIGHT-END'], 'nothing placed');
	} finally {
		busy.cleanup();
	}
	const sliced = fixture({ preflight: 'portBusy=0\nslices=1' });
	try {
		const { status, doc } = sliced.run();
		assert.equal(status, 0);
		assert.equal(doc.verdict, 'skipped');
		assert.match(doc.proofSkipped, /hosting slice cgroup that no record names/);
		assert.deepEqual(sliced.calls(), ['PREFLIGHT-END']);
	} finally {
		sliced.cleanup();
	}
});

test('beside live tenants it runs at the sum they already hold, and its teardown leaves the parent slice', () => {
	const slice = (tenant, memoryMb, port) => ({
		tenant,
		memoryMb,
		cores: 1,
		port,
		since: new Date().toISOString(),
		reason: 'x',
		by: 'test',
	});
	const hosting = {
		nodes: { [NODE]: [slice('one', 1024, 3010), slice('two', 512, 3011)] },
	};
	const fx = fixture({
		hosting,
		preflight: 'portBusy=0\nslices=2\nparentMb=1536\nfreeMb=9000',
	});
	try {
		const { status, doc } = fx.run(['--no-record']);
		assert.equal(status, 0, JSON.stringify(doc.findings));
		assert.equal(doc.verdict, 'pass');
		const sent = fx.sent();
		assert.match(sent, /NODE_MB='?1536'?/, "the parent keeps the tenants' own sum");
		assert.doesNotMatch(sent, /NODE_MB='?(256|1792)'?/);
		assert.doesNotMatch(sent, /MemoryHigh=infinity/, "CI's headroom is not reset");
		assert.doesNotMatch(sent, /systemctl stop "\$SLICE" "\$PARENT"/, 'the parent is not stopped');
	} finally {
		fx.cleanup();
	}
	const drifted = fixture({
		hosting,
		preflight: 'portBusy=0\nslices=2\nparentMb=1024\nfreeMb=9000',
	});
	try {
		const { doc } = drifted.run();
		assert.equal(doc.verdict, 'inconclusive');
		assert.match(doc.proofInconclusive, /protects 1024 MiB and its records say 1536/);
		assert.deepEqual(drifted.calls(), ['PREFLIGHT-END'], 'nothing placed');
	} finally {
		drifted.cleanup();
	}
});

test('beside and preflightProblem: an empty node, a whole-box host, and no memory to spare', () => {
	assert.deepEqual(beside([], 0), { shared: true, othersMb: 0, nodeMb: 256 });
	assert.deepEqual(beside([{ mode: 'whole', tenant: 'w', memoryMb: 8192 }], 0), {
		shared: false,
		othersMb: 8192,
		nodeMb: 8192,
	});
	const pre = (kv) => ({
		complete: true,
		kv: { portBusy: '0', slices: '0', freeMb: '9000', ...kv },
	});
	assert.equal(preflightProblem('n', pre({}), [], 0), null);
	assert.match(preflightProblem('n', pre({ freeMb: '300' }), [], 0).why, /300 MiB available/);
	assert.match(preflightProblem('n', pre({ freeMb: '' }), [], 0).why, /unknown MiB available/);
	assert.match(preflightProblem('n', { complete: false, kv: {} }, [], 0).why, /did not answer/);
});
