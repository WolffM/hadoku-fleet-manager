// The promoter's push credential: fetched from mgmt-api, carried to git as a
// header in the environment, never in a URL or argv.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
	CouldNotLook,
	fetchPushToken,
	gitEnv,
	pushTokenSource,
	PUSH_TOKEN_RETRY_DELAYS_MS,
} from './lib.mjs';

const answer = (status, body) => async () =>
	new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

test('a minted token is returned; the service key is what authenticates the ask', async () => {
	let seen;
	const token = await fetchPushToken({
		url: 'https://broker.example/push-token',
		serviceKey: 'svc-key',
		fetchImpl: async (url, init) => {
			seen = { url, method: init.method, key: init.headers['X-User-Key'] };
			return new Response(JSON.stringify({ success: true, token: 'ghs_scoped' }), { status: 200 });
		},
	});
	assert.equal(token, 'ghs_scoped');
	assert.deepEqual(seen, {
		url: 'https://broker.example/push-token',
		method: 'POST',
		key: 'svc-key',
	});
});

const noWait = async () => {};

test("a refusal is CouldNotLook carrying the broker's reason; never a token", async () => {
	await assert.rejects(
		fetchPushToken({
			serviceKey: 'k',
			sleep: noWait,
			fetchImpl: answer(502, { success: false, error: 'GitHub App token: HTTP 422 not granted' }),
		}),
		(e) => e instanceof CouldNotLook && /HTTP 502 .*not granted \(3 attempts\)/.test(e.message)
	);
	await assert.rejects(
		fetchPushToken({ serviceKey: 'k', fetchImpl: answer(200, { success: true }) }),
		(e) => e instanceof CouldNotLook && /no usable token/.test(e.message)
	);
	await assert.rejects(
		fetchPushToken({
			serviceKey: 'k',
			sleep: noWait,
			fetchImpl: async () => {
				throw new Error('ECONNREFUSED');
			},
		}),
		(e) => e instanceof CouldNotLook && /unreachable \(ECONNREFUSED\)/.test(e.message)
	);
});

test('#172: a 502 from the broker is tried again after each wait, and the next mint is used', async () => {
	// 12-03 18:46Z: the broker's own connect to api.github.com timed out, so it
	// answered 502; the promoter run a minute later minted fine.
	const answers = [
		answer(502, { success: false, error: 'fetch failed' }),
		answer(502, { success: false, error: 'fetch failed' }),
		answer(200, { token: 'ghs_third' }),
	];
	let calls = 0;
	const waits = [];
	const token = await fetchPushToken({
		serviceKey: 'k',
		fetchImpl: (...a) => answers[calls++](...a),
		sleep: async (ms) => {
			waits.push(ms);
		},
	});
	assert.equal(token, 'ghs_third');
	assert.equal(calls, 3);
	assert.deepEqual(waits, PUSH_TOKEN_RETRY_DELAYS_MS);
});

test('#172: a 4xx is the answer, not a blip: asked once, no wait', async () => {
	let calls = 0;
	await assert.rejects(
		fetchPushToken({
			serviceKey: 'k',
			fetchImpl: (...a) => {
				calls++;
				return answer(422, { error: 'permissions requested are not granted' })(...a);
			},
			sleep: () => assert.fail('a refusal must not be waited out'),
		}),
		(e) => e instanceof CouldNotLook && /HTTP 422/.test(e.message) && !/attempts/.test(e.message)
	);
	assert.equal(calls, 1);
});

test('the token reaches git as an https extraheader, and nothing else carries it', () => {
	const env = gitEnv('ghs_secret');
	assert.equal(env.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader');
	assert.equal(
		env.GIT_CONFIG_VALUE_0,
		`AUTHORIZATION: basic ${Buffer.from('x-access-token:ghs_secret').toString('base64')}`
	);
	const elsewhere = Object.entries(env).filter(
		([k, v]) => k !== 'GIT_CONFIG_VALUE_0' && String(v).includes('ghs_secret')
	);
	assert.deepEqual(elsewhere, []);
	assert.equal(gitEnv(null).GIT_CONFIG_COUNT, undefined, 'no token, no header');
});

test('the push token is minted on first use, once, and a failed mint is tried again', async () => {
	const answers = [answer(502, {}), answer(200, { token: 'ghs_a' })];
	let calls = 0;
	const fetchImpl = (...a) => answers[Math.min(calls++, 1)](...a);
	const get = pushTokenSource(
		{ PPE_PUSH_TOKEN_URL: 'https://b/t', FLEET_SERVICE_KEY: 'k', PPE_PUSH_TOKEN_RETRY_MS: '' },
		fetchImpl
	);
	assert.equal(calls, 0, 'nothing is minted until a push asks for it');
	await assert.rejects(get(), CouldNotLook);
	assert.equal(await get(), 'ghs_a');
	assert.equal(await get(), 'ghs_a');
	assert.equal(calls, 2);
	assert.equal(await pushTokenSource({ PPE_REMOTE: '/r' })(), null, 'a local remote needs none');
});
