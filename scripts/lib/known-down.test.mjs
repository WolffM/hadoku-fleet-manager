/**
 * known-down.mjs — the SAFE DIRECTION is the one thing every test here
 * pins: a missing, unreadable, or malformed ledger must always come back as
 * an EMPTY set, never as "everything is down" or a thrown error. A node
 * counts as known-down once its loud page has fired (`lastPage`), or while
 * that page is still due (`since` younger than `PAGE_DUE_MS`,
 * fleet-manager#256); a `since` past that window with no page must NOT skip
 * a gate (wave gates1 §A item 4). `lastPage` is ALSO
 * judged for age: past `KNOWN_DOWN_MAX_AGE_MS` it no longer counts either,
 * because the writer may have gone quiet rather than the node having stayed
 * down and watched (manager review, wave gates1 lane A2 fix #3).
 */
import { strict as assert } from 'node:assert';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
	knownDownNodes,
	knownDownNote,
	PAGED_BY,
	KNOWN_DOWN_MAX_AGE_MS,
	PAGE_DUE_MS,
} from './known-down.mjs';

// Anchored to `Date.now()`, never a literal date — see lib/fixture-clock-guard.test.mjs:
// an absolute ISO date in a fixture eventually crosses a retention window
// somewhere and turns green weeks later with nobody touching the file. Most
// of these timestamps are well inside KNOWN_DOWN_MAX_AGE_MS and so are never
// judged stale by `knownDownNodes`; the staleness tests below use their own,
// explicit offsets instead of these shared constants, so any fixed offset
// here is fine.
const SINCE = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
const LAST_PAGE = new Date(Date.now() - 60_000).toISOString();
const SINCE_B = new Date(Date.now() - 5 * 60 * 60_000).toISOString();
const LAST_PAGE_B = new Date(Date.now() - 2 * 60_000).toISOString();

