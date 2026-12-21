/**
 * The `surface: 'label'` capability entries — wave 5r lane D split of
 * `capability-registry.ts`, data moved out as a pure move so the registry
 * file falls under the 800-line source ceiling.
 *
 * Every entry here is declared in `machines[].labels`, projected onto every
 * runner the node hosts, and routable by a workflow's `runs-on`. See
 * `capability-registry.ts` for `CapabilitySurface`'s own doc and for
 * `BUILDER_LABEL`/`PM2_HOST_LABEL`/`BACKSTOP_LABEL`/`MUST_BE_EPHEMERAL`/
 * `THROTTLE_FIELDS`, which live in `capability-registry-ids.ts` so this
 * module and the main one are not circular imports of each other.
 */

import type { Capability, JobProof } from './capability-registry.js';
import {
	BACKSTOP_LABEL,
	BUILDER_LABEL,
	MUST_BE_EPHEMERAL,
	PM2_HOST_LABEL,
	THROTTLE_FIELDS,
} from './capability-registry-ids.js';
import { qualifyRepo } from './fleet-config.js';

export const BUILDER_LABEL_CAPABILITY: Capability = {
	id: BUILDER_LABEL,
	label: 'General CI',
	kind: 'eligibility',
	surface: 'label',
	verify: 'role',
	description:
		'General CI eligibility. THE routing lever: GitHub has no runner priority, so the ' +
		'fast loop adds and removes this label every few minutes to decide which nodes ' +
		'GitHub can see at all. A node without it is invisible, not broken.',
	rung: 2,
	requires: { fields: THROTTLE_FIELDS },
};
export const PM2_HOST_CAPABILITY: Capability = {
	id: PM2_HOST_LABEL,
	label: 'Production PM2 host',
	kind: 'identity',
	surface: 'label',
	verify: 'probe',
	description:
		'THE box that hosts the PM2 production stack — not a box that COULD. Runs mgmt-api, ' +
		'the tunnel and the other production services, and serves the six infra workflows that carry ' +
		'`runs-on: [self-hosted, pm2-host]` (redeploy-mgmt-api, redeploy-service, ' +
		'reload-ecosystem, cron-schedules-sync, recreate-pm2-registrations, ' +
		'temporal-cluster-diag). Top rung of the priority ladder — see {@link ladder}, which ' +
		'derives it from `rung` so this text does not carry a fifth prose copy — so a busy ' +
		'runner carrying it means CI must not add load on top. ' +
		'PROVEN BY EXECUTION since 2026-09-15 (#6) and NARROWED 2026-09-26 (wave 3o): the ' +
		'probe confirms a pm2 daemon is ALIVE under the DEFAULT PM2_HOME — from its pid file ' +
		'and socket, before pm2 is run at all, because `pm2 jlist` LAUNCHES a daemon where ' +
		'none is running — and that it reports at least one app `online`. The narrowing is ' +
		'not tidying: the 2026-09-15 probe answered "is pm2 installed and can it supervise ' +
		'under a throwaway home", which is the CAPABILITY, and {@link nodeOffer} puts every ' +
		'earned identity label onto a node’s registrations and JIT mints. A claw proving it ' +
		'would have started answering redeploy-mgmt-api on a box with no ecosystem file and ' +
		'no vault, left `census.clawPool` (which subtracts this label) silently short, and ' +
		'made `census.pm2Busy` read a busy claw as the production host being busy. The ' +
		'capability question moved to {@link CAPABILITIES} entry `pm2-capable`, which is ' +
		'`surface: "implicit"` and therefore routable by nothing. ' +
		'It read `verify: "role"` before #6, with "the fleet’s own topology is the ' +
		'evidence" beside it, which was true of exactly one machine — and that machine is a ' +
		'backstop. THE DECLARED PATH IS RETIRED FOR EVERY NODE: nothing can type its way ' +
		'in, because `nodeOffer` REPLACES a declared probe-verified label with the proof ' +
		'record. (Until 2026-10-31 the backstop kept its declaration by role; its own ' +
		'bootcamp record now earns `pm2-host`.) Measured 2026-09-26: ' +
		'`ok 24-online` on hokon, `no absent` on all eight claws.',
	rung: 1,
	requires: {
		fields: [
			{
				field: 'minFreeMb',
				why:
					'the production host reserves headroom for mgmt-api, the tunnel and the other production services ' +
					'against the CI it now also hosts. Undefined becomes MIN_FREE_MB=0 in the ' +
					'generated throttle config, which removes exactly that protection.',
			},
		],
	},
};
export const TASKAUTO_CAPABILITY: Capability = {
	/*
	 * THE FIRST WORKLOAD LEAVING THE BACKSTOP, AND IT IS NOT SIZED BY THE ROLE ABOVE.
	 *
	 * `pm2-capable`'s bar is 9,784 MiB because a placement establishing a ROLE
	 * is sized against the role. `taskauto` is one small TENANT of that role,
	 * and sizing a tenant by its landlord is what produced wave 3o's "NO BOX
	 * TODAY" with claw-9 missing on margin at 1.18x. Measured per job on
	 * claw-8 2026-09-28 (`taskauto-onto-a-claw-2026-09-28.md` §1.3):
	 * `drain the board` peaks at 517 MiB, 12.3 s of CPU, zero OOM kills —
	 * 19x under the role figure and 27x under claw-8's 13,867 MiB slice
	 * ceiling, so the margin question does not arise for this tenant at all.
	 *
	 * NO BAR IS DECLARED HERE, DELIBERATELY. 517 MiB would admit every box in
	 * the fleet including the two 7.8 GB claws that `pm2-capable` refuses, so
	 * a `measure` would be a bar that discriminates nothing while reading as
	 * though it had been considered. The number belongs in the doc that
	 * measured it until a node is actually rejected by it.
	 *
	 * WHAT THE LABEL DOES NOT CARRY, measured the same day: the host plumbing.
	 * `pm2` is NOT among it — neither `taskauto.yml`'s `drain the board` nor
	 * `test.yml`'s `backend pytest` invokes pm2 anywhere, so `pm2-host` in
	 * their `runs-on` is routing and nothing else. What IS needed beyond
	 * python-venv and gh is a tokenless `~/.npmrc` (no secret, expands
	 * `${NODE_AUTH_TOKEN}` from the job env) and the `claude` binary at
	 * `TASKAUTO_CLAUDE_BIN`, which NO claw carried on 2026-09-28. The
	 * `~/.bashrc` vault export is not needed and never was: it sits after the
	 * interactive guard, which is why the workflow passes the token as a job
	 * env var instead.
	 */
	id: 'taskauto',
	label: 'Task automation',
	kind: 'identity',
	surface: 'label',
	verify: 'role',
	description:
		'Scheduled task automation — tenhands’ board sweep and its backend suite. ' +
		'Bottom rung of the priority ladder, yielded to both CI and pm2-host work. ' +
		'288 jobs / 1.87 h in the 14 days to 2026-09-28, every one of them served by the ' +
		'backstop’s registration; 517 MiB peak per job, measured on claw-8, which is ' +
		'a NINETEENTH of the pm2-host role figure `pm2-capable` carries above.',
	rung: 3,
	// `backend pytest` is the job that EXERCISES the LLM judge (`taskauto.yml`'s
	// own sweep exits at "nothing to drive" on an empty board and never invokes
	// `claude`). Its `Require the claude CLI on PATH` step prints
	// `claude resolved to <path>`, and pytest's summary line carries the
	// pass/skip counts — a judge test skipped for want of the token reads as
	// `skipped`, which is why the evidence asks for both.
	jobProof: {
		repo: 'WolffM/hadoku-tenhands',
		workflow: 'test.yml',
		job: 'backend pytest',
		evidence: 'claude resolved|\\d+ passed|\\d+ skipped|\\d+ deselected',
	},
};
export const AV1_NVENC_CAPABILITY: Capability = {
	id: 'av1-nvenc',
	label: 'NVENC AV1 encode',
	kind: 'identity',
	surface: 'label',
	verify: 'probe',
	description:
		'Hardware AV1 encoding through NVENC. One node deep, and the reason 22 ' +
		'dataplatform tests skip when hokon is dark.',
};
/*
 * THE REST OF THE GPU FAMILY, ADDED 2026-09-08 (WS-N) WITH THE ARRIVAL OF
 * claw-7 (Maxwell GM200) AND claw-8 (Turing TU104).
 *
 * `surface: 'implicit'` — PROBED, DECLARED BY NOBODY, ROUTABLE BY NOTHING. That
 * is the documented meaning of the surface and `jitconfig` is the precedent:
 * measured because the answer matters, not exposed because no workflow asks.
 *
 * It is also the only honest option, and the test suite is what made that
 * concrete. Registering these as `label` failed two invariants at once: every
 * label capability must be declared by some node (they are declared by none,
 * and could not be — the boxes did not exist yet), and a watched label nothing
 * offers pages forever. Declaring them on claw-7/claw-8 up front to satisfy the
 * first would have been precisely what node-profiles.json's gpu.$why-no-labels
 * forbids: a claim entered before anything proved it. The 2026-09-07 settled
 * decision says capabilities are DERIVED from what a box proves and the required
 * set is the union of what covered repos actually ask for — and no covered repo
 * asks for GPU work today.
 *
 * SO THIS IS THE MEASUREMENT, HELD ONE STEP SHORT OF BEING A ROUTING LEVER.
 * When a real workload wants a GPU, promoting one of these to `surface: 'label'`
 * is a deliberate, reviewed, one-line change made against probe output that
 * already exists — instead of a guess made today about hardware nobody has
 * booted.
 *
 * `nvenc-h264` WAS THE FIRST TO TAKE THAT STEP, 2026-10-23 (fleet-manager#3):
 * hadoku-watchparty's ingest encodes with `h264_nvenc` and moved from a child
 * process of its server to a fleet job. Its entry carries why.
 *
 * The honest expected answers on the two new cards, so nobody reads a `no` as a
 * regression: NVENC AV1 encode arrived with Ada (RTX 40), so `av1-nvenc` is NO
 * on both. H.264 and HEVC are YES on both. And every one of them is NO on an
 * unrebooted box, because the DKMS module is not in the running kernel yet.
 */
