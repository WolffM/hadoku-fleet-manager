import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostname } from 'node:os';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tempDir } from './tmpdir.js';
import { probeNode, probeFleet, parseProbe, PROBE_CMD } from '../lib/node-probe.js';

test('probe parsing: an idle node reports 0 workers, not an unreadable box', () => {
	// This test used to declare its own `parse` and assert against that copy, so
	// it passed no matter what parseProbe did — deleting the real parser outright
	// would not have failed it, while its name claimed to pin the regression
	// below. It drives the real one now.
	const idle = parseProbe('0 8 0 ');
	assert.equal(idle?.workers, 0, 'idle box must read as 0 workers');
	assert.equal(idle?.cores, 8, 'of 8 cores');
	const busy = parseProbe('3 8 0 ');
	assert.equal(busy?.workers, 3);
	assert.equal(busy?.cores, 8);
	// The old buggy output — must still be rejected rather than silently misread.
	assert.equal(parseProbe('0\n0 8'), null, 'the double-zero form is garbage');
	assert.equal(parseProbe(''), null);
});

// ── probing THIS node ────────────────────────────────────────────────────

test('probeNode: the local host is probed WITHOUT ssh', async () => {
	// Regression for a silent, months-long capacity loss. mgmt-api runs on hokon,
	// and hokon refuses ssh to itself (sshd is not on loopback), so probeNode
	// returned null for its own host on every tick, and an unreachable node
	// contributes nothing: hokon's slots never counted once.
	//
	// Asserting a real result here rather than mocking execFile is the point —
	// the bug was that the ssh path cannot work for the local host, and only
	// actually running it proves the local path does.
	const me = await probeNode(hostname());
	assert.notEqual(me, null, 'probing our own hostname must not fail');
	assert.ok((me?.cores ?? 0) > 0, `cores should be positive, got ${me?.cores}`);
	assert.ok((me?.workers ?? -1) >= 0, 'worker count must be a non-negative number');
});

test('probe parses the tagged OS field and still finds the repo list after it', () => {
	const p = parseProbe('2 8 0 g=1 o=13.6,6.12.94+deb13-amd64 WolffM/a,WolffM/b,');
	assert.deepEqual(p?.os, { release: '13.6', kernel: '6.12.94+deb13-amd64' });
	assert.equal(p?.githubDns, true);
	assert.deepEqual(
		[...(p?.busyRepos ?? [])],
		[
			['WolffM/a', 1],
			['WolffM/b', 1],
		]
	);
	assert.deepEqual(parseProbe('0 8 0 g=1 o=-,6.12.94')?.os, {
		release: null,
		kernel: '6.12.94',
	});
	assert.equal(parseProbe('0 8 0 g=1 ')?.os, undefined, 'absent claims nothing');
});

test('probe runs here and reports this host’s real OS', async () => {
	const me = await probeNode(hostname());
	assert.match(me?.os?.release ?? '', /^\d+(\.\d+)*$|^[a-z]+\/sid$/, `got ${me?.os?.release}`);
	assert.ok(me?.os?.kernel, 'uname -r is always readable');
});

test('probe counts SPAWNED workers only, never a process merely named Runner.Worker', () => {
	// 2026-10-25: claw-6 read `busy 7 / 2` holding two real jobs. The extra five
	// were ci-throttle.test.mjs fixtures — bash copied to `Runner.Worker` — from
	// this repo's own suite running on the node, and the dispatcher charged them
	// as standing work and refused the node as at capacity. A stub `pgrep` makes
	// the census deterministic: one real job, one fixture.
	const bin = tempDir('probe-pgrep-');
	writeFileSync(
		join(bin, 'pgrep'),
		'#!/bin/sh\n' +
			'echo "101 /home/u/.hadoku/jit/slot0/bin.2.338.0/Runner.Worker spawnclient 149 152"\n' +
			'echo "102 /tmp/ci-throttle-1-node-x/Runner.Worker -c sleep 60"\n'
	);
	chmodSync(join(bin, 'pgrep'), 0o755);
	const out = execFileSync('bash', ['-c', PROBE_CMD], {
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
		encoding: 'utf8',
	});
	assert.equal(parseProbe(out)?.workers, 1);
});

