#!/usr/bin/env node
/**
 * fleet prove-service-host — `service-host`'s workload proof: a throwaway pm2
 * tenant placed, served, restarted and removed on one node by the hosting
 * door's own scripts. What it does and why is lib/service-host-rehearsal.mjs.
 *
 *   fleet prove-service-host --node claw-9 --json --out proof.json
 *
 * THE SAME CONTRACT AS `fleet prove-job`, so `fleet bootcamp --prove` runs
 * either one the same way (lib/bootcamp-canary.mjs): ONE JSON document on
 * stdout whatever the exit code, `{ ok, verdict, node, capability, findings,
 * evidence, durationSec, proofRecord?, proofInconclusive?, proofSkipped? }`,
 * and the `$proof` record written through the same `buildProofRecord` and
 * `writeProof` (unless `--no-record`). Exit 0 only for a pass.
 *
 * `proofSkipped` is a node the rehearsal does not apply to (it hosts a slice,
 * or is the backstop): nothing ran and nothing is recorded. `proofInconclusive`
 * is a run that could not look (the node did not answer, the port was taken):
 * nothing is recorded either. Only a rehearsal that ran on the node is a
 * verdict about it.
 *
 * TEARDOWN ALWAYS RUNS once anything was placed, and its read-back is part of
 * the verdict: a rehearsal that leaves a unit, a cgroup, a file, a process or
 * the user behind fails, whatever it proved before.
 */
import process from 'node:process';

import { loadManifest, runOn } from './lib/fleet-exec.mjs';
import { ARGV_SPECS } from './lib/argv-specs.mjs';
import { parseStrict } from './lib/argv.mjs';
import { createEmitter } from './lib/emit.mjs';
import { readDrainDoc } from './lib/expected-down.mjs';
import { controllerIp } from './lib/hosting-controller.mjs';
import { deployScript, leftoversScript, parseLeftovers, removeScript } from './lib/hosting.mjs';
import {
	REHEARSAL_RESOURCES,
	evidenceLine,
	forgetUserScript,
	judgeRehearsal,
	parseKv,
	parseRehearsal,
	preflightScript,
	rehearsalScript,
	rehearsalSpec,
} from './lib/service-host-rehearsal.mjs';
import { writeFileAtomicSync } from '../dist/lib/atomic-json.js';
import { stateDir } from '../dist/lib/fleet-paths.js';
import { nodeUser } from '../dist/lib/node-users.js';
import { isBackstopNode } from '../dist/lib/node-role.js';
import { capability } from '../dist/lib/capability-registry.js';
import { hostingsOn, readHostingDoc } from '../dist/runners/hosting-record.js';
import { buildProofRecord } from '../dist/lib/workload-proof-record.js';
import { readProofsForCapability, writeProof } from '../dist/lib/measured-proof.js';

const CAPABILITY = 'service-host';
const argv = process.argv.slice(2);
const parsed = parseStrict(ARGV_SPECS['prove-service-host.mjs'], argv);
const out = createEmitter({ argv: process.argv });
const nodeName = parsed.value('--node');

const result = {
	ok: false,
	verdict: 'refused',
	node: nodeName,
	capability: CAPABILITY,
	findings: [],
	evidence: [],
	durationSec: null,
};

/** Print the one document (and `--out`), exit 0 only for a pass. */
function finish() {
	const outFile = parsed.value('--out');
	if (outFile) {
		try {
			writeFileAtomicSync(outFile, `${JSON.stringify(result, null, 2)}\n`);
		} catch (err) {
			result.findings.push({
				rule: 'out-failed',
				message: `could not write --out ${outFile}: ${err.message}`,
			});
			result.ok = false;
		}
	}
	if (out.json) out.emit(result);
	else {
		out.log(
			`${result.ok ? '✓' : '✗'} prove-service-host ${result.node}: ${result.verdict.toUpperCase()}`
		);
		for (const e of result.evidence) out.log(`  ${e}`);
		for (const f of result.findings) out.log(`  ${f.rule}: ${f.message}`);
		if (result.proofSkipped) out.log(`  skipped: ${result.proofSkipped}`);
	}
	process.exit(result.ok ? 0 : 1);
}

const refuse = (message) => {
	result.findings.push({ rule: 'refused', message });
	finish();
};

if (!nodeName) refuse('name the node: --node <name>');
const manifest = loadManifest();
const machine = manifest.machines?.[nodeName];
if (!machine) refuse(`${nodeName} is not a declared node`);

/** Nothing ran, nothing is recorded, and that is not a failure of the node. */
const skip = (why) => {
	result.verdict = 'skipped';
	result.ok = true;
	result.proofSkipped = why;
	finish();
};
if (isBackstopNode(machine)) skip(`${nodeName} is the backstop, which is never lent to a tenant`);
const held = hostingsOn(nodeName, readDrainDoc(), readHostingDoc(stateDir()));
if (held.length)
	skip(
		`${nodeName} hosts ${held.map((h) => h.tenant).join(', ')}: its live slices are its proof, judged hourly by hosting-verify`
	);