/**
 * watchparty's ingest, in its canary mode, is the job proof for both labels its
 * ingest routes on (hadoku-watchparty `scripts/ingest-canary.py`, 2026-12-10).
 * One made-up episode through the real `ingest-cli.py` into a scratch root,
 * nothing published, no server, no key. The `canary` input names the label
 * judged: a proof runs on its node under a one-off label whatever else the node
 * carries, so judging both at once would fail a node's `nvenc-h264` for stale
 * signatures. `request_id` is the dispatch's required input; the canary never
 * reads it. Measured on hokon under load: 34 s (nvenc-h264), 26 s (clamav).
 */
function watchpartyIngestProof(label: 'nvenc-h264' | 'clamav', evidence: string): JobProof {
	return {
		repo: qualifyRepo('hadoku-watchparty'),
		workflow: 'ingest.yml',
		job: 'ingest',
		ref: 'main',
		inputs: { canary: label, request_id: 'canary' },
		runsOn: { input: 'runs_on', labels: ['self-hosted', label] },
		evidence,
		budget: { factor: 1.5, minProven: 2, shadow: true },
	};
}
export const NVENC_H264_CAPABILITY: Capability = {
	/*
	 * PROMOTED TO A LABEL 2026-10-23 (fleet-manager#3), against probe output that
	 * already existed: bootcamp had earned it on hokon (10-09), claw-1 (10-10),
	 * claw-8 and claw-9 (10-06). No `nodeOffer` change came with it — every
	 * earned identity label is offered, on the backstop too (unless it is
	 * `clawOnly`, as `ml-cpu` is), which is how hokon already carried `jdk21`.
	 *
	 * FOUR NODES DEEP, ON PURPOSE. watchparty's ingest needs only H.264, so
	 * any of them can encode. What it also needs is the data endpoint's
	 * admission, a separate question with its own label (`data-peer`).
	 * Narrowing this label to hokon would make an encoder capability lie
	 * about the nodes that have it.
	 */
	id: 'nvenc-h264',
	label: 'NVENC H.264 encode',
	kind: 'identity',
	surface: 'label',
	verify: 'probe',
	description:
		'Hardware H.264 encoding through NVENC. The broadest NVENC codec — every ' +
		'NVIDIA card the fleet owns can do it, back to Maxwell. Routed on by ' +
		'watchparty’s ingest, alongside `data-peer`.',
	// The encode is judged from the episode's own stamp, not from ffmpeg's word.
	jobProof: watchpartyIngestProof(
		'nvenc-h264',
		'WATCHPARTY-CANARY ok host=\\S+ proves=nvenc-h264 encoder=h264_nvenc '
	),
};
export const DATA_PEER_CAPABILITY: Capability = {
	/*
	 * ADMISSION, NOT A TOOL — proved by connecting, never by a membership list.
	 *
	 * dataplatform's data listener refuses a peer it has not admitted BEFORE it
	 * reads a key, so "can encode" plus a key is not enough. It replaced
	 * `watchparty-media` (a host pin by data locality) on 2026-10-28, once the
	 * library moved into the endpoint. Before #28 the refusal was a bare 404:
	 * watchparty's ingest landed on claw-1 and every call 404'd (run
	 * 40639427546, fleet-manager#16). Who is admitted is dataplatform's
	 * decision (hadoku-dataplatform#28); this only READS the outcome, from the
	 * node, the way the job will meet it. An unkeyed request is 401 to an
	 * admitted peer, and nothing answers 401 before the peer check
	 * (dataplatform data/AGENTS.md). A refused one gets 403 `peer not
	 * admitted` (a bare 404 before 2026-10-28). So no secret is needed.
	 *
	 * The endpoint is the controller's to name (`probe-script.mjs`), because
	 * its address is private and this repo is public. A probe run without it
	 * prints nothing for this label, which is "not judged", never "no".
	 */
	id: 'data-peer',
	label: 'Admitted by the data endpoint',
	kind: 'identity',
	surface: 'label',
	verify: 'probe',
	description:
		'dataplatform’s data listener admits this node as a peer: an unkeyed request ' +
		'from the node gets the 401 an admitted peer gets, not the bare 404 a refused ' +
		'one does. Routed on by any job that reads or writes the data endpoint.',
};
export const SERVICE_HOST_CAPABILITY: Capability = {
	/*
	 * CAN SERVE A PLACED SERVICE — proved on the node, never read from a list.
	 *
	 * fleet-manager#16: the fleet places `kind: service` tenants itself, and
	 * hadoku_site can deploy one only to a node with the tenant toolchain on
	 * the PATH sudo gives a tenant, its own cloudflared tunnel up, and a
	 * service state root (hadoku_site docs/operations/MULTI_HOST_PM2.md,
	 * service-move gatherFacts()). Which nodes hadoku_site deploys to is its
	 * call (pm2-hosts.json); this reads whether the node CAN, the way
	 * `data-peer` reads the listener's verdict. Not `pm2-host`, which means
	 * the HUB and is hokon's alone: gating on it would rule out claw-6.
	 *
	 * The evidence is the tunnel ID, for hadoku_site's drift gate. Readiness
	 * of one tenant on the node (its user, pm2, clone, ingress rule) is
	 * `hosting --check`'s, since it cannot be known before the tenant exists.
	 *
	 * THE CANARY (2026-12-11) is a REHEARSAL, not a CI job: no job routes on
	 * this label, and the ci user cannot become a tenant. A throwaway pm2 tenant
	 * is declared, served, restarted from its dump and removed by the hosting
	 * door's own scripts, and the running cloudflared's config (a copy, never
	 * the live file) is asked to route a name to it
	 * (scripts/lib/service-host-rehearsal.mjs). Nothing public: the operator
	 * chose local over a per-node DNS name. A node hosting a slice is skipped,
	 * since hosting-verify proves its live slices hourly. Budget factor 2, not
	 * 1.5: it runs beside CI, undrained, and takes under a minute.
	 *
	 * SHADOW until the operator turns it on.
	 */
	id: 'service-host',
	label: 'Can serve a placed pm2 service',
	kind: 'identity',
	surface: 'label',
	verify: 'probe',
	description:
		'A tenant’s toolchain (pm2, node, git, curl, rsync, pnpm, python3 with venv) on ' +
		'the PATH sudo hands a tenant, this node’s own cloudflared tunnel ready, and ' +
		'the service state root present. Required of a node before the fleet places a ' +
		'`kind: service` tenant there.',
	nodeProof: {
		script: 'prove-service-host.mjs',
		evidence: 'SERVICE-HOST-CANARY ok host=\\S+ tunnel=[A-Za-z0-9-]+ route=ok resurrect=ok ',
		budget: { factor: 2, minProven: 2, shadow: true },
	},
};
export const JIT_CANARY_CAPABILITY: Capability = {
	id: 'jit-canary',
	label: 'JIT runner per job',
	kind: 'identity',
	surface: 'label',
	verify: 'mint',
	description:
		'This node mints a runner per job. Carried ONLY by JIT mints, never by a standing ' +
		'registration, so the canary workflow that requests it can be answered only by the ' +
		'ephemeral dispatcher actually working.',
	// Offered to every ephemeral node by `nodeOffer` — declaring it is
	// redundant. `mintOnly` still keeps it off warm/standing listeners.
	mintOnly: true,
	requires: { facts: [MUST_BE_EPHEMERAL] },
};
export const BACKSTOP_CAPABILITY: Capability = {
	id: BACKSTOP_LABEL,
	label: 'Backstop on hokon',
	kind: 'identity',
	surface: 'label',
	verify: 'role',
	description:
		'An idle instance on the production host, promoted to hadoku-builder only when the ' +
		'claws are all down. WRITTEN BY runner-health, never declared in the manifest — it is ' +
		'here so that a node which does declare it is recognised rather than reported as ' +
		'unverifiable, and so census.ts stops being the only place its meaning is written.',
};
export const CARGO_BEVY_CAPABILITY: Capability = {
	id: 'cargo-bevy',
	label: 'Fast Bevy builds',
	kind: 'identity',
	surface: 'label',
	verify: 'probe',
	description:
		'This node compiles a large Bevy workspace FAST ENOUGH to be worth routing there. ' +
		'THE FIRST MEASURED CAPABILITY — `rust` answers whether the node can build at all ' +
		'and every managed node must, so it is a toolchain entry; this answers how fast, ' +
		'which only some nodes clear, so it is a LABEL. The payload is bevy-crate, a ' +
		'12-member Bevy 0.18 workspace: measured cold on all seven nodes 2026-09-14, ' +
		'`cargo build --workspace --locked` on real disk ran 6.9 min on claw-7 and 47.0 min ' +
		'on claw-3 — a 6.8x spread on identical source, which is why a general "heavy" tier ' +
		'cannot express this. DECLARED BY NO NODE, deliberately: it is EARNED from the ' +
		'bootcamp record and routed by `nodeOffer`, so `machines[].labels` stays untouched ' +
		'and the manifest cannot claim a speed the box has not demonstrated. ' +
		'Watched by the label floor like every demanded label: served while a standing ' +
		'runner carries it or an eligible claw that earned it can mint.',
	measure: {
		metric: 'compile throughput',
		unit: ' monomorphisations/s',
		atLeast: 1200,
		why:
			'Derived from the payload, not chosen. The measured proxy figures against the ' +
			'measured full build (2026-09-14, seven nodes, `payload-routing-2026-09-14.md` ' +
			'§6): claw-7 3528/6.9min, claw-4 2281/10.9min, claw-6 1529/17.0min, ' +
			'claw-1 1495/18.7min, claw-2 1521/24.0min, claw-3 923/47.0min, claw-5 734/33.4min. ' +
			'Spearman 0.929 against build rank, Pearson 0.984 against 1/build-seconds. The ' +
			'full `check` is 1.3x the build — measured, not guessed: claw-3 passed steps 1-25 ' +
			'and was killed by the 3600s JIT TTL at 60 min against a 47-min build, and the ' +
			'ratio then predicts the ~61 min that was observed. 1200 admits claw-7/4/6/1/2 ' +
			'and excludes claw-5 (~43 min full check, 72% of the TTL, no margin) and claw-3 ' +
			'(over it). It sits in the WIDE EMPTY BAND 923 -> 1495, so the one proxy ' +
			'inversion that exists (claw-1 vs claw-2, 2% apart) cannot flip anybody across ' +
			'it. And it is not just "the big boxes": claw-6 has 4 cores and 8 GB and earns ' +
			'it, claw-5 has 8 cores and 16 GB and does not — the existing 16 GB heavy rule ' +
			'selects claw-3/4/5 and would have routed a CPU-bound compile to two of the ' +
			'three WORST nodes for it. Re-tune here and nowhere else; the probe prints the ' +
			'number and never compares it.',
	},
	/*
	 * THE CANARY (2026-12-10). The benchmark above says the box compiles fast;
	 * it has never run the job the label routes. wasm-game's `build` (the
	 * wasm release build and its size gate) is that job, dispatched with
	 * `only: build` so nothing else in check.yml runs, from a scratch branch so
	 * it never queues with a real push's build or deploys. Its successful runs
	 * over 2026-11-26..12-10 took 197-257 s at each claw's median (claw-1/4/6/
	 * 8/9/10), 1.3x apart; the 605 and 908 s outliers were cold caches. 1.5x
	 * the median is jdk21's factor over a spread of the same width.
	 *
	 * SHADOW until the operator turns it on: seven claws serve cargo-bevy, and
	 * an active budget would withhold it from every one without a pass.
	 *
	 * NO `repo`: the manifest names it (`proofRepos['cargo-bevy']`), because the
	 * repo is private and this package is not.
	 */
	jobProof: {
		workflow: 'check.yml',
		job: 'build',
		ref: 'main',
		inputs: { only: 'build' },
		runsOn: { input: 'runs_on', labels: ['self-hosted', BUILDER_LABEL, 'cargo-bevy'] },
		scratchBranch: true,
		evidence: 'wasm-size: gz_bytes=\\d+|check: all green',
		budget: { factor: 1.5, minProven: 2, shadow: true },
	},
};
export const JDK21_CAPABILITY: Capability = {
	/*
	 * jdk21 (cardtable#5, added 2026-10-05): forge-e2e/forge-jvm move off
	 * the production host onto whichever claws can hold the JVM's
	 * footprint (p50 2.9 GB, p95 5.5 GB, max 10 GB). EARNED, like
	 * `cargo-bevy` and `av1-nvenc` — never declared, because
	 * `command -v java` lies the same way an encoder listing does:
	 * present-and-broken is indistinguishable from absent without running
	 * it.
	 *
	 * A DIFFERENTIATOR BETWEEN CLAWS, NOT A REQUIREMENT OF THE GENERAL
	 * POOL. Only SOME claws will ever earn it
	 * (`scripts/lib/toolchain-floor.mjs`'s `installedRamAtLeast` gates it on
	 * measured RAM — forge's footprint does not fit every box), and
	 * `requiredIdentitySet` does not add a pinned job's `jdk21` demand to the
	 * set every claw must prove, for the same reason `pm2-host`'s workload is
	 * not a fleet-wide requirement just because one repo pins to it.
	 *
	 * THE LABEL FLOOR WATCHES IT LIKE ANY OTHER DEMANDED LABEL
	 * (`src/label-floor.ts`, 2026-10-10). It was `floor: false` until then,
	 * because the floor counted standing runners only and every claw is JIT;
	 * now it is served while a standing runner carries it OR a claw that
	 * earned it — tool probe AND a fresh workload proof, through `nodeOffer`'s
	 * gate — can mint, and pages when neither holds.
	 *
	 * PROVEN BY THE SAME EXECUTION `REPAIRS.jdk21`/`REPAIRS.maven` use for
	 * `detect` (`scripts/lib/toolchain-floor.mjs`): compile and run a
	 * one-class program with the installed `javac`/`java`, then run
	 * `mvn -v`, all from a non-login shell on the stock PATH.
	 * `scripts/capability-probe.sh` runs the identical execution and emits
	 * `CAP jdk21`, so `fleet bootcamp` both INSTALLS jdk21/maven on an
	 * assigned, qualifying claw (`ensureTools` reads `applicableRepairs`,
	 * keyed off `tool.when`) and WRITES the result into
	 * `$capabilities.earned` once the probe confirms it — the same two-step
	 * contract every other `verify: 'probe'` label here already has.
	 *
	 * WAVE 4E (#102, 2026-10-08): THE TOOL PROOF ABOVE IS NOT ENOUGH.
	 * claw-3 cleared the RAM floor and the tool probe and then failed five
	 * full cardtable `forge-e2e` jobs — a 2-core/4-thread laptop part
	 * saturated by the two JVMs + server + Chromium one job runs alone.
	 * Neither check above says anything about the WORK the label routes,
	 * so this is the second, WORKLOAD proof: the label's real job, run for
	 * real, within a budget derived from nodes that already pass it. See
	 * {@link JobProofBudget} and `workloadGateStatus`.
	 *
	 * THE CHOSEN SPECS, AND WHY (`inputs.specs`). `play.spec.ts` and
	 * `arrow.spec.ts`, read-only off hadoku-cardtable 2026-10-08:
	 *   - `play.spec.ts`'s one forge-gated test drives a match through
	 *     plain `startPlayStack` — the DIRECT match-start path, no scenario
	 *     seed.
	 *   - `arrow.spec.ts`'s one forge-gated test drives `startPlayStack`
	 *     THEN `startScenarioMatch` — the SCENARIO match-start path, the
	 *     other of the two the harness has.
	 * Together: more than one match (done-when), both match-start paths
	 * covered, and — because EVERY `startPlayStack` call boots the
	 * server's host with the warm spare ready behind the live match's own
	 * JVM (`apps/server/src/play/host.ts`'s "warm spare") — both runs
	 * carry the job's real two-JVM footprint, not a trimmed one. Neither
	 * spec is the single biggest file in the suite; both are the smallest
	 * PAIR that still exercises every path the full 27-spec job does, so
	 * the canary costs minutes, not the ~15-18 min the full job takes.
	 * `only: 'e2e'` skips `forge-jvm` — the workload this label's probe
	 * (`detect`, above) already proves end-to-end on every call.
	 *
	 * THE BUDGET: `factor: 1.5, minProven: 2`. Two already-passing claws
	 * are enough to say "this is the fleet's normal pace for this canary"
	 * without over-fitting to one box's quirks, and 1.5x covers ordinary
	 * contention (wave 4e's own forge.yml note: three concurrent proof
	 * dispatches ran 2x their usual time under load) without admitting a
	 * node that is merely slow rather than saturated.
	 */
	id: 'jdk21',
	label: 'Java 21 + Maven',
	kind: 'identity',
	surface: 'label',
	verify: 'probe',
	description:
		'A Temurin 21 JDK and Maven that actually compile and run a program, not merely ' +
		"present on disk. Carried only by claws with room for forge's footprint (cardtable#5) " +
		'— a differentiator between claws, like av1-nvenc, never a requirement of the general ' +
		'pool.',
	jobProof: {
		repo: 'WolffM/hadoku-cardtable',
		workflow: 'forge.yml',
		job: 'forge-e2e',
		ref: 'main',
		inputs: { only: 'e2e', specs: 'play.spec.ts arrow.spec.ts' },
		runsOn: { input: 'runs_on', labels: ['self-hosted', BUILDER_LABEL, 'jdk21'] },
		// cardtable's ci.yml and forge.yml fire on push to main only.
		scratchBranch: true,
		evidence: 'two friends play one Forge match|cast arrow, measured in a real browser|\\d+ passed',
		budget: { factor: 1.5, minProven: 2 },
	},
};
export const DOCKER_CAPABILITY: Capability = {
	/*
	 * docker (2026-10-27, node-users §5.2): a daemon the CI user can BUILD
	 * an image with. bevy-crate's publish-server-image is the one job that
	 * needs it, and it appends this label to the fleet array.
	 *
	 * A LABEL, NOT TOOLCHAIN, since the CI user moved off admin. Before that
	 * every claw's CI was in the `docker` group and docker was a requirement
	 * of the general pool. A cut-over claw's ci user has no group and no
	 * sudo; only the claws given a rootless daemon (`containers: "docker"`,
	 * claw-8 and claw-5) can build, so this differentiates claws now.
	 *
	 * EARNED, never declared: the probe builds FROM scratch with buildx,
	 * reads the layer back, and STARTS a container from it, as the ci user,
	 * the way the job does. The start was added 2026-12-14 (fleet-manager#267):
	 * claw-1 and claw-2 built and copied but could start no container (/proc
	 * hidepid, so runc's rootless check reads no bus owner and asks the system
	 * bus, which polkit refuses), and earned docker anyway.
	 *
	 * THE CANARY (2026-12-10). The probe's build has no base image, no network
	 * and no builder container; the job's has all three. publish-server-image
	 * with `canary` set (bevy-crate bf0457c) runs the job's own path:
	 * setup-buildx's docker-container builder, the GHA cache (its own scope;
	 * a failed cache write is GitHub's outage and is ignored, 2f53ff1), the
	 * GHCR login, and deploy/Dockerfile's `runtime-base` stage (debian slim,
	 * apt, a user), then loads the image and runs it. The release itself takes
	 * 10.5 min, nearly all of it the Bevy build inside, which is cargo-bevy's
	 * canary; the canary job took 36 s on claw-9 (2026-12-11, 45 s with the
	 * mint and teardown). No scratch branch: bevy-crate's ci.yml
	 * fires on a push to any branch. On main it reads as nothing, since the
	 * canary sends no job report and nothing else judges this workflow.
	 *
	 * SHADOW until the operator turns it on: every node holds docker today.
	 */
	id: 'docker',
	label: 'Docker image builds',
	kind: 'identity',
	surface: 'label',
	verify: 'probe',
	description:
		'The CI user can build a docker image with buildx, read it back and run it: rootless on a ' +
		'cut-over claw, the system daemon through the docker group before that.',
	// No `repo`: the manifest names it (`proofRepos.docker`), as for cargo-bevy.
	jobProof: {
		workflow: 'publish-server-image.yml',
		job: 'image',
		ref: 'main',
		inputs: { canary: '1' },
		runsOn: { input: 'runs_on', labels: ['self-hosted', BUILDER_LABEL, 'docker'] },
		evidence: 'DOCKER-CANARY ok host=\\S+ builder=docker-container uid=10001 ',
		budget: { factor: 1.5, minProven: 2, shadow: true },
	},
};
export const CLAMAV_CAPABILITY: Capability = {
	/*
	 * clamav (2026-11-15): hadoku-watchparty's ingest scans each run's new
	 * source files with ONE `clamscan` invocation inside the job, before it
	 * encodes them.
	 *
	 * A LABEL, SCOPED LIKE `nvenc-h264`. Only the ingest needs it, so it is not
	 * toolchain: that would put freshclam, ~110 MB of signatures and their
	 * daily downloads on every node for one job. Not implicit either: the
	 * ingest must ROUTE on it, because a node without fresh signatures cannot
	 * do the job's scan step. Bootcamp installs it only where the ingest can
	 * already land (`toolchain-clamav.mjs`), and a node EARNS it by passing the
	 * probe, never by declaring it.
	 *
	 * THE PROBE RUNS IT. `clamscan --version` executes the scanner and prints
	 * the build date of the signatures it would load; the age of that date is
	 * the measurement, judged here (`measure`). freshclam must be active AND
	 * enabled, since an active-but-disabled updater stops at the next reboot.
	 * It does not scan a test file: that loads the full database (~1 GB) on
	 * every node at every probe pass, the exact resident this entry explains.
	 *
	 * MEMORY: ~1 GB PEAK PER INGEST RUN, BASIS ESTIMATED. clamscan loads the
	 * whole signature set for the length of the scan, inside the job's own
	 * JIT unit, so job-metrics charges it to the ingest job and
	 * `facets["WolffM/hadoku-watchparty"].jobP95Mb` picks it up at the next
	 * `reconcile --write-coverage` (that facet is generated per repo from
	 * measured peaks; it has no slot for an estimate). TO UPDATE: the
	 * watchparty session measures the job's clamscan peak and replaces
	 * "~1 GB, estimated" here and in the description with the measured
	 * figure, its run id and date.
	 *
	 * A STANDING `clamd` IS NOT EXPECTED on any managed node. The ingest uses
	 * per-run clamscan, so a resident clamd (~1 GB) is not the ingest's. The
	 * fleet has no registry of expected resident processes to record that in,
	 * so the probe names clamd's state in its detail (`clamd-off`,
	 * `clamd-enabled`, `clamd-running`) and the verdict ignores it.
	 */
	id: 'clamav',
	label: 'ClamAV scan, fresh signatures',
	kind: 'identity',
	surface: 'label',
	verify: 'probe',
	description:
		'`clamscan` runs, its signatures are under 7 days old, and clamav-freshclam is active ' +
		'and enabled. Routed on by watchparty’s ingest, alongside `nvenc-h264` and ' +
		'`data-peer`: one clamscan per run inside the job, ~1 GB peak (estimated, not yet ' +
		'measured) charged to the job’s own unit. A standing clamd is NOT the ingest’s and ' +
		'not expected on any managed node; the probe detail names its state.',
	measure: {
		metric: 'signature age',
		unit: ' days',
		atMost: 7,
		why:
			'The operator’s bar. freshclam checks every hour by default and the daily database ' +
			'is republished several times a day, so a working updater keeps this under one ' +
			'day; 7 days means the updater has been failing for a week, not that one check ' +
			'was missed.',
		loadInvariant:
			'The age of the signature set is a date read from the database, not a rate: a ' +
			'running job cannot move it, so draining a node to read it would buy nothing.',
	},
	// A scan the ingest skipped (it only warns, for a library) fails the proof.
	// Run on a 4 s x264 episode, so a node with no NVENC can prove its scanner.
	jobProof: watchpartyIngestProof(
		'clamav',
		'WATCHPARTY-CANARY ok host=\\S+ proves=clamav encoder=\\S+ scanned=1 '
	),
};
/** Installed memory a node needs to hold dataplatform's training run. */
const ML_CPU_MIN_GB = 11;
const ML_CPU_WHY =
	'Derived from a measured run, not chosen. The full training run on the live ' +
	'catalogue (2026-11-16, 158,711 vectors, two live tag batches, the medium batch, ' +
	'every file’s suggested tags, the dedup queues) peaked at 2.53 GB resident and took ' +
	'876 s on hokon beside other work, so it fits the fleet’s 4096 MB unit ceiling. A ' +
	'node runs it BESIDE other CI: one more job at the fleet’s p95 (3,337 MB) plus the ' +
	'node’s free floor (minFreeMb, 1,536-2,048) is ~7.4 GB with the run, which the two ' +
	'7 GB boxes (claw-2, claw-6 at 7.8 GB measured) cannot hold with any margin. 11 admits ' +
	'claw-1 (11.6), claw-3/4/5/8 (15.5) and claw-9 (31). Re-tune here and nowhere else; ' +
	'the probe prints the number and never compares it.';