test('probe attributes a JIT worker AND a standing one to their repos: .runner spells the key two ways', () => {
	// config.sh writes `gitHubUrl`; a JIT runner writes `GitHubUrl`, compact.
	// Matching only the first attributed no JIT worker on the all-JIT fleet
	// (2026-11-02), so busyRepos was null on every busy node.
	const root = tempDir('probe-runner-');
	const jit = join(root, 'jit', 'slot0');
	const standing = join(root, 'actions-runner');
	mkdirSync(jit, { recursive: true });
	mkdirSync(standing, { recursive: true });
	writeFileSync(
		join(jit, '.runner'),
		'{"AgentId":"1","Ephemeral":"True","GitHubUrl":"https://github.com/WolffM/hadoku-cardtable","UseV2Flow":"true"}'
	);
	writeFileSync(
		join(standing, '.runner'),
		'{\n  "agentId": 2,\n  "gitHubUrl": "https://github.com/WolffM/hadoku_site"\n}\n'
	);
	const bin = tempDir('probe-pgrep-');
	writeFileSync(
		join(bin, 'pgrep'),
		'#!/bin/sh\n' +
			`echo "101 ${jit}/bin.2.338.0/Runner.Worker spawnclient 149 152"\n` +
			`echo "102 ${standing}/bin.2.338.0/Runner.Worker spawnclient 150 153"\n`
	);
	chmodSync(join(bin, 'pgrep'), 0o755);
	const out = execFileSync('bash', ['-c', PROBE_CMD], {
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
		encoding: 'utf8',
	});
	assert.deepEqual(
		[...(parseProbe(out)?.busyRepos ?? new Map())],
		[
			['WolffM/hadoku-cardtable', 1],
			['WolffM/hadoku_site', 1],
		]
	);
});

test('probe: a busy worker whose .runner cannot be read leaves busyRepos UNKNOWN, never empty', () => {
	const bin = tempDir('probe-pgrep-');
	writeFileSync(
		join(bin, 'pgrep'),
		`#!/bin/sh\necho "101 ${tempDir('probe-norunner-')}/bin.2.338.0/Runner.Worker spawnclient 149 152"\n`
	);
	chmodSync(join(bin, 'pgrep'), 0o755);
	const out = execFileSync('bash', ['-c', PROBE_CMD], {
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
		encoding: 'utf8',
	});
	const probe = parseProbe(out);
	assert.equal(probe?.workers, 1);
	assert.equal(probe?.busyRepos, null);
});

test('probeFleet: the local host reports reachable, not down', async () => {
	// The dashboard consequence of the same bug: hokon rendered red "unreachable"
	// on a node that was up and serving CI.
	const out = await probeFleet([hostname()], {});
	assert.equal(out.get(hostname())?.reachable, true);
});

// --- probe field ORDER ------------------------------------------------------
//
// The repo field is VARIABLE LENGTH and empty on an idle node, so anything
// printed after it lands in its position. It must stay last. This mattered
// when a fifth field existed (the runners.slice OOM counters, removed
// 2026-08-29 as unconsumed) and it will matter again for the next one.

test('probe: an IDLE node invents no repo from a trailing field', () => {
	const p = parseProbe('0 8 0 ');
	assert.equal(p?.workers, 0);
	assert.equal(p?.busyRepos?.size, 0, 'no repo may be invented from an empty tail');
});

test('probe: a busy node reports its repos', () => {
	const p = parseProbe('2 8 0 WolffM/hadoku_site,WolffM/hadoku-rally');
	assert.equal(p?.busyRepos?.get('WolffM/hadoku_site'), 1);
	assert.equal(p?.busyRepos?.get('WolffM/hadoku-rally'), 1);
});

// --- the GitHub-DNS field (2026-10-16) ------------------------------------
//
// claw-9 answered ssh for two hours while MagicDNS SERVFAILed every public
// name, read `mintable` throughout, and took a mint whose listener never
// connected. The field is TAGGED so it cannot be confused with the repo list.

