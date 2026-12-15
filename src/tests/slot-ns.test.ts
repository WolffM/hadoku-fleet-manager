import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { mintEphemeralRunner } from '../runners/ephemeral-exec-jit.js';
import { buildSpawnPlan, buildWarmSpawnPlan } from '../runners/ephemeral-mint.js';
import { JIT_UNIT_MAX_SEC } from '../runners/ephemeral-slice.js';
import { SLOT_NS_HELPER } from '../lib/node-users.js';
import {
	slotNsAssignment,
	slotNsName,
	slotNsProvisioned,
	slotNsRefusal,
	slotNsScript,
} from '../runners/slot-ns.js';
import { GOOD_JITCONFIG } from './helpers/fleet-fakes.js';

const SLOT = '/home/ci/.hadoku/jit/slot2';

test('#206: only a real slot has a name the helper accepts', () => {
	assert.equal(slotNsName(SLOT), 'jit/slot2');
	assert.equal(slotNsName('/home/ci/.hadoku/jit/slot11'), 'jit/slot11');
	assert.equal(slotNsName('/home/ci/.hadoku/warm/listener'), 'warm/listener');
	for (const bad of [
		'/home/ci/.hadoku/jit/payload',
		'/home/ci/.hadoku/jit/slot100',
		'/home/ci/.hadoku/jit/slot2/..',
		'/home/ci/.hadoku/warm',
		'/home/ci/.hadoku/jit/slotx',
	]) {
		assert.equal(slotNsName(bad), null, bad);
		assert.equal(slotNsScript(bad, 'true'), null, bad);
	}
});

test('#206: the provision answer is one line, and an absent one is not a yes', () => {
	assert.equal(slotNsProvisioned('SLOT-NS-OK /opt/fleet-cargo-home\nSLOT-READY x 2.336.0'), true);
	assert.equal(slotNsProvisioned('SLOT-READY x 2.336.0'), false);
	assert.equal(slotNsProvisioned(null), false);
	// A refusal that happens to quote the marker mid-line is still a refusal.
	const refused = 'SLOT-NS-UNAVAILABLE sudo: a password is required\nSLOT-READY x 2.336.0';
	assert.equal(slotNsProvisioned(refused), false);
	assert.equal(slotNsRefusal(refused), 'sudo: a password is required');
	assert.equal(slotNsRefusal('SLOT-READY x'), 'the provision step did not say');
	assert.equal(slotNsAssignment(true), ' SLOT_NS=1');
	assert.equal(slotNsAssignment(false), '');
	assert.equal(slotNsAssignment(undefined), '');
});

/**
 * Runs the generated script for real, with a stand-in for sudo that does what
 * the helper's caller-visible contract is: take the six words before the
 * command, then exec the command. Everything the script itself is responsible
 * for (the saved environment, the core-limit words, one pid) is then observed,
 * not read off the string.
 */