export const ML_CPU_CAPABILITY: Capability = {
	/*
	 * ml-cpu (2026-11-16): hadoku-dataplatform's nightly retraining (its
	 * server/dataplatform/learn/, workflow learn.yml) moves off hokon. Operator:
	 * "i dont want this work to run on hokon, ideally it runs on a claw so
	 * build in a proper way so fleet-manager can train the claws on the label
	 * and run it properly".
	 *
	 * A LABEL, routed on beside `data-peer`. The job pulls a bundle from the
	 * data endpoint (a SQLite catalogue copy, ~0.4 GB, and every hoard file's
	 * CLIP vector, ~0.5 GB), builds a venv from the system python3 and fits the
	 * tag probes, the medium probe and every file's suggested tags. Nothing it
	 * needs is installed by bootcamp: the venv comes from pip, and the
	 * python-venv toolchain entry already proves a venv can be made. What a
	 * node must PROVIDE is a python3 the package accepts (>= 3.11) and the
	 * memory to hold the run, so the probe reads both and the registry judges
	 * the memory.
	 *
	 * INSTALLED MEMORY, NOT FREE MEMORY. It is a fact about the box (a job
	 * cannot move it, so it is `loadInvariant`); how much is free at a given
	 * moment is the throttle's business (`minFreeMb`), which already refuses
	 * to start a job on a node without room.
	 *
	 * THE JOB PROOF IS A SLICE OF THE RUN (2026-12-10). A night's run is 44
	 * minutes on claw-6 and grows with the hoard, past a bootcamp's hour or
	 * two (operator: "we need canary for everything but it can't take too
	 * long to bootcamp a new claw"). learn.yml with `canary` fetches the
	 * bundle dataplatform keeps at learn/canary/ (so it also crosses the data
	 * endpoint the way a run does) and fits the first 24 tags of the standing
	 * batch and the medium probe, with the run's own code, uploading nothing
	 * (dataplatform 0effd09). Fixed work, so claws compare. SHADOW until its
	 * passes have been read, as every new proof is.
	 */
	id: 'ml-cpu',
	label: 'Holds a dataplatform training run',
	kind: 'identity',
	surface: 'label',
	verify: 'probe',
	description:
		'python3 >= 3.11 and enough installed memory for dataplatform’s nightly ' +
		'training run (learn.yml): a ~0.9 GB bundle from the data endpoint, then the probe ' +
		'fits. Routed on beside `data-peer`. EARNED, never declared: the probe reads the ' +
		'interpreter and MemTotal, and the registry holds the bar.',
	clawOnly:
		'Operator 2026-11-16: this training moves off the production host. The backstop earns ' +
		'the label (python3 and memory), so offering every earned label put learn.yml there ' +
		'twice in ten runs, the second OOM-killed in its 8 GiB unit on 11-26 (fleet-manager#167).',
	measure: {
		metric: 'installed memory',
		unit: ' GB',
		atLeast: ML_CPU_MIN_GB,
		why: ML_CPU_WHY,
		loadInvariant:
			'Installed memory is read from MemTotal, a property of the hardware: a running ' +
			'job cannot move it, so draining a node to read it would buy nothing.',
	},
	jobProof: {
		repo: qualifyRepo('hadoku-dataplatform'),
		workflow: 'learn.yml',
		job: 'train',
		ref: 'main',
		inputs: { canary: '1' },
		runsOn: { input: 'runs_on', labels: ['self-hosted', 'data-peer', 'ml-cpu'] },
		evidence: '\\[learn\\] canary passed in [0-9.]+s: [1-9][0-9]*/[0-9]+ probes',
		budget: { factor: 1.5, minProven: 2, shadow: true },
	},
};
/** The repo whose workload-proof.yml is the job proof for vibeCheck's scan labels. */
const VIBECHECK_REPO = 'WolffM/vibecheck';

