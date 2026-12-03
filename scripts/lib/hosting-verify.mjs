/**
 * HOSTING VERIFY: which hosted tenants' homes the fleet should put back, from
 * one `fleet hosting --check --json` (fleet-manager#31).
 *
 * `--check` reads every declared slice from the node: the units, the cgroup
 * limits, the home files (the tokenless `.npmrc` among them), CI's headroom
 * and ranking, the port. Until 2026-10-31 nothing ran it on a schedule, so a
 * tenant's `.npmrc` going missing surfaced as the tenant's next deploy failing
 * with a 401 (#28).
 *
 * THE REPAIR IS `--reassert`: the node side of the slice again, from its
 * record, the record untouched. It is idempotent and restarts the tenant only
 * when a unit's text changed, so it is safe to run on anything not
 * guaranteed. What it cannot fix it does not try:
 *   - a node that did not answer is UNREADABLE: "could not look" is never
 *     "fine", and never a reason to write to the node either;
 *   - a tenant that is not registered has no spec to re-deploy from;
 *   - a slice past its end belongs to `--remove` (the hosting converger's).
 *
 * A GUARANTEED slice is re-asserted only for an advisory the re-assert repairs
 * (`REASSERT_REPAIRS`, node-resources.ts): CI's line moved under a tier-1
 * guarantee that changed (Garage's, 2026-12-03). That line is the node's, so
 * one re-assert per node, and none where a not-guaranteed slice's re-assert
 * already writes it.
 */
import { REASSERT_REPAIRS } from '../../dist/lib/node-resources.js';
import { lapsed as pastEnd } from '../../dist/runners/hosting-record.js';

/** Categories the node side cannot repair: there is nothing to re-deploy, or no node to deploy to. */
const NOT_REPAIRABLE = new Set(['hosting-unobserved', 'hosting-tenant']);

const whyOf = (row, cls, only = () => true) =>
	(row.findings ?? [])
		.filter((f) => f.class === cls && only(f))
		.map((f) => `${f.category}: ${f.why}`)
		.join('; ');
const blockingWhy = (row) => whyOf(row, 'blocking');
const repairableAdvice = (f) => REASSERT_REPAIRS.has(f.category);

/**
 * Sort `--check`'s rows. `facet` is `hosting:<tenant>`, the hosting
 * converger's own facet name, so a page names the tenant the same way.
 *
 * `repair` items with `advisory: true` are guaranteed slices re-asserted for
 * an advisory alone; one still there afterwards stays an advisory.
 *
 * @param {Array<{node: string, declared?: {tenant?: string}, until?: string|null, state: string, findings?: Array<{class: string, category: string, why: string}>}>} rows
 * @param {number} nowMs
 */
export function planVerify(rows, nowMs) {
	const repair = [];
	const unreadable = [];
	const unrepairable = [];
	const lapsed = [];
	const advised = [];
	for (const row of rows) {
		if (row.state === 'guaranteed') {
			const before = whyOf(row, 'advisory', repairableAdvice);
			const tenant = row.declared?.tenant ?? '?';
			if (before && !pastEnd(row, nowMs))
				advised.push({
					node: row.node,
					tenant,
					facet: `hosting:${tenant}`,
					before,
					advisory: true,
				});
			continue;
		}
		const tenant = row.declared?.tenant ?? '?';
		const item = { node: row.node, tenant, facet: `hosting:${tenant}`, before: blockingWhy(row) };
		const categories = new Set(
			(row.findings ?? []).filter((f) => f.class === 'blocking').map((f) => f.category)
		);
		if (categories.has('hosting-unobserved')) unreadable.push(item);
		// A shrink never lapses: it is still the full slice, so it is repaired like one.
		else if (pastEnd(row, nowMs)) lapsed.push(item);
		else if ([...categories].some((c) => NOT_REPAIRABLE.has(c))) unrepairable.push(item);
		else repair.push(item);
	}
	for (const item of advised) if (!repair.some((r) => r.node === item.node)) repair.push(item);
	return { repair, unreadable, unrepairable, lapsed };
}
