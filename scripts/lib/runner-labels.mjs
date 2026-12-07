/**
 * The routable runner-label roster as data (fleet-manager#224): every label a
 * workflow's `runs-on` may name and have this fleet serve. Written to
 * `manifests/runner-labels.json` by `scripts/runner-labels.mjs --write`, and
 * `runner-labels.test.mjs` fails when the committed file differs from this.
 *
 * Who reads it: vibeCheck (vibecheck#660) fetches it from this public repo at
 * scan time and writes actionlint's `self-hosted-runner.labels` from it, so a
 * real capability label (`av1-nvenc`, `data-peer`) passes and a label no node
 * can earn still fails. The node manifests cannot serve that purpose: their
 * label lists mix in ids no job routes on (`jitconfig`, `rust`, `gh`, ...),
 * and the `surface` that tells the two apart exists only in TypeScript.
 *
 * The three parts are the three ways a label is routable: a capability with
 * `surface: 'label'` (`labelCapabilities`), a label GitHub puts on every
 * self-hosted runner (`IMPLICIT_LABELS`), and a lane (`LANE_LABEL_RE`, any
 * name; actionlint takes the glob `lane-*`).
 */
import {
	IMPLICIT_LABELS,
	LANE_LABEL_RE,
	labelCapabilities,
} from '../../dist/lib/capability-labels.js';

export const RUNNER_LABELS_PATH = 'manifests/runner-labels.json';

export function runnerLabelsDoc() {
	return {
		$generated:
			'scripts/runner-labels.mjs --write, from src/lib/capability-labels.ts. Edit nothing here.',
		labels: labelCapabilities()
			.map((c) => c.id)
			.sort(),
		implicit: [...IMPLICIT_LABELS],
		patterns: ['lane-*'],
		laneRegex: LANE_LABEL_RE.source,
	};
}

/** The file's exact text: two-space JSON and a trailing newline, as prettier leaves it. */
export function runnerLabelsText() {
	return `${JSON.stringify(runnerLabelsDoc(), null, 2)}\n`;
}
