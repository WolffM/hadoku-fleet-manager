// header-registry.test.mjs — fleet-manager#201: a registry miss keeps npm's
// reason, so "registry blind" can say whether the token was refused or nothing
// reached the registry at all.
//
// The stderr fixtures are npm 11's own output, captured on hokon 2026-12-03.
// One test runs the real npm against a port nothing listens on.

import { strict as assert } from 'node:assert';
import { test, beforeEach } from 'node:test';
import { execFileSync } from 'node:child_process';
import {
	latestVersion,
	npmFailure,
	registryMisses,
	registryMissReasons,
	registryMissGroups,
} from './header-registry.mjs';

const E401 =
	'npm error code E401\n' +
	'npm error 401 Unauthorized - GET https://npm.pkg.github.com/@wolffm%2flogger - unauthenticated: User cannot be authenticated with the token provided.\n' +
	'npm error A complete log of this run can be found in: /home/x/.npm/_logs/2026-12-03T20_33_51_833Z-debug-0.log\n';
const E404 =
	'npm error code E404\n' +
	'npm error 404 Not Found - GET https://npm.pkg.github.com/@wolffm%2fno-such-pkg-zz - npm package "no-such-pkg-zz" does not exist under owner "wolffm"\n' +
	'npm error 404\n';
const ENOTFOUND =
	'npm error code ENOTFOUND\n' +
	'npm error syscall getaddrinfo\n' +
	'npm error errno ENOTFOUND\n' +
	'npm error network request to http://registry.hadoku-test.invalid/left-pad failed, reason: getaddrinfo ENOTFOUND registry.hadoku-test.invalid\n' +
	'npm error network This is a problem related to network connectivity.\n';

beforeEach(() => {
	registryMisses.clear();
	registryMissReasons.clear();
});

test('a refused token, a missing package and an unreachable registry read as three different things', () => {
	assert.deepEqual(npmFailure({ stderr: E401, status: 1 }), {
		code: 'E401',
		detail:
			'401 Unauthorized - unauthenticated: User cannot be authenticated with the token provided.',
		answered: true,
	});
	const nf = npmFailure({ stderr: E404, status: 1 });
	assert.equal(nf.code, 'E404');
	assert.equal(nf.answered, true);
	assert.doesNotMatch(
		nf.detail,
		/https?:/,
		'the URL comes out so one failure groups across packages'
	);
	const dns = npmFailure({ stderr: ENOTFOUND, status: 1 });
	assert.equal(dns.code, 'ENOTFOUND');
	assert.equal(dns.answered, false, 'nothing reached the registry');
	assert.match(dns.detail, /getaddrinfo ENOTFOUND/);
});

test('with no npm output, the process failure is the reason, never an empty one', () => {
	assert.equal(npmFailure({ code: 'ENOENT', message: 'spawnSync npm ENOENT' }).code, 'ENOENT');
	assert.equal(npmFailure({ signal: 'SIGTERM', stderr: '' }).code, 'killed by SIGTERM');
	assert.equal(npmFailure({ status: 1, stderr: 'garbage\n' }).code, 'exit 1');
	assert.equal(npmFailure(undefined).code, 'unknown');
});

test('every miss keeps its reason, and the groups put the commonest first', () => {
	const fail = (stderr) => () => {
		throw Object.assign(new Error('Command failed'), { stderr, status: 1 });
	};
	assert.equal(latestVersion('@wolffm/a', { exec: fail(E401) }), null);
	assert.equal(latestVersion('@wolffm/b', { exec: fail(E401) }), null);
	assert.equal(latestVersion('@wolffm/c', { exec: fail(ENOTFOUND) }), null);
	assert.equal(latestVersion('@wolffm/d', { exec: () => '\n' }), null, 'no version printed');
	assert.equal(latestVersion('@wolffm/e', { exec: () => '1.2.3\n' }), '1.2.3');
	assert.deepEqual([...registryMisses].sort(), [
		'@wolffm/a',
		'@wolffm/b',
		'@wolffm/c',
		'@wolffm/d',
	]);
	const groups = registryMissGroups();
	assert.deepEqual(
		groups.map((g) => [g.code, g.answered, g.packages]),
		[
			['E401', true, ['@wolffm/a', '@wolffm/b']],
			['empty', true, ['@wolffm/d']],
			['ENOTFOUND', false, ['@wolffm/c']],
		]
	);
});

test('the real npm, against a registry nothing listens on, says it never got there', () => {
	const exec = (cmd, args, opts) =>
		execFileSync(cmd, [...args, '--fetch-retries=0'], { ...opts, timeout: 60_000 });
	assert.equal(latestVersion('left-pad', { registry: 'http://127.0.0.1:1', exec }), null);
	const why = registryMissReasons.get('left-pad');
	assert.equal(why.code, 'ECONNREFUSED', JSON.stringify(why));
	assert.equal(why.answered, false);
	assert.match(why.detail, /ECONNREFUSED 127\.0\.0\.1:1/);
});