function withLedger(contents, fn) {
	const dir = mkdtempSync(join(tmpdir(), 'known-down-test-'));
	const path = join(dir, 'runner-down-page.json');
	try {
		if (contents !== undefined) writeFileSync(path, contents);
		fn(path);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test('a missing ledger file is an EMPTY set, not a throw', () => {
	withLedger(undefined, (path) => {
		const down = knownDownNodes({ path });
		assert.equal(down.size, 0);
	});
});

test('an unparseable ledger is an EMPTY set', () => {
	withLedger('{ not json', (path) => {
		const down = knownDownNodes({ path });
		assert.equal(down.size, 0);
	});
});

test('a ledger that parses to a non-object (array, primitive) is an EMPTY set', () => {
	withLedger('[1,2,3]', (path) => {
		assert.equal(knownDownNodes({ path }).size, 0);
	});
	withLedger('"just a string"', (path) => {
		assert.equal(knownDownNodes({ path }).size, 0);
	});
	withLedger('null', (path) => {
		assert.equal(knownDownNodes({ path }).size, 0);
	});
});

test('a node record with `since` and `lastPage` is a known-down node, `since` is first-offline', () => {
	withLedger(JSON.stringify({ 'claw-9': { since: SINCE, lastPage: LAST_PAGE } }), (path) => {
		const down = knownDownNodes({ path });
		assert.equal(down.size, 1);
		const entry = down.get('claw-9');
		assert.ok(entry, 'claw-9 must be present');
		assert.equal(entry.node, 'claw-9');
		assert.equal(entry.since, SINCE, 'since is the FIRST-offline time, not the last page');
		assert.equal(entry.pagedBy, PAGED_BY);
	});
});

test('a `since` past the page-due window with NO `lastPage` (the page never landed) is NOT known-down', () => {
	withLedger(JSON.stringify({ 'claw-9': { since: SINCE } }), (path) => {
		assert.ok(Date.now() - Date.parse(SINCE) > PAGE_DUE_MS, 'fixture is past the window');
		assert.equal(knownDownNodes({ path }).size, 0);
	});
});

test('a node record whose `lastPage` is not a string is NOT known-down, even with a fresh `since`', () => {
	const fresh = new Date(Date.now() - 10 * 60_000).toISOString();
	withLedger(JSON.stringify({ 'claw-9': { since: fresh, lastPage: 12345 } }), (path) => {
		assert.equal(knownDownNodes({ path }).size, 0);
	});
});

// ── fleet-manager#256: a `since` on runner-health's page clock counts ────────

test('PAGE_DUE_MS is the 2 h page clock plus half an hour', () => {
	assert.equal(PAGE_DUE_MS, 2.5 * 60 * 60 * 1000);
});

test('a `since` 30 min old with no page yet is known down as page-due, naming when the page falls due', () => {
	const now = Date.now();
	const since = new Date(now - 30 * 60_000).toISOString();
	withLedger(JSON.stringify({ 'claw-9': { since } }), (path) => {
		const entry = knownDownNodes({ path, now }).get('claw-9');
		assert.ok(entry, 'claw-9 must be present');
		assert.equal(entry.state, 'page-due');
		assert.equal(entry.since, since);
		assert.equal(entry.pageDueAt, new Date(Date.parse(since) + 2 * 60 * 60_000).toISOString());
		const line = knownDownNote(entry);
		assert.match(line, /claw-9/);
		assert.ok(line.includes(entry.pageDueAt), line);
		assert.match(line, /unless it comes back/);
	});
});

test('a page-due `since` exactly at the bound counts; one past it does not', () => {
	const now = Date.now();
	const at = new Date(now - PAGE_DUE_MS).toISOString();
	const past = new Date(now - PAGE_DUE_MS - 1).toISOString();
	withLedger(JSON.stringify({ 'claw-9': { since: at }, 'claw-5': { since: past } }), (path) => {
		const down = knownDownNodes({ path, now });
		assert.ok(down.has('claw-9'));
		assert.ok(!down.has('claw-5'));
	});
});

test('a paged record reports state paged', () => {
	withLedger(JSON.stringify({ 'claw-9': { since: SINCE, lastPage: LAST_PAGE } }), (path) => {
		assert.equal(knownDownNodes({ path }).get('claw-9')?.state, 'paged');
	});
});

/**
 * The 2026-12-09 claw-3 outage, replayed as offsets from runner-health's
 * `since` (00:44:16Z; anchored to the real clock, so it never ages out). Dark
 * at 00:35Z, page delivered 02:48:53Z (+124.6 min). The six job pages landed
 * at 01:11, 01:41, 02:05 (+27, +57, +81 min) and 12:02, 12:09, 12:11 (+678,
 * +685, +687 min). Every one of those instants must read claw-3 as known
 * down; the first job pass (00:41Z, before runner-health had seen it) and an
 * undelivered page after the window must not.
 */
test('replay of 12-09: every job page instant reads claw-3 known down, and only those', () => {
	const sinceMs = Date.now() - 24 * 60 * 60_000;
	const since = new Date(sinceMs).toISOString();
	const lastPage = new Date(sinceMs + 124.6 * 60_000).toISOString();
	const at = (min) => sinceMs + min * 60_000;
	withLedger(JSON.stringify({ 'claw-3': { since } }), (path) => {
		for (const m of [27, 57, 81]) {
			assert.equal(knownDownNodes({ path, now: at(m) }).get('claw-3')?.state, 'page-due', `+${m}`);
		}
		// The page never landed and the window closed: claw-3 is a finding again.
		assert.equal(knownDownNodes({ path, now: at(151) }).size, 0);
	});
	withLedger(JSON.stringify({ 'claw-3': { since, lastPage } }), (path) => {
		for (const m of [140, 678, 685, 687]) {
			assert.equal(knownDownNodes({ path, now: at(m) }).get('claw-3')?.state, 'paged', `+${m}`);
		}
	});
	withLedger(JSON.stringify({}), (path) => {
		// 00:41Z: runner-health had not seen it yet, so the first pass is held, not excused.
		assert.equal(knownDownNodes({ path, now: at(-3) }).size, 0);
	});
});

test('a record that is not an object (array, primitive, null) is ignored', () => {
	withLedger(JSON.stringify({ 'claw-9': 'offline', 'claw-5': null, 'claw-2': [1] }), (path) => {
		assert.equal(knownDownNodes({ path }).size, 0);
	});
});

test('an unparseable `since` is ignored even when `lastPage` is present', () => {
	withLedger(JSON.stringify({ 'claw-9': { since: 'not a date', lastPage: LAST_PAGE } }), (path) => {
		assert.equal(knownDownNodes({ path }).size, 0);
	});
});

test('a missing `since` falls back to `lastPage` rather than dropping the node', () => {
	withLedger(JSON.stringify({ 'claw-9': { lastPage: LAST_PAGE } }), (path) => {
		const down = knownDownNodes({ path });
		assert.equal(down.get('claw-9')?.since, LAST_PAGE);
	});
});

test('two down nodes are both reported, independently', () => {
	withLedger(
		JSON.stringify({
			'claw-9': { since: SINCE, lastPage: LAST_PAGE },
			'claw-5': { since: SINCE_B, lastPage: LAST_PAGE_B },
		}),
		(path) => {
			const down = knownDownNodes({ path });
			assert.equal(down.size, 2);
			assert.ok(down.has('claw-9'));
			assert.ok(down.has('claw-5'));
		}
	);
});

test('a mix of paged and not-yet-paged nodes reports only the paged one', () => {
	withLedger(
		JSON.stringify({
			'claw-9': { since: SINCE, lastPage: LAST_PAGE },
			'claw-5': { since: SINCE_B }, // seen offline, not yet 2h / still drained — no page
		}),
		(path) => {
			const down = knownDownNodes({ path });
			assert.equal(down.size, 1);
			assert.ok(down.has('claw-9'));
			assert.ok(!down.has('claw-5'));
		}
	);
});

// ── manager fix #3: a stale `lastPage` stops counting ──────────────────────

test('a 26h-old lastPage is NOT known-down — the writer may have stopped', () => {
	const now = Date.now();
	const staleSince = new Date(now - 30 * 60 * 60_000).toISOString();
	const staleLastPage = new Date(now - 26 * 60 * 60_000).toISOString();
	withLedger(
		JSON.stringify({ 'claw-9': { since: staleSince, lastPage: staleLastPage } }),
		(path) => {
			assert.equal(knownDownNodes({ path, now }).size, 0);
		}
	);
});

test('a 1h-old lastPage IS known-down — well inside the 24h re-page cadence', () => {
	const now = Date.now();
	const freshSince = new Date(now - 3 * 60 * 60_000).toISOString();
	const freshLastPage = new Date(now - 60 * 60_000).toISOString();
	withLedger(
		JSON.stringify({ 'claw-9': { since: freshSince, lastPage: freshLastPage } }),
		(path) => {
			const down = knownDownNodes({ path, now });
			assert.equal(down.size, 1);
			assert.ok(down.has('claw-9'));
		}
	);
});

test('KNOWN_DOWN_MAX_AGE_MS is the 24h re-page cadence plus one hour of slack', () => {
	assert.equal(KNOWN_DOWN_MAX_AGE_MS, 25 * 60 * 60_000);
});

test('a lastPage exactly at the bound counts; one past it does not', () => {
	const now = Date.now();
	const since = new Date(now - 30 * 60 * 60_000).toISOString();
	withLedger(
		JSON.stringify({
			'at-bound': { since, lastPage: new Date(now - KNOWN_DOWN_MAX_AGE_MS).toISOString() },
			'past-bound': {
				since,
				lastPage: new Date(now - KNOWN_DOWN_MAX_AGE_MS - 1000).toISOString(),
			},
		}),
		(path) => {
			const down = knownDownNodes({ path, now });
			assert.ok(down.has('at-bound'), 'exactly at the bound still counts');
			assert.ok(!down.has('past-bound'), 'one second past the bound does not');
		}
	);
});

/**
 * MUTATION (manager fix #3): dropping the staleness bound must fail this
 * file's own staleness tests — proven directly against the real module
 * rather than asserted only in prose, matching the style of the sanity test
 * below. (The actual revert/restore against the SOURCE is done by hand
 * during review, same as every other mutation check in this wave; this test
 * only pins the OBSERVABLE behaviour the bound must produce.)
 */
test('sanity: staleness is judged, not merely documented — a 26h-old page is excluded while a 1h-old one is not', () => {
	const now = Date.now();
	const since = new Date(now - 30 * 60 * 60_000).toISOString();
	withLedger(
		JSON.stringify({
			stale: { since, lastPage: new Date(now - 26 * 60 * 60_000).toISOString() },
			fresh: { since, lastPage: new Date(now - 60 * 60_000).toISOString() },
		}),
		(path) => {
			const down = knownDownNodes({ path, now });
			assert.equal(down.size, 1);
			assert.ok(down.has('fresh'));
			assert.ok(!down.has('stale'));
		}
	);
});

test('knownDownNote names the node, since, and the pager', () => {
	const line = knownDownNote({ node: 'claw-9', since: SINCE, pagedBy: PAGED_BY });
	assert.match(line, /claw-9/);
	assert.ok(line.includes(SINCE));
	assert.match(line, /runner-health/);
});

/**
 * MUTATION CHECK (§A item 4, read at the module level): a helper that
 * ALWAYS returns empty must be distinguishable from one that reads the
 * ledger. This is the gate every one of the "a down node is known-down"
 * tests above already is — if `knownDownNodes` were stubbed to return
 * `new Map()` unconditionally, the paged/two-node tests above would all
 * fail (0 !== 1, `.get(...)` undefined), and the "missing/malformed ledger"
 * and "not yet paged" tests would still pass (they expect `size === 0`
 * already). That asymmetry is the point: the safe direction costs nothing to
 * prove at the empty end and is the ONLY thing that can go wrong at the
 * non-empty end.
 */
test('sanity: a ledger with a real paged entry is never confused with an absent one', () => {
	withLedger(JSON.stringify({ 'claw-9': { since: SINCE, lastPage: LAST_PAGE } }), (path) => {
		assert.notEqual(knownDownNodes({ path }).size, 0);
	});
});
