/**
 * known-down: which fleet nodes runner-health's per-node offline alert is
 * already handling (paged, or on its 2 h page clock), so an ssh-sweep gate
 * names the node instead of paging it again.
 *
 * The implementation and its reasoning live in `src/lib/known-down.ts`, so the
 * in-process jobs (`scheduled-converger.ts`, `claw-reboot.ts`) and the gates
 * here read one definition (fleet-manager#256).
 */
export {
	KNOWN_DOWN_MAX_AGE_MS,
	PAGE_DUE_MS,
	PAGED_BY,
	knownDownLedgerPath,
	knownDownNodes,
	knownDownNote,
} from '../../dist/lib/known-down.js';