export const AVX2_CAPABILITY: Capability = {
	/*
	 * avx2 (2026-12-02): vibeCheck's scan job routes on it. knip 6.50.0's
	 * native parser (oxc-parser 0.160.0) is built for x86-64-v3 and died with
	 * "Illegal instruction" on claw-5 (AMD FX-8350) and claw-10 (i7-2700K),
	 * the two nodes without AVX2, and the scan reported "0 findings" for the
	 * crashed tool. Operator: "AVX2 should be a proper label then. anything
	 * you want to run on the claws must be benchmarked and labels must be
	 * earned."
	 *
	 * THE PROBE EXECUTES THE INSTRUCTIONS. It does not read /proc/cpuinfo,
	 * which is a description of the CPU, not proof the kernel lets a process
	 * run the code (XSAVE state can be disabled under a flag that still
	 * shows). python3 maps one executable page holding vpaddd ymm (AVX2),
	 * vfmadd231ps ymm (FMA) and shlx (BMI2), the x86-64-v3 additions native
	 * builds like oxc's assume, and calls it in a child: SIGILL is exit 132.
	 * By hand on 2026-12-02 it answered exactly as cpuinfo does on all ten
	 * nodes: hokon and claw-1/2/3/4/6/8/9 ok, claw-5 and claw-10 sigill.
	 *
	 * THE JOB PROOF IS THE SCAN. vibecheck's workload-proof.yml runs the real
	 * action on its own repo with nothing filed, after dropping the repo's own
	 * knip (5.80.2, which runs anywhere) so the pinned global one runs, as in
	 * every other repo. Its first version passed on claw-5 through that local
	 * knip (run 46978293127). The evidence line prints only when the scan
	 * finished and knip's findings reached the results.
	 *
	 * THE BUDGET: `factor: 3, minProven: 2`. Measured passes 2026-12-02:
	 * claw-8 225 s, claw-2 279 s, 306 s and 453 s (the last beside other
	 * jobs). Same box, same scan, 1.6x apart. The label is about correctness,
	 * not pace: what the budget buys is that a node with no fresh passing scan
	 * is not offered it. So the bar is loose enough to clear ordinary
	 * contention (453/225 = 2.0) and still refuse a node 3x the fleet's
	 * median, which is a node thrashing, not a slow one.
	 */
	id: 'avx2',
	label: 'Runs x86-64-v3 (AVX2) native code',
	kind: 'identity',
	surface: 'label',
	verify: 'probe',
	description:
		'The CPU executes AVX2, FMA and BMI2 instructions (x86-64-v3), which native tool ' +
		'builds such as knip’s oxc parser assume. Routed on by vibeCheck’s scan job. EARNED by ' +
		'executing those instructions, never by reading /proc/cpuinfo; claw-5 and claw-10 lack it.',
	jobProof: {
		repo: VIBECHECK_REPO,
		workflow: 'workload-proof.yml',
		job: 'vibeCheck scan (proof)',
		ref: 'main',
		runsOn: { input: 'runs_on', labels: ['self-hosted', BUILDER_LABEL, 'avx2'] },
		evidence: 'avx2 proof: knip reported [1-9]',
		budget: { factor: 3, minProven: 2 },
	},
};

