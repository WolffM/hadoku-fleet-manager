/**
 * preflight's LAN-RESERVATION signal — split out of `preflight.mjs` (wave 5s
 * lane D, 800-line ceiling). See that file's header for the full "FOUR
 * SIGNALS" context; this is the fifth, added later. Every function here is
 * pure, same contract as the rest of preflight: the I/O (reading interfaces,
 * `ssh -G`, the manifest's `lan` record) lives in `check-fleet-preflight.mjs`.
 *
 * Re-exported from `preflight.mjs`, so nothing outside this pair of files
 * needs to know the split happened.
 */
import { BLOCKING } from './preflight.mjs';
import { isIpv4 } from './node-interfaces.mjs';
import { judgeProbe } from './lan-pin-judge.mjs';
import { judgeGateway } from './gateway-status.mjs';

/**
 * A node whose LAN address is not pinned by a gateway reservation, or `null`.
 *
 * WHY THIS IS A PREFLIGHT SIGNAL. hokon reaches every claw by a LAN IP in
 * `~/.ssh/config`, and that IP is a DHCP lease. The gateway's own "auto
 * reservation" is not durable: claw-1 moved .68 -> .122 between 2026-09-07 and
 * 2026-10-11 with it switched on (#65). A moved lease reads as a dead node in
 * every gate at once, and a node hosting a service is stranded until someone
 * re-enrols it. Manual reservations were set for every claw on 2026-10-11; the
 * failure left is a NEW node nobody reserved, which is why a missing record is
 * blocking rather than advisory — the operator's words were "we cannot forget".
 *
 * WHAT IT CAN AND CANNOT SEE. The reservation table is behind the gateway's
 * admin login, which nothing here holds. So the record (`machines[node].lan`,
 * written by `fleet lan-reserve --write`) is the operator's DECLARATION that the
 * reservation exists, and this reads the BOX to check the declaration still
 * describes it: the recorded MAC is present, holds the recorded IP, and ssh
 * reaches the node there. A reservation that was never made shows up as
 * `drifted` the first time the lease moves — late, but never silent.
 *
 * @param probe          `{node, ok, error?, ifaces?}` — `parseInterfaces` output.
 * @param record         `machines[node].lan`, or undefined.
 * @param sshResolvesTo  `ssh -G <node>`'s hostname, or null.
 * @param suggestion     `proposeLanRecord` over the same probe, for the fix line.
 */
export function lanReservationFinding(probe, record, sshResolvesTo, suggestion = null) {
	const node = probe.node;
	const base = { category: 'lan-reservation', node, class: BLOCKING };
	if (!probe.ok) {
		return {
			...base,
			status: 'unreachable',
			why: `${node}'s interfaces could not be read to check its LAN reservation: ${probe.error}.`,
		};
	}
	const reserveHint = suggestion
		? ` Reserve ${suggestion.mac} -> ${suggestion.ip} on the gateway (Advanced -> DHCP ` +
			`Reservation; delete any Auto row for that MAC first), then run ` +
			`\`fleet lan-reserve --machine ${node} --write\`.`
		: ' No interface on it holds an IPv4 address, so there is nothing to reserve yet.';
	if (!record?.mac || !record?.ip) {
		return {
			...base,
			status: 'unrecorded',
			why: `${node} has no gateway reservation on record (machines.${node}.lan), so its LAN address is a DHCP lease that can move.${reserveHint}`,
		};
	}
	const mac = String(record.mac).toLowerCase();
	const iface = (probe.ifaces ?? []).find((i) => i.mac?.toLowerCase() === mac);
	if (!iface) {
		return {
			...base,
			status: 'nic-missing',
			why: `${node}'s reservation names ${mac}, and no interface on the box has that MAC — the NIC was replaced or the record is wrong.${reserveHint}`,
		};
	}
	if (!iface.ipv4) {
		return {
			...base,
			status: 'no-address',
			why: `${node}'s reserved interface ${iface.name} (${mac}) holds no IPv4 address — cable out or radio down — so the node is not on its address of record ${record.ip}.`,
		};
	}
	if (iface.ipv4 !== record.ip) {
		return {
			...base,
			status: 'drifted',
			why: `${node}'s ${iface.name} (${mac}) holds ${iface.ipv4}, not its reserved ${record.ip}: the gateway reservation is missing or names another address. Fix the row on the gateway, or re-record with \`fleet lan-reserve --machine ${node} --write\` if the new address is intended.`,
		};
	}
	if (isIpv4(sshResolvesTo) && sshResolvesTo !== record.ip) {
		return {
			...base,
			status: 'ssh-mismatch',
			why: `ssh resolves ${node} to ${sshResolvesTo}, but its reserved address is ${record.ip} — the fleet is reaching it on an address nothing pins. Point its ~/.ssh/config HostName at ${record.ip}.`,
		};
	}
	return null;
}

