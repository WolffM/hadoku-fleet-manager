import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { actionEnv, commit, fakeApi, git, makeRepo, readFile, remoteSha } from './ppe-fixtures.mjs';
import { main } from './sync.mjs';

/** The real git, resolved before any test puts a shim in front of it. */
const gitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

async function run(repo, state = {}) {
	state.checks ??= {};
	const api = await fakeApi(state);
	try {
		const a = actionEnv(repo, api.base);
		const code = await main(a.env);
		return { code, out: a.outputs(), state };
	} finally {
		await api.close();
	}
}

/** A bot commit straight onto main, beside whatever ppe holds. */
function botPush(repo, file, content) {
	git(repo.work, 'fetch', '-q', 'origin');
	git(repo.work, 'checkout', '-q', '--detach', 'origin/main');
	const sha = commit(repo.work, file, content, 'chore: update packages');
	git(repo.work, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
	return sha;
}

const UNMINTABLE = {
	FLEET_SERVICE_KEY: 'k',
	PPE_PUSH_TOKEN_URL: 'http://127.0.0.1:1/push-token',
	PPE_PUSH_TOKEN_RETRY_MS: '0,0',
};

async function runWith(repo, extra) {
	const api = await fakeApi({ checks: {} });
	try {
		const a = actionEnv(repo, api.base, extra);
		return { code: await main(a.env), out: a.outputs() };
	} finally {
		await api.close();
	}
}

test('a token URL with no service key is refused before touching anything', async () => {
	assert.equal(await main({ GITHUB_REPOSITORY: 'o/r' }), 1);
	assert.equal(await main({ GITHUB_REPOSITORY: 'o/r', PPE_PUSH_TOKEN_URL: 'http://x' }), 1);
});

test('nothing to merge: green without minting a push token (fleet-manager#101)', async () => {
	const repo = makeRepo();
	const { code, out } = await runWith(repo, UNMINTABLE);
	assert.equal(code, 0);
	assert.equal(out.action, 'none');
});

test('a merge is due and no token can be minted: red, and ppe untouched', async () => {
	const repo = makeRepo();
	commit(repo.work, 'a.txt', 'feature\n', 'feature');
	git(repo.work, 'push', '-q', 'origin', 'HEAD:refs/heads/ppe');
	const ppe = remoteSha(repo.bare, 'ppe');
	botPush(repo, 'deps.txt', 'bumped\n');

	const { code, out } = await runWith(repo, UNMINTABLE);
	assert.equal(code, 1);
	assert.equal(out.action, 'could-not-look');
	assert.equal(remoteSha(repo.bare, 'ppe'), ppe);
});

test('a bot push to main is merged into ppe, keeping both sides', async () => {
	const repo = makeRepo();
	const work = commit(repo.work, 'a.txt', 'feature\n', 'feature');
	git(repo.work, 'push', '-q', 'origin', 'HEAD:refs/heads/ppe');
	const bot = botPush(repo, 'deps.txt', 'bumped\n');

	const { code, out } = await run(repo);
	assert.equal(code, 0);
	assert.equal(out.action, 'merged');
	const ppe = remoteSha(repo.bare, 'ppe');
	assert.deepEqual(git(repo.bare, 'log', '-1', '--format=%P', ppe).split(' '), [work, bot]);
	assert.equal(readFile(repo.bare, 'ppe', 'a.txt'), 'feature');
	assert.equal(readFile(repo.bare, 'ppe', 'deps.txt'), 'bumped');
	assert.match(git(repo.bare, 'log', '-1', '--format=%B', ppe), /Session: sync-main-to-ppe/);
	assert.equal(remoteSha(repo.bare, 'main'), bot, 'main is never written by the sync');
});

test("a promotion's push to main is already in ppe: nothing to do", async () => {
	const repo = makeRepo();
	const a = commit(repo.work, 'a.txt', 'one\n', 'one');
	commit(repo.work, 'a.txt', 'two\n', 'two');
	git(repo.work, 'push', '-q', 'origin', 'HEAD:refs/heads/ppe', `${a}:refs/heads/main`);
	const ppe = remoteSha(repo.bare, 'ppe');

	const { code, out } = await run(repo);
	assert.equal(code, 0);
	assert.equal(out.action, 'none');
	assert.equal(remoteSha(repo.bare, 'ppe'), ppe);
});

test('a conflict is reported and never forced: ppe untouched, issue filed, job red', async () => {
	const repo = makeRepo();
	commit(repo.work, 'a.txt', 'ppe side\n', 'ppe edit');
	git(repo.work, 'push', '-q', 'origin', 'HEAD:refs/heads/ppe');
	const ppe = remoteSha(repo.bare, 'ppe');
	botPush(repo, 'a.txt', 'main side\n');

	const { code, out, state } = await run(repo);
	assert.equal(code, 1);
	assert.equal(out.action, 'conflict');
	assert.equal(remoteSha(repo.bare, 'ppe'), ppe);
	assert.equal(state.issues.length, 1);
	assert.match(state.issues[0].body, /`a\.txt`/);

	// A second run while it is still unresolved reuses the open issue.
	await run(repo, state);
	assert.equal(state.issues.length, 1);
});

test('could not look: a missing ppe branch merges nothing', async () => {
	const repo = makeRepo();
	git(repo.bare, 'update-ref', '-d', 'refs/heads/ppe');
	const { code, out } = await run(repo);
	assert.equal(code, 1);
	assert.equal(out.action, 'could-not-look');
});

test('a merge git cannot finish is could-not-look with git’s reason, never a conflict (fleet-manager#332)', async () => {
	const repo = makeRepo();
	commit(repo.work, 'a.txt', 'feature\n', 'feature');
	git(repo.work, 'push', '-q', 'origin', 'HEAD:refs/heads/ppe');
	const ppe = remoteSha(repo.bare, 'ppe');
	botPush(repo, 'deps.txt', 'bumped\n');

	// The remote vanishes for the merge alone, so the blobs it fetches on demand
	// from the promisor cannot arrive: a failure with no conflicted path. That is
	// the shape Publish run 51388202869 printed as "does not merge into ppe:  ".
	const shim = mkdtempSync(join(tmpdir(), 'ppe-git-shim-'));
	writeFileSync(
		join(shim, 'git'),
		`#!/bin/bash\nif [ "$1" = merge ]; then mv '${repo.bare}' '${repo.bare}.gone'; ${gitPath} "$@"; rc=$?; mv '${repo.bare}.gone' '${repo.bare}'; exit $rc; fi\nexec ${gitPath} "$@"\n`,
		{ mode: 0o755 }
	);
	const path = process.env.PATH;
	process.env.PATH = `${shim}:${path}`;
	let r;
	try {
		r = await run(repo);
	} finally {
		process.env.PATH = path;
		rmSync(shim, { recursive: true, force: true });
	}
	assert.equal(r.code, 1);
	assert.equal(r.out.action, 'could-not-look');
	assert.equal(
		r.state.issues.length,
		0,
		'no conflict issue is filed for a merge that did not conflict'
	);
	assert.equal(remoteSha(repo.bare, 'ppe'), ppe);
});
