/**
 * `fleet bootcamp`'s per-node report printer — split out of
 * scripts/bootcamp.mjs (wave 5p lane D) so the CLI stays under the 800-line
 * ceiling. Takes the CLI's flags and run-scoped state through `ctx`; never
 * imports the CLI.
 */
import { isSeedFinding } from './capability-seeds.mjs';
import { INCONCLUSIVE_PAGE_AFTER } from './bootcamp-schedule.mjs';

/**
 * The miss streak that lets `i` stay a warning, or null when it pages: only a
 * retried measurement, only with a streak the ledger counted, only below the
 * threshold. A ledger that could not count (`streaks` null) pages, as before.
 */
function graceFor(ctx, name, i) {
	// Skipped for prod work (bootcamp-idle): policy, not a busy node. Never pages.
	if (i.prodSkip) return { prodSkip: true };
	const streak = i.retry ? ctx.inconclusiveStreaks?.[name]?.[i.id] : null;
	return streak && streak.nights < INCONCLUSIVE_PAGE_AFTER ? streak : null;
}

function streakNote(ctx, name, i) {
	const s = i.retry ? ctx.inconclusiveStreaks?.[name]?.[i.id] : null;
	return s ? `; inconclusive ${s.nights} night(s) running since ${s.since.slice(0, 10)}` : '';
}