/** Could not look: recorded nowhere, a finding for the caller. */
const inconclusive = (why) => {
	result.verdict = 'inconclusive';
	result.proofInconclusive = why;
	result.findings.push({ rule: 'proof-inconclusive', message: why });
	finish();
};

const spec = rehearsalSpec();
const ciUser = nodeUser(machine, 'ci');
const ctl = controllerIp(manifest);
if (!ctl.ip) refuse(ctl.why);

const pre = parseKv(
	(await runOn(nodeName, preflightScript(), { as: 'admin', timeoutMs: 30_000 })).stdout,
	'PREFLIGHT-END'
);
if (!pre.complete) inconclusive(`${nodeName} did not answer the preflight`);
if (Number(pre.kv.portBusy) > 0) inconclusive(`port ${spec.port} is already bound on ${nodeName}`);
if (Number(pre.kv.slices) > 0)
	skip(
		`${nodeName} has a hosting slice cgroup that no record names; hosting-verify owns that question`
	);

const started = Date.now();
const deploy = await runOn(
	nodeName,
	deployScript(
		spec,
		REHEARSAL_RESOURCES,
		{ lan: ctl.ip, tailnet4: '', tailnet6: '' },
		{
			shared: true,
			ciUser,
			nodeMb: REHEARSAL_RESOURCES.memoryMb,
		}
	),
	{ as: 'admin', timeoutMs: 120_000 }
);
const findings = [];
let rehearsal = { complete: false, kv: {} };
if (!deploy.stdout.includes('HOSTING-DEPLOYED')) {
	findings.push(`the door's deploy did not finish: ${deploy.error ?? deploy.stderr.trim()}`);
} else {
	rehearsal = parseRehearsal(
		(await runOn(nodeName, rehearsalScript(spec), { as: 'admin', timeoutMs: 120_000 })).stdout
	);
	findings.push(...judgeRehearsal(spec, rehearsal));
}
const seconds = Math.round((Date.now() - started) / 1000);

// Teardown on every path from here: the door's own, its read-back, then the user.
const removed = await runOn(nodeName, removeScript(spec, ctl.ip, { ciUser, othersMb: 0 }), {
	as: 'admin',
	timeoutMs: 60_000,
});
if (!removed.stdout.includes('HOSTING-REMOVED'))
	findings.push(`the door's teardown did not finish: ${removed.error ?? removed.stderr.trim()}`);
const forgot = await runOn(nodeName, forgetUserScript(spec), { as: 'admin', timeoutMs: 30_000 });
const left = parseLeftovers(
	(
		await runOn(nodeName, leftoversScript(spec, { ciUser, othersMb: 0 }), {
			as: 'admin',
			timeoutMs: 30_000,
		})
	).stdout
);
const forgotLeft = forgot.stdout
	.split('\n')
	.filter((l) => l.startsWith('LEFT '))
	.map((l) => l.slice(5));
if (!left.complete || !forgot.stdout.includes('FORGET-END'))
	findings.push('the teardown read-back was cut off, so what it left is unknown');
for (const l of [...left.left, ...forgotLeft]) findings.push(`teardown left ${l}`);

// A deploy that never reached the node is the network's answer, not the node's.
if (!deploy.stdout && !rehearsal.complete && /ssh|timed out|connect/i.test(deploy.error ?? ''))
	inconclusive(`${nodeName} could not be reached: ${deploy.error}`);

result.durationSec = seconds;
result.jobConclusion = findings.length ? 'failure' : 'success';
result.ranOnTarget = true;
result.runId = null;
result.runnerName = null;
result.attempts = [{ ranOnTarget: true }];
result.observed = rehearsal.kv;
result.findings.push(...findings.map((message) => ({ rule: 'rehearsal', message })));
if (!findings.length) {
	const line = evidenceLine(nodeName, rehearsal.kv.tunnel, seconds);
	const evidence = new RegExp(capability(CAPABILITY).nodeProof.evidence, 'i');
	if (evidence.test(line)) result.evidence.push(line);
	else
		result.findings.push({
			rule: 'no-evidence',
			message: `"${line}" does not match the registry's evidence`,
		});
}
result.verdict = result.findings.length ? 'fail' : 'pass';
result.ok = result.verdict === 'pass';

if (!parsed.has('--no-record')) {
	const cap = capability(CAPABILITY);
	const others = readProofsForCapability(CAPABILITY, { dir: stateDir() }).filter(
		(r) => r.node !== nodeName
	);
	const built = buildProofRecord(cap, result, others);
	if ('inconclusive' in built) {
		result.proofInconclusive = built.inconclusive;
		result.findings.push({ rule: 'proof-inconclusive', message: built.inconclusive });
		result.ok = false;
	} else {
		result.proofRecord = built.record;
		const w = await writeProof(built.record, { dir: stateDir() });
		if (!w.ok) {
			result.findings.push({
				rule: 'proof-record-failed',
				message: `could not write $proof: ${w.why}`,
			});
			result.ok = false;
		}
		if (result.ok && built.record.verdict === 'fail') {
			result.findings.push({ rule: 'workload-over-budget', message: built.record.why });
			result.ok = false;
		}
	}
}
finish();
