// X-Hadoku-Install beside every X-User-Key this package sends the edge: read
// from dev-vault's file, sent only when it is a real id, and carried on the
// wire by the scripts' own keyed calls.
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { installHeaders, resetInstallHeaders } from './install-id.mjs';
import { surfaceFromUrl } from '../check-consumer-imports.mjs';
import { fetchPushToken } from '../ppe/lib.mjs';

const ID = '0123456789abcdef0123456789abcdef';
const home = mkdtempSync(join(tmpdir(), 'install-id-'));
const savedXdg = process.env.XDG_CONFIG_HOME;
process.env.XDG_CONFIG_HOME = home;

function writeId(content) {
	mkdirSync(join(home, 'hadoku'), { recursive: true });
	writeFileSync(join(home, 'hadoku', 'install-id'), content);
}

beforeEach(() => {
	rmSync(join(home, 'hadoku'), { recursive: true, force: true });
	resetInstallHeaders();
});

after(() => {
	if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
	else process.env.XDG_CONFIG_HOME = savedXdg;
	rmSync(home, { recursive: true, force: true });
});

test('a well-formed id is sent, trimmed of its trailing newline', () => {
	writeId(`${ID}\n`);
	assert.deepEqual(installHeaders(), { 'X-Hadoku-Install': ID });
});

test('no file sends nothing (an ephemeral runner, a machine dev-vault never ran on)', () => {
	assert.deepEqual(installHeaders(), {});
});

test('a malformed id sends nothing', () => {
	for (const bad of ['', 'not-an-id', ID.toUpperCase(), `${ID}0`, ID.slice(1), `${ID} extra`]) {
		writeId(bad);
		resetInstallHeaders();
		assert.deepEqual(installHeaders(), {}, JSON.stringify(bad));
	}
});

test('the file is read once per process: a later change is not seen', () => {
	writeId(ID);
	assert.deepEqual(installHeaders(), { 'X-Hadoku-Install': ID });
	writeId('ffffffffffffffffffffffffffffffff');
	assert.deepEqual(installHeaders(), { 'X-Hadoku-Install': ID });
});

test('both keyed scripts send the key AND the id on a real request', async () => {
	writeId(ID);
	const seen = [];
	const server = createServer((req, res) => {
		seen.push({
			path: req.url,
			key: req.headers['x-user-key'],
			install: req.headers['x-hadoku-install'],
		});
		res.setHeader('content-type', 'application/json');
		res.end(
			req.url === '/push-token'
				? JSON.stringify({ success: true, token: 'ghs_x' })
				: JSON.stringify({ success: true, package: 'p', consumers: [] })
		);
	});
	await new Promise((r) => server.listen(0, '127.0.0.1', r));
	const base = `http://127.0.0.1:${server.address().port}`;
	try {
		await fetchPushToken({ url: `${base}/push-token`, serviceKey: 'svc-key' });
		await surfaceFromUrl(`${base}/consumer-imports`, 'svc-key');
	} finally {
		server.close();
	}
	assert.deepEqual(seen, [
		{ path: '/push-token', key: 'svc-key', install: ID },
		{ path: '/consumer-imports', key: 'svc-key', install: ID },
	]);
});