/** {@link lanReservationFinding} over every probed node, findings only. */
export function lanReservationFindings(probes, records, resolved, suggestions = {}) {
	return probes
		.map((p) =>
			lanReservationFinding(
				p,
				records[p.node],
				resolved[p.node] ?? null,
				suggestions[p.node] ?? null
			)
		)
		.filter(Boolean);
}

/**
 * A node that would lose its LAN address at the next power cut, or `null`: the
 * nightly half of `fleet lan-pin` (2026-11-30). The converger is operator-run;
 * this is what notices a node it never reached — a new one, or a conf someone
 * rewrote — before the outage does.
 *
 * QUIET BY WHERE IT LIVES. `ci:fleet-preflight` is an ADVISORY job in
 * mgmt-api, so this is a morning line, never a page. Every one of its
 * findings, "could not look" included, is BLOCKING inside that job and so
 * gets read; preflight's own ADVISORY class reaches nobody.
 *
 * @param node    the node's name.
 * @param read    `{target, probe}` from `lanTarget` + `parseProbe`, or
 *                `{skip: true}` for a node with no `lan` record (the
 *                lan-reservation finding already names that one), or
 *                `{ok: false, error}` when the probe could not run, or
 *                `{ok: false, status: 'unconfigured', error}` for a record
 *                with no usable `ip`/`iface`.
 * @param deny    `denyList(manifest)`.
 */
export function lanPinFinding(node, read, deny) {
	if (read.skip) return null;
	const base = { category: 'lan-pin', node, class: BLOCKING };
	if (!read.ok)
		return {
			...base,
			status: read.status ?? 'unreachable',
			why:
				read.status === 'unconfigured'
					? `${node}'s LAN record cannot be pinned: ${read.error}.`
					: `${node}'s DHCP client could not be read to check its LAN pin: ${read.error}.`,
		};
	const { drift, findings, repair } = judgeProbe(read.probe, read.target, deny);
	if (findings.length)
		return {
			...base,
			status: 'needs-hand',
			why: `${node} (${read.target.iface}, ${read.target.ip}): ${findings.join('; ')}.`,
		};
	if (drift.length)
		return {
			...base,
			status: 'drift',
			why:
				`${node} would not ${
					repair.dhcp
						? `keep ${read.target.ip} through a gateway reset`
						: 'rejoin the tailnet on its own after one'
				}: ${drift.join('; ')}. ` + `Fix: \`fleet lan-pin --machine ${node} --confirm\`.`,
		};
	return null;
}

/**
 * The gateway's settings the garage bridge depends on (`gateway-status.mjs`),
 * one finding per problem. A bridge finding has no `node`, so a drain never
 * defers it: the bridge is the whole fleet's. A node-address finding carries
 * its `node`, so a drained node's is deferred and the backstop's is advisory,
 * like every other per-node finding.
 *
 * @param pages  `{radios, devices}`: each page's text or `{error}`, or
 *               `{error}` alone when the manifest declares no gateway.
 * @param cfg    `gatewayConfig(manifest)` when it succeeded.
 */
export function gatewayFindings(pages, cfg) {
	const base = { category: 'lan-gateway', class: BLOCKING };
	if (pages.error) return [{ ...base, status: 'unconfigured', why: pages.error }];
	return judgeGateway(pages, cfg).map((p) => ({ ...base, ...p }));
}
