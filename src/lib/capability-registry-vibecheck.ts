/**
 * The two labels vibeCheck's scan job routes on, `avx2` and `trunk-linters`:
 * split out of `capability-registry-label.ts` for size (a pure move,
 * 2026-12-25). Both are proved by the same workflow.
 */
import type { Capability } from './capability-registry.js';
import { BUILDER_LABEL } from './capability-registry-ids.js';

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
	 * among them and no PYTHON linter may have failed. Another linter's
	 * failure is the scanned repo's: clippy fails on vibecheck's Rust fixture on
	 * every claw (1, 2, 4, 6, 8, 9; runs of 2026-12-10 to 12-25), and until
	 * 2026-12-25 this line demanded "0 failed", which no claw could meet. The scan also needs avx2 (knip) to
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
		evidence:
			'Trunk linters: [0-9]+ ran \\([^)]*\\bbandit\\b[^)]*\\), [0-9]+ failed(?!.*\\b(?:bandit|black|isort|ruff|yamllint)\\b)',
	},
};