test('probe: g=1 resolves, g=0 does not, and the repo list after it still parses', () => {
	const ok = parseProbe('2 8 0 g=1 WolffM/hadoku_site,');
	assert.equal(ok?.githubDns, true);
	assert.equal(ok?.busyRepos?.get('WolffM/hadoku_site'), 1);
	const blind = parseProbe('0 8 0 g=0 ');
	assert.equal(blind?.githubDns, false);
	assert.equal(blind?.busyRepos?.size, 0, 'the tag is not a repo');
});

test('probe: g=t is NO ANSWER in 3 s, still blind, and told apart from a failed lookup', () => {
	const slow = parseProbe('0 8 0 g=t ');
	assert.equal(slow?.githubDns, false, 'no answer is not an answer: still DNS-blind');
	assert.equal(slow?.githubDnsTimedOut, true);
	assert.equal(slow?.busyRepos?.size, 0, 'the tag is not a repo');
	assert.equal(parseProbe('0 8 0 g=0 ')?.githubDnsTimedOut, undefined);
	assert.equal(parseProbe('0 8 0 g=1 ')?.githubDnsTimedOut, undefined);
});

/** The g= field the REAL probe prints when `getent` exits with `code`. */
function probeDnsField(code: number): string | undefined {
	const bin = tempDir('probe-getent-');
	writeFileSync(join(bin, 'getent'), `#!/bin/sh\nexit ${code}\n`);
	// A `timeout` that runs its command, so 124 is the stub's to return: a real
	// 3 s wait per test case would buy nothing the exit code does not.
	writeFileSync(join(bin, 'timeout'), '#!/bin/sh\nshift\nexec "$@"\n');
	chmodSync(join(bin, 'getent'), 0o755);
	chmodSync(join(bin, 'timeout'), 0o755);
	const out = execFileSync('bash', ['-c', PROBE_CMD], {
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
		encoding: 'utf8',
	});
	return /\bg=(\S+)/.exec(out)?.[1];
}

test('probe: the executed probe prints g=1 resolved, g=0 failed, g=t for timeout’s 124 (claw-1, #179)', () => {
	assert.equal(probeDnsField(0), '1');
	assert.equal(probeDnsField(2), '0', 'getent: key not found, the SERVFAIL case of 10-16');
	assert.equal(probeDnsField(124), 't', 'timeout(1) killed it: no answer in 3 s');
});

test('probeFleet: a node whose lookup timed out is unreachable, and its reason says NO ANSWER, not "cannot resolve"', async () => {
	const out = await probeFleet(['claw-1'], { 'claw-1': 4 }, async () => ({
		workers: 0,
		cores: 8,
		githubDns: false,
		githubDnsTimedOut: true,
		busyRepos: new Map(),
	}));
	const slow = out.get('claw-1');
	assert.equal(slow?.reachable, false, 'a starved node is no place for a listener either');
	assert.equal(slow?.free, 0);
	assert.match(slow?.unreachableWhy ?? '', /got no answer within 3 s/);
	assert.doesNotMatch(slow?.unreachableWhy ?? '', /cannot resolve/);
});

test('probe: an untagged probe claims nothing about DNS and keeps its repo field', () => {
	const p = parseProbe('1 8 0 WolffM/hadoku_site');
	assert.equal(p?.githubDns, undefined);
	assert.equal(p?.busyRepos?.get('WolffM/hadoku_site'), 1);
});

test('probeFleet: a node that answers ssh but cannot resolve GitHub is UNREACHABLE, with the reason', async () => {
	const out = await probeFleet(['claw-9', 'claw-8'], { 'claw-9': 4, 'claw-8': 4 }, async (n) =>
		n === 'claw-9'
			? { workers: 1, cores: 8, sick: false, githubDns: false, busyRepos: new Map() }
			: { workers: 1, cores: 8, sick: false, githubDns: true, busyRepos: new Map() }
	);
	const blind = out.get('claw-9');
	assert.equal(blind?.reachable, false, 'every reader of `reachable` must stop counting it');
	assert.equal(blind?.free, 0);
	assert.match(
		blind?.unreachableWhy ?? '',
		/cannot resolve broker\.actions\.githubusercontent\.com/
	);
	assert.equal(out.get('claw-8')?.reachable, true);
	assert.equal(out.get('claw-8')?.free, 3);
	assert.equal(out.get('claw-8')?.unreachableWhy, undefined);
});
