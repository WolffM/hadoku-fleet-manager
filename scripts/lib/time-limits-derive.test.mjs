import { test } from 'node:test';
import assert from 'node:assert/strict';

import { deriveTimeLimits } from './time-limits-derive.mjs';

const CI = `name: CI
on: push
jobs:
  pytest:
    name: pytest (\${{ matrix.shard }}/3)
    timeout-minutes: 25 # was 20
    steps:
      - name: slow step
        timeout-minutes: 90
  unit:
    strategy:
      matrix: { n: [1, 2] }
    timeout-minutes: '15'
  open-ended:
    runs-on: x
  computed:
    timeout-minutes: \${{ inputs.t }}
  call:
    name: Gate
    uses: ./.github/workflows/_gate.yml
  site-tests:
    timeout-minutes: 30
    steps:
      - run: pnpm test
      - uses: WolffM/hadoku-actions/report-tests@v1
        with: { suite: site }
`;
const GATE = `on: workflow_call\njobs:\n  wait:\n    timeout-minutes: 50\n`;

test('job limits only: never a step’s, an expression’s, or an absent one', () => {
	const got = deriveTimeLimits([
		{ name: 'ci.yml', text: CI },
		{ name: '_gate.yml', text: GATE },
		{ name: 'unreadable.yml', text: null },
	]);
	const of = (job) =>
		got.filter((l) => new RegExp(`^(?:${l.name})$`).test(job)).map((l) => l.minutes);
	assert.deepEqual(of('pytest (2/3)'), [25]);
	assert.deepEqual(of('unit (1)'), [15]);
	assert.deepEqual(of('unit'), [15]);
	assert.deepEqual(of('Gate / wait'), [50], 'a called workflow is displayed as caller / callee');
	assert.deepEqual(of('open-ended'), []);
	assert.deepEqual(of('computed'), []);
	assert.deepEqual(of('pytest'), []);
});

test('a job posting to the test store is marked, and no other', () => {
	const got = deriveTimeLimits([{ name: 'ci.yml', text: CI }]);
	assert.deepEqual(
		got.filter((l) => l.reportsTests).map((l) => l.name),
		['site-tests']
	);
});
