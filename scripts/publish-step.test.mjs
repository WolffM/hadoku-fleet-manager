/**
 * publish.yml's version and publish wiring.
 *
 * The version decision itself (registry newest + 1, never written back, and a
 * re-run of the publishing commit recognised by its gitHead) is hadoku-actions'
 * next-version, tested there against a stand-in npm.
 * What can break HERE is the wiring: the Publish step must run only when
 * next-version says this commit has not already published, and nothing in this
 * workflow may refuse an "already published" version or commit one back, which
 * is the flow ppe promotion retired (2026-11-01).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { stripYamlComments } from './lib/yaml-comments.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOW = stripYamlComments(
	readFileSync(join(ROOT, '.github', 'workflows', 'publish.yml'), 'utf8')
);

/** The lines of the step named `name`, up to the next step. */
function step(name) {
	const lines = WORKFLOW.split('\n');
	const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
	assert.notEqual(at, -1, `no step named "${name}" in publish.yml`);
	const indent = lines[at].search(/\S/);
	const end = lines.findIndex(
		(l, i) => i > at && l.search(/\S/) === indent && l.trim().startsWith('- ')
	);
	return lines.slice(at, end === -1 ? undefined : end).join('\n');
}

test('the version comes from next-version, before the publish', () => {
	const version = step('Version');
	assert.match(version, /uses: WolffM\/hadoku-actions\/next-version@v1/);
	assert.match(version, /id: version/);
	assert.ok(WORKFLOW.indexOf('- name: Version') < WORKFLOW.indexOf('- name: Publish'));
});

test('a re-run of the commit that published skips the publish, and still reaches the dispatch', () => {
	assert.match(step('Publish'), /if: .*steps\.version\.outputs\.published != 'true'/);
	assert.doesNotMatch(
		step('Dispatch packages_updated to hadoku_site'),
		/steps\.version\.outputs\.published/,
		'the dispatch is what a re-run exists to retry'
	);
});

test('nothing refuses an already-published version or writes one back', () => {
	assert.doesNotMatch(WORKFLOW, /already published/i);
	assert.doesNotMatch(WORKFLOW, /git (commit|push)/);
	assert.doesNotMatch(WORKFLOW, /contents: write/);
});

test('publish-gate decides the publish and nothing else (hadoku-actions publish-gate)', () => {
	const gate = step('Gate the publish');
	assert.match(gate, /uses: WolffM\/hadoku-actions\/publish-gate@v1/);
	assert.match(gate, /id: gate/);
	assert.match(
		gate,
		/packer: npm/,
		'this repo publishes with npm, so the candidate must be npm-packed'
	);
	// Enforced since 2026-12-09, after the shadow period (hadoku_site
	// docs/planning/publish-gate-2026-11-25.md, "Step 6 result").
	assert.match(gate, /mode: enforce/, 'an equivalent tarball must not ship');
	// After the version (it compares the version this run publishes) and after
	// the short README (the tarball it packs must be the one that ships).
	assert.ok(WORKFLOW.indexOf('- name: Version') < WORKFLOW.indexOf('- name: Gate the publish'));
	assert.ok(
		WORKFLOW.indexOf('- name: Ship a short README') < WORKFLOW.indexOf('- name: Gate the publish')
	);
	assert.ok(WORKFLOW.indexOf('- name: Gate the publish') < WORKFLOW.indexOf('- name: Publish'));
	assert.match(step('Publish'), /if: .*steps\.gate\.outputs\.ships == 'true'/);
	assert.doesNotMatch(
		step('Dispatch packages_updated to hadoku_site'),
		/outputs\.ships/,
		'after a skip the dispatch still announces the newest version, as on a re-run'
	);
});

/** The lines of the top-level job `id`, up to the next job. */
function job(id) {
	const lines = WORKFLOW.split('\n');
	const at = lines.findIndex((l) => l === `  ${id}:`);
	assert.notEqual(at, -1, `no job "${id}" in publish.yml`);
	const end = lines.findIndex((l, i) => i > at && /^ {2}[\w-]+:\s*$/.test(l));
	return lines.slice(at, end === -1 ? undefined : end).join('\n');
}

test("a publish starts on ci.yml's verdict for this sha, never on the push alone", () => {
	// Fleet CI standard `publish-from-ci` (hadoku_site CI_STANDARD.md, "Publish").
	const ci = job('ci');
	assert.match(ci, /uses: WolffM\/hadoku-actions\/wait-for-ci@v1/);
	assert.match(ci, /workflows: ci\.yml/);
	assert.match(ci, /actions: read/);
	assert.match(ci, /go: \$\{\{ steps\.wait\.outputs\.go \}\}/);
	const minutes = (re) => Number(re.exec(ci)?.[1]);
	const wait = minutes(/timeout-minutes: '(\d+)'/);
	const own = minutes(/^ {4}timeout-minutes: (\d+)$/m);
	const ciYml = Number(
		/timeout-minutes: (\d+)/.exec(
			readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8')
		)?.[1]
	);
	assert.ok(wait > ciYml, `the wait (${wait}) must outlast ci.yml's own timeout (${ciYml})`);
	assert.ok(own > wait, `the job (${own}) must outlast its wait (${wait})`);
	const publish = job('publish');
	assert.match(publish, /needs: ci/);
	assert.match(publish, /if: needs\.ci\.outputs\.go == 'true'/);
});

test('one publish at a time, held on the publish job so a waiting `ci` job blocks no dispatch', () => {
	// A hotfix on main has no ci.yml run: its wait runs to the deadline. A
	// workflow-level group would queue the operator's dispatch behind it.
	assert.doesNotMatch(WORKFLOW.slice(0, WORKFLOW.indexOf('\njobs:')), /concurrency:/);
	const publish = job('publish');
	assert.match(publish, /group: publish-fleet-manager/);
	assert.match(publish, /cancel-in-progress: false/);
});

test('the range starts at the last commit that SHIPPED (the registry gitHead), not at a green run', () => {
	// A no-go and a gate skip both end green with nothing published; a range
	// widened to "the last successful run" would strand their change.
	assert.match(step('The unshipped range'), /uses: WolffM\/hadoku-actions\/publish-range@v1/);
	const surface = step('Did the published surface change?');
	assert.match(surface, /steps\.range\.outputs\.base/);
	assert.match(surface, /steps\.range\.outputs\.publish_all/);
	assert.doesNotMatch(WORKFLOW, /github\.event\.before/);
	assert.doesNotMatch(WORKFLOW, /status=success/);
	assert.ok(
		WORKFLOW.indexOf('- name: The unshipped range') <
			WORKFLOW.indexOf('- name: Did the published surface change?')
	);
	assert.match(step('Dispatch packages_updated to hadoku_site'), /steps\.range\.outputs\.sha/);
});