export const TRUNK_LINTERS_CAPABILITY: Capability = {
	/*
	 * trunk-linters (2026-12-04): vibeCheck's scan job routes on it, beside
	 * avx2. Every scan runs trunk, and trunk keeps each Python linter (bandit,
	 * black, isort, ruff, yamllint) in a venv under the CI user's
	 * ~/.cache/trunk/tools that names its interpreter by absolute path. The
	 * ci-user cutover moved admin's cache into ci's home without re-pointing
	 * those: shebangs kept /home/<admin>, which ci cannot enter, and its
	 * relink step (reading links as admin inside ci's 0700 home) re-pointed
	 * each venv's python3 at the bare home. trunk reported "execve failed:
	 * Permission denied" for those linters on claw-1/3/4/5/6/8/9, on every
	 * scan, and the scans succeeded. Operator: "if the claws cannot handle it
	 * then they should not be able to earn the label".
	 *
	 * THE PROBE EXECUTES EACH CACHED VENV: its own tool with --version, or its
	 * python3. By hand on 2026-12-04 as hadoku-ci: claw-1 bandit exit 126,
	 * claw-6 bandit exit 127, claw-2 and claw-10 ok (8 venvs each). An empty
	 * cache passes: trunk builds a fresh venv correctly (claw-2's, rebuilt
	 * 2026-12-02, is one).
	 *
	 * THE JOB PROOF IS THE SCAN, with trunk as a fleet repo gets it: vibecheck's
	 * workload-proof.yml drops the repo's own .trunk so `trunk init` enables
	 * bandit 1.9.4, black 26.10.1, isort 9.0.2 and yamllint 1.38.0, the very
	 * versions broken on those claws. The evidence is vibeCheck's own line
	 * naming every linter trunk ran and every one that failed; bandit must be
	 * among them and none may have failed. The scan also needs avx2 (knip) to
	 * finish. No budget until passes are measured.
	 */
	id: 'trunk-linters',
	label: 'Runs trunk’s cached Python linters',
	kind: 'identity',
	surface: 'label',
	verify: 'probe',
	description:
		'Every Python linter venv in the CI user’s trunk cache executes (bandit, black, isort, ' +
		'ruff, yamllint). Routed on by vibeCheck’s scan job. EARNED by running each one, so a ' +
		'cache whose venvs name another user’s home fails, as seven claws’ did after the ci-user cutover.',
	jobProof: {
		repo: VIBECHECK_REPO,
		workflow: 'workload-proof.yml',
		job: 'vibeCheck scan (proof)',
		ref: 'main',
		runsOn: { input: 'runs_on', labels: ['self-hosted', BUILDER_LABEL, 'trunk-linters'] },
		evidence: 'Trunk linters: [0-9]+ ran \\([^)]*\\bbandit\\b[^)]*\\), 0 failed',
	},
};