test('#206: the runner starts with the unit environment, in the unit pid, after the helper', () => {
	const dir = mkdtempSync(join(tmpdir(), 'slot-ns-'));
	try {
		const slot = join(dir, '.hadoku', 'jit', 'slot0');
		const bin = join(dir, 'bin');
		mkdirSync(slot, { recursive: true });
		mkdirSync(bin);
		const seen = join(dir, 'sudo-argv');
		writeFileSync(
			join(bin, 'sudo'),
			`#!/bin/sh\nprintf '%s\\n' "$1" "$2" "$3" "$4" "$5" "$6" >${seen}\nenv >${seen}.env\nshift 6\nexec "$@"\n`,
			{ mode: 0o755 }
		);
		const out = join(dir, 'out');
		const script = slotNsScript(slot, `env >${out}.env; echo $$ >${out}.pid; exec true`);
		assert.ok(script);
		const env = {
			PATH: `${bin}:/usr/bin:/bin`,
			HOME: dir,
			PLAIN: 'value',
			QUOTED: `it's "two words" $HOME \`x\``,
			MULTILINE: 'first\nsecond',
			ACTIONS_RUNNER_HOOK_JOB_COMPLETED: '/x/job-metrics.sh',
		};
		const r = spawnSync('/bin/sh', ['-c', `echo $$ >${out}.shpid; ${script}`], {
			env,
			encoding: 'utf8',
		});
		assert.equal(r.status, 0, r.stderr);

		const [n, helper, name, soft, hard, dashes] = readFileSync(seen, 'utf8').trim().split('\n');
		assert.deepEqual([n, helper, name, dashes], ['-n', SLOT_NS_HELPER, 'jit/slot0', '--']);
		assert.match(soft, /^(unlimited|\d+)$/, 'the soft core limit, as /proc prints it');
		assert.match(hard, /^(unlimited|\d+)$/, 'the hard core limit, as /proc prints it');

		// What the runner would see: every variable the unit had, byte for byte.
		const after = readFileSync(`${out}.env`, 'utf8');
		for (const [k, v] of Object.entries(env)) {
			assert.ok(after.includes(`${k}=${v}\n`), `${k} did not survive: ${after}`);
		}
		assert.equal(
			readFileSync(`${out}.pid`, 'utf8'),
			readFileSync(`${out}.shpid`, 'utf8'),
			'every step is an exec: the runner has the pid the unit started with'
		);
		assert.equal(existsSync(join(slot, '.unit-env')), false, 'the saved environment is deleted');
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test('#206: a JIT plan goes through the helper only when told the slot was provisioned for it', () => {
	const base = { unit: 'jit-claw-8-x-j1-r1-1', slot: SLOT, jitConfig: 'CFG', memoryMaxMb: 3000 };
	const plain = buildSpawnPlan({ ...base, ttlSeconds: JIT_UNIT_MAX_SEC });
	const off = buildSpawnPlan({ ...base, ttlSeconds: JIT_UNIT_MAX_SEC, sharedCargoHome: false });
	assert.deepEqual(off.argv, plain.argv, 'off is the plan it always was');
	assert.ok(!plain.argv.join(' ').includes('sudo'));

	const ns = buildSpawnPlan({ ...base, ttlSeconds: JIT_UNIT_MAX_SEC, sharedCargoHome: true });
	// Still the same user unit, with the same containment: only the command differs.
	assert.deepEqual(ns.argv.slice(0, -1), plain.argv.slice(0, -1));
	const cmd = ns.argv.at(-1) ?? '';
	assert.ok(cmd.includes(`exec sudo -n ${SLOT_NS_HELPER} jit/slot2 "$1" "$2" -- /usr/bin/env -i `));
	// The listener's own script is unchanged and runs after the drop.
	assert.ok(cmd.includes('export ACTIONS_RUNNER_INPUT_JITCONFIG; rm -f'));
	assert.match(cmd, /Runner\.Listener run'$/);
	assert.ok(!ns.argv.some((a) => a.includes('CFG')), 'the jitconfig is still not in argv');
	assert.equal(ns.configPath, plain.configPath);

	// A slot the helper would refuse cannot have been provisioned for it.
	const odd = buildSpawnPlan({
		...base,
		slot: '/srv/runner',
		ttlSeconds: JIT_UNIT_MAX_SEC,
		sharedCargoHome: true,
	});
	assert.ok(!(odd.argv.at(-1) ?? '').includes('sudo'));
});

test('#206: a warm plan does the same, and is the bare listener otherwise', () => {
	const slot = '/home/ci/.hadoku/warm/listener';
	const plain = buildWarmSpawnPlan({ unit: 'warm-claw-8', slot, memoryMaxMb: 3000 });
	assert.deepEqual(plain.argv.slice(-2), [`${slot}/bin/Runner.Listener`, 'run']);
	const ns = buildWarmSpawnPlan({
		unit: 'warm-claw-8',
		slot,
		memoryMaxMb: 3000,
		sharedCargoHome: true,
	});
	assert.deepEqual(ns.argv.slice(0, -3), plain.argv.slice(0, -2));
	assert.deepEqual(ns.argv.slice(-3, -1), ['/bin/sh', '-c']);
	assert.ok((ns.argv.at(-1) ?? '').includes(`sudo -n ${SLOT_NS_HELPER} warm/listener `));
	assert.match(
		ns.argv.at(-1) ?? '',
		/exec \/home\/ci\/\.hadoku\/warm\/listener\/bin\/Runner\.Listener run'$/
	);
});

const REQ = {
	node: 'claw-8',
	repo: 'WolffM/hadoku-rally',
	runnerName: 'jit-claw-8-hadoku-rally-j1-r1-1787797008',
	labels: ['hadoku-builder'],
	slotIndex: 2,
	homeDir: '/home/ci',
	memoryMaxMb: 3000,
	ttlSeconds: 900,
};

/** A node whose provision step answers `prov`, recording what it was asked and what was spawned. */
function node(prov: string) {
	const seen = { provision: '', spawn: '' };
	const sh = async (_n: string, cmd: string) => {
		if (cmd.includes('CFG-OK')) return 'CFG-OK';
		if (cmd.includes('jit-provision')) {
			seen.provision = cmd;
			return prov;
		}
		seen.spawn = cmd;
		return 'Running as unit: x.service';
	};
	const gh = {
		write: async () => ({ ok: true, status: 201, body: { encoded_jit_config: GOOD_JITCONFIG } }),
		get: async () => ({ runners: [] }),
	};
	return { seen, sh, gh };
}
const READY = 'SLOT-READY /home/ci/.hadoku/jit/slot2 2.336.0';

test('#206: a mint asks only when the node is declared, and wraps only when the node answered', async () => {
	// Not declared: the provision is not asked, whatever it would have said.
	const undeclared = node(`SLOT-NS-OK /opt/fleet-cargo-home\n${READY}`);
	assert.equal((await mintEphemeralRunner(REQ, 't', undeclared.gh, undeclared.sh)).ok, true);
	assert.ok(!/^SLOT=2 RESET=1.* SLOT_NS=1 bash -c/.test(undeclared.seen.provision));
	assert.ok(!undeclared.seen.spawn.includes('sudo'));

	// Declared and live: asked, and the unit goes through the helper.
	const live = node(`SLOT-NS-OK /opt/fleet-cargo-home\n${READY}`);
	const req = { ...REQ, sharedCargoHome: true };
	assert.equal((await mintEphemeralRunner(req, 't', live.gh, live.sh)).ok, true);
	assert.match(live.seen.provision, /^SLOT=2 RESET=1.* SLOT_NS=1 bash -c/);
	assert.ok(live.seen.spawn.includes(`sudo -n ${SLOT_NS_HELPER} jit/slot2`));

	// Declared, but the node has no grant: its .env kept the slot's own path,
	// so the unit must start plain. The job still runs.
	const refused = node(`SLOT-NS-UNAVAILABLE sudo: a password is required\n${READY}`);
	assert.equal((await mintEphemeralRunner(req, 't', refused.gh, refused.sh)).ok, true);
	assert.ok(!refused.seen.spawn.includes('sudo'));
});
