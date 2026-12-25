/**
 * fleet-manager#198: a run's one stop. A termination signal reaches every
 * tracked child, waits it out, lifts every registered drain, and exits
 * before anything is recorded.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { createRunStop } from './run-stop.mjs';

/** A stand-in child: records the signals it gets, closes when told to. */
function fakeChild({ closesOn = 'SIGTERM' } = {}) {
	const c = new EventEmitter();
	c.pid = 4242;
	c.signals = [];
	c.kill = (sig) => {
		c.signals.push(sig);
		if (sig === closesOn || sig === 'SIGKILL') setImmediate(() => c.emit('close', null, sig));
		return true;
	};
	return c;
}

function rig(opts = {}) {
	const proc = new EventEmitter();
	const lines = [];
	let exited;
	const done = new Promise((r) => {
		exited = r;
	});
	const stop = createRunStop({
		log: (s) => lines.push(s),
		exit: (code) => exited(code),
		proc,
		pollMs: 5,
		...opts,
	});
	return { proc, stop, lines, done };
}

test('SIGTERM: the child is signalled and waited out, then every drain lifted, then exit 143', async () => {
	const { proc, stop, done } = rig();
	const order = [];
	const child = fakeChild();
	stop.track(child);
	child.once('close', () => order.push('child closed'));
	stop.onStop(() => order.push('undrain claw-9'));
	proc.emit('SIGTERM');
	assert.equal(await done, 143);
	assert.deepEqual(child.signals, ['SIGTERM']);
	assert.deepEqual(order, ['child closed', 'undrain claw-9']);
	assert.equal(stop.signalled, 'SIGTERM');
});

test('a second signal while stopping does nothing: teardown is never cut short', async () => {
	const { proc, stop, done } = rig();
	let lifts = 0;
	stop.onStop(() => lifts++);
	proc.emit('SIGTERM');
	proc.emit('SIGINT');
	assert.equal(await done, 143);
	assert.equal(lifts, 1);
});

test('a child that ignores the signal is killed after the grace, and the drains are still lifted', async () => {
	const { proc, stop, lines, done } = rig({ graceMs: 30 });
	const child = fakeChild({ closesOn: 'never' });
	stop.track(child);
	let lifted = false;
	stop.onStop(() => {
		lifted = true;
	});
	proc.emit('SIGTERM');
	assert.equal(await done, 143);
	assert.deepEqual(child.signals, ['SIGTERM', 'SIGKILL']);
	assert.ok(lifted);
	assert.ok(lines.some((l) => /still running after 30 ms — killed/.test(l)));
});

test('an unregistered cleanup and a closed child are not touched; a failing cleanup does not stop the rest', async () => {
	const { proc, stop, lines, done } = rig();
	const gone = fakeChild();
	stop.track(gone);
	gone.emit('close', 0, null);
	const off = stop.onStop(() => assert.fail('unregistered'));
	off();
	let second = false;
	stop.onStop(() => {
		throw new Error('drain-node refused');
	});
	stop.onStop(() => {
		second = true;
	});
	proc.emit('SIGINT');
	assert.equal(await done, 130);
	assert.deepEqual(gone.signals, []);
	assert.ok(second);
	assert.ok(lines.some((l) => /a cleanup failed on the way out: drain-node refused/.test(l)));
});

test('after a signal no live step hands control back, so nothing new starts beside the cleanup', async () => {
	const { proc, stop, done } = rig();
	assert.equal(await stop.live(Promise.resolve('before')), 'before');
	let went = false;
	let finish;
	void stop.live(new Promise((r) => (finish = r))).then(() => (went = true));
	stop.onStop(() => finish());
	proc.emit('SIGTERM');
	proc.emit('SIGTERM');
	assert.equal(await done, 143);
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(went, false);
});