export function printReport(ctx) {
	const { report, toolResults, seedResultsByNode, WRITE, log } = ctx;
	for (const [name, r] of Object.entries(report).sort()) {
		const failedTools = (toolResults[name] ?? []).filter((t) => t.action === 'failed');
		const seedFindings = (seedResultsByNode[name] ?? []).filter((s) => isSeedFinding(s.status));
		// Under `--write` an unjudged measurement is a run that was asked to record
		// and could not look; without it, nothing was going to be recorded anyway.
		// One busy night is a warning; a streak of them is (fleet-manager#109).
		const heldOut = WRITE ? r.inconclusive.filter((i) => !graceFor(ctx, name, i)) : [];
		const verdict =
			r.unearned.length ||
			r.blocked.length ||
			failedTools.length ||
			seedFindings.length ||
			heldOut.length ||
			r.idleHold?.undrainFailed
				? 'FAILS'
				: 'PASSES';
		log(`\n── ${name}  ${verdict}`);
		for (const t of toolResults[name] ?? []) {
			if (t.action === 'failed') {
				ctx.finding(name, 'tool-failed', `${t.id}: ${t.detail}`);
				log(`   TOOL FAILED: ${t.id} — ${t.detail}`);
			} else if (t.action === 'installed') log(`   installed: ${t.id} — ${t.detail}`);
			else if (t.action === 'advisory') log(`   advisory: ${t.detail}\n     ${t.fix}`);
		}
		for (const s of seedResultsByNode[name] ?? []) {
			if (s.status === 'seeded') {
				log(`   seeded:    ${s.id} — ${s.proof} (pin ${s.pin}, ${s.freeMb} MiB free)`);
			} else if (isSeedFinding(s.status)) {
				ctx.finding(name, 'seed-failed', `${s.id}: ${s.reason}`);
				log(`   SEED FAILED: ${s.id} — ${s.reason}`);
			} else if (s.status === 'busy') {
				log(`   seed skipped: ${s.id} — a Runner.Worker is live`);
			}
		}
		if (r.prereqs.length) {
			log(`   proven:    ${r.prereqs.map((p) => `${p.id} (${p.detail})`).join(', ')}`);
		}
		if (r.earned.length) log(`   earned:    ${r.earned.join(', ')}`);
		for (const p of r.jobProofs) log(`   ${p.line}`);
		for (const u of r.unearned) {
			ctx.finding(name, 'unearned', `${u.id}: declared here but the probe says: ${u.detail}`);
			log(`   UNEARNED:  ${u.id} — declared here but the probe says: ${u.detail}`);
			log(`              work routes here on that label and fails on arrival.`);
		}
		for (const b of r.blocked) {
			ctx.finding(
				name,
				'blocked',
				`${b.id}: a toolchain prerequisite this node fails: ${b.detail}`
			);
			log(`   BLOCKED:   ${b.id} — a toolchain prerequisite this node fails: ${b.detail}`);
			log(`              it should not be carrying general CI until this passes.`);
		}
		for (const n of r.notEarned) {
			// Deliberately lower-case and uncounted: the UPPER-CASE lines above are
			// faults, this is the reason behind an absence.
			log(`   not earned: ${n.id} — ${n.detail}`);
		}
		if (r.idleHold?.status === 'measured') {
			log(
				`   idle re-measure: ${r.idleHold.capabilities.join(', ')} — ` +
					(r.idleHold.heldBy === 'bootcamp'
						? 'drained, waited out, re-measured, undrained'
						: "waited out under someone else's drain (left in place), re-measured")
			);
		}
		if (r.idleHold?.undrainFailed) {
			ctx.finding(
				name,
				'still-drained',
				`bootcamp could not lift its own idle-measurement drain: ${r.idleHold.undrainFailed}`
			);
			log(
				`   STILL DRAINED: bootcamp could not lift its own idle-measurement drain: ${r.idleHold.undrainFailed}`
			);
			log(`              the node is out of service until \`fleet drain ${name} --undo\`.`);
		}
		for (const d of r.deferred ?? []) {
			log(`   benchmark not due: ${d.id} — next ${d.nextOn}; previous record kept (${d.kept})`);
		}
		for (const i of r.inconclusive) {
			// LOUD, and never a verdict: the record on disk stands for this capability.
			const kept = `previous record kept (${i.kept})`;
			const grace = WRITE ? graceFor(ctx, name, i) : null;
			if (grace?.prodSkip) {
				const why = `${i.id}: ${i.reason}; ${kept}`;
				ctx.warn(name, 'inconclusive', why);
				log(`   NOT RE-MEASURED (prod work): ${why}`);
			} else if (grace) {
				const why = `${i.id}: ${i.reason}; ${kept}; night ${grace.nights} of ${INCONCLUSIVE_PAGE_AFTER} before it is a finding, retried tomorrow`;
				ctx.warn(name, 'inconclusive', why);
				log(`   INCONCLUSIVE (warning): ${why}`);
			} else if (WRITE) {
				ctx.finding(
					name,
					'inconclusive',
					`${i.id}: ${i.reason}; ${kept}${streakNote(ctx, name, i)}`
				);
				log(`   INCONCLUSIVE: ${i.id} — ${i.reason}; ${kept}${streakNote(ctx, name, i)}`);
				log(
					`              nothing new was written for it: a busy measurement neither earns nor strips.`
				);
			} else {
				log(`   not judged: ${i.id} — ${i.reason}; ${kept}`);
				log(
					`              read-only run, nothing recorded; \`--write\` drains the node to re-measure idle.`
				);
			}
		}
		for (const u of r.unclaimed) {
			// NO LONGER "capacity the fleet cannot route to". Since the mint and the
			// reconciler derive a node's label offer from `$capabilities.earned`
			// (`nodeOffer`, issue #19), a proven label IS routed to without anybody
			// declaring it. This line records which ones arrived that way.
			log(
				`   unclaimed: ${u} — proven here, declared nowhere; routed from \`earned\`, not a label.`
			);
		}
		for (const id of r.unprobed) {
			ctx.finding(name, 'unprobed', `${id}: required of every node, and the probe never answered`);
			log(`   UNPROBED:  ${id} — required of every node, and the probe never answered.`);
			log(`              The manifest and capability-probe.sh disagree about what exists.`);
		}
		if (!r.prereqs.length && !r.earned.length && !r.unearned.length && !r.blocked.length) {
			// Nothing proven AND nothing failed means the probe told us nothing at all.
			ctx.finding(name, 'no-evidence', 'the probe returned no verdict for any declared capability');
			log(`   NO EVIDENCE: the probe returned no verdict for any declared capability.`);
		}
	}
}
