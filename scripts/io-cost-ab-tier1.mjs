#!/usr/bin/env node
/**
 * io-cost-ab-tier1: does enforcing io.weight on a CLAW's root disk keep tier 1
 * (Garage and the hosted tenants) from stalling under a CI write burst,
 * without stalling CI? (claw-resource-ranks-2026-12-02, step 2)
 *
 * The claw's twin of io-cost-ab.mjs, which asks hokon's question (the desktop
 * against agent sessions). On a claw the parties are different: tier 1 is the
 * TOP-LEVEL `garage.slice` and `hosting.slice`, at `TIER1_IO_WEIGHT` against
 * CI's default 100 in `user.slice` (step 2a declared both), and Garage's
 * metadata sits on the root disk CI builds on. So:
 *
 *   OFF / ON   what enforces the weights on the root disk(s), by `--mode`:
 *              `iocost` (default) io.cost off / on through scripts/io-cost.sh's
 *              own verbs (ctrl=auto, the kernel's model, no latency targets);
 *              `qos` io.cost on with latency targets (ctrl=user, p95 read
 *              under `--rlat`, write under `--wlat` microseconds); `bfq` the
 *              BFQ scheduler in place of the one found, tier 1's io.bfq.weight
 *              set to its io.weight. All through the admin role's `sudo -n`
 *              over ssh: nothing is installed, no grant is added, and every
 *              switch is read back. The tier-1 weights are the node's.
 *   burst      every window, the SAME CI write load, started exactly as a CI job
 *              is (`ciShapedScript`: the CI user's runners.slice, CI's memory
 *              ceiling, OOMScoreAdjust): fio, sequential 1 MiB writes over two
 *              files with an fsync every 64, for the window. Its own bandwidth
 *              is CI's pace.
 *   probe      once a second, a 4k O_DIRECT read and a 4k write + fsync on the
 *              filesystem of Garage's `metadata_dir`, in a transient scope IN
 *              garage.slice, so the kernel charges it as it charges Garage.
 *   tier 1     garage.slice's and hosting.slice's own io.pressure over the window.
 *
 * SHIPS only when the probe's write+fsync p99 falls, tier 1's io.pressure does
 * not rise past the noise band (`--band` and 1 point), and CI keeps at least
 * `--floor` of its OFF pace. It switches io.cost only for the windows and puts
 * back the state it found, also on SIGINT/SIGTERM. Nothing is persisted.
 *
 *   node scripts/io-cost-ab-tier1.mjs <node> [--windows 6] [--seconds 300]
 *        [--settle 30] [--floor 0.25] [--band 0.25] [--mode iocost|qos|bfq]
 *        [--rlat 5000] [--wlat 10000] [--dry-run] [--json]
 *
 * `--dry-run` reads the node and prints what would run; it switches nothing.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { keepStdoutWhole } from './lib/emit.mjs';
import { isMain } from './lib/is-main.mjs';
import { loadManifest, runOn } from './lib/fleet-exec.mjs';
import { ciShapedScript } from '../dist/runners/ci-unit-properties.js';
import { percentile } from './io-cost-ab.mjs';
import { GARAGE_RESOURCES, TIER1_IO_WEIGHT, ciCeilingMb } from '../dist/lib/node-resources.js';

const HERE = dirname(fileURLToPath(import.meta.url));
/** The tier-1 cgroups whose pressure is judged, both top-level. */
export const TIER1_CGROUPS = [GARAGE_RESOURCES.slice, 'hosting.slice'];
const PROBE_DIR = '/var/lib/fleet-io-cost-ab';
const PROBE_FILE_MB = 16;
const BAND_PRESSURE_PTS = 1;

/** `KEY value` lines into a map (the first space splits). */
const lines = (text) => {
	const m = new Map();
	for (const l of String(text).split('\n')) {
		const i = l.indexOf(' ');
		if (i > 0) m.set(l.slice(0, i), l.slice(i + 1));
	}
	return m;
};

/**
 * The node's facts before anything runs: the root disks and their io.cost
 * state, each tier-1 cgroup's io.weight, Garage's metadata filesystem, fio.
 */
export const PREFLIGHT_SH = String.raw`set -u
src=$(findmnt -no SOURCE / | head -n1 | sed 's/\[.*//')
echo "disks $(lsblk -snro MAJ:MIN,TYPE "$src" | awk '$2=="disk"{printf "%s ", $1}')"
echo "qos $(tr '\n' ';' < /sys/fs/cgroup/io.cost.qos)"
for d in $(lsblk -snro MAJ:MIN,TYPE "$src" | awk '$2=="disk"{print $1}'); do echo "sched.$d $(sed 's/.*\[\(.*\)\].*/\1/' /sys/dev/block/$d/queue/scheduler)"; done
for c in ${TIER1_CGROUPS.join(' ')}; do echo "weight.$c $(head -n1 /sys/fs/cgroup/$c/io.weight 2>/dev/null)"; done
meta=$(sed -n 's/^metadata_dir *= *"\(.*\)"/\1/p' /etc/garage.toml 2>/dev/null)
echo "meta $meta"
echo "metafs $(sudo -n findmnt -no SOURCE -T "$meta" 2>/dev/null)"
echo "rootfs $(findmnt -no SOURCE -T / 2>/dev/null)"
echo "fio $(command -v fio)"
echo "memTotalMb $(awk '/^MemTotal:/{print int($2/1024)}' /proc/meminfo)"
echo "end 1"
`;

/**
 * What the A/B needs from PREFLIGHT_SH's answer, or `why` it cannot run.
 * The probe must hit the disk CI builds on, so Garage's metadata must be on
 * the root filesystem; tier 1 must carry its weights, or ON proves nothing.
 */
export function readPreflight(text) {
	const m = lines(text);
	if (m.get('end') !== '1') return { why: 'the node did not finish answering' };
	const disks = (m.get('disks') ?? '').trim().split(/\s+/).filter(Boolean);
	if (!disks.length) return { why: 'no whole disk found under /' };
	const qos = m.get('qos') ?? '';
	const on = disks.filter((d) => new RegExp(`(^|;)${d} [^;]*enable=1`).test(qos));
	const state = on.length === disks.length ? 'on' : on.length === 0 ? 'off' : 'mixed';
	const light = TIER1_CGROUPS.filter((c) => m.get(`weight.${c}`) !== `default ${TIER1_IO_WEIGHT}`);
	if (light.length)
		return {
			why: `${light.map((c) => `${c} io.weight reads "${m.get(`weight.${c}`) ?? ''}"`).join(', ')}, not default ${TIER1_IO_WEIGHT}: ON would weigh tier 1 level with CI`,
		};
	if (!m.get('meta'))
		return { why: 'no metadata_dir in /etc/garage.toml: this node is not a zone' };
	if (m.get('metafs') !== m.get('rootfs'))
		return {
			why: `Garage's metadata is on ${m.get('metafs')}, not the root filesystem CI builds on`,
		};
	if (!m.get('fio')) return { why: 'fio is not installed' };
	const memTotalMb = Number(m.get('memTotalMb'));
	const sched = Object.fromEntries(disks.map((d) => [d, m.get(`sched.${d}`) ?? '']));
	return { disks, state, sched, meta: m.get('meta'), memTotalMb };
}

/**
 * The shell that puts the root disks in `want` (`on`/`off`) for `mode`, and
 * fails unless it reads back. `sched` is the scheduler each disk had, which
 * `bfq`'s OFF puts back; `qos` holds the latency targets in microseconds.
 */
export function switchSh(mode, want, disks, { sched = {}, rlat = 5000, wlat = 10000 } = {}) {
	if (!['on', 'off'].includes(want)) throw new Error(`no state ${want}`);
	if (mode === 'iocost') return ioCostVerbSh(want);
	const lines = ['set -eu', 'Q=/sys/fs/cgroup/io.cost.qos'];
	if (mode === 'qos') {
		for (const d of disks) {
			const line =
				want === 'on'
					? `${d} enable=1 ctrl=user rpct=95.00 rlat=${rlat | 0} wpct=95.00 wlat=${wlat | 0} min=1.00 max=10000.00`
					: `${d} enable=0 ctrl=auto`;
			const check = want === 'on' ? 'enable=1 ctrl=user' : 'enable=0 ctrl=auto';
			lines.push(
				`echo '${line}' | sudo -n tee $Q >/dev/null`,
				`awk '$1=="${d}"' $Q | grep -q '${check}' || { echo "${d}: wrote ${check}, reads $(awk '$1=="${d}"' $Q)" >&2; exit 1; }`
			);
		}
		return lines.join('\n') + '\n';
	}
	if (mode === 'bfq') {
		if (want === 'on') lines.push('sudo -n modprobe bfq');
		for (const d of disks) {
			const to = want === 'on' ? 'bfq' : sched[d];
			if (!/^[\w-]+$/.test(to ?? '')) throw new Error(`no scheduler to put back on ${d}`);
			lines.push(
				`echo ${to} | sudo -n tee /sys/dev/block/${d}/queue/scheduler >/dev/null`,
				`grep -q '\\[${to}\\]' /sys/dev/block/${d}/queue/scheduler || { echo "${d}: wrote ${to}, reads $(cat /sys/dev/block/${d}/queue/scheduler)" >&2; exit 1; }`
			);
		}
		if (want === 'on')
			for (const c of TIER1_CGROUPS)
				lines.push(
					`w=$(sed -n 's/^default //p' /sys/fs/cgroup/${c}/io.weight)`,
					`echo "$w" | sudo -n tee /sys/fs/cgroup/${c}/io.bfq.weight >/dev/null`,
					`grep -q "^default $w$" /sys/fs/cgroup/${c}/io.bfq.weight || { echo "${c}: io.bfq.weight reads $(head -n1 /sys/fs/cgroup/${c}/io.bfq.weight), not $w" >&2; exit 1; }`
				);
		return lines.join('\n') + '\n';
	}
	throw new Error(`no mode ${mode}`);
}

/** io-cost.sh run as root with one verb, its text sent along (nothing installed). */
export function ioCostVerbSh(verb, ioCostText = readFileSync(join(HERE, 'io-cost.sh'), 'utf8')) {
	if (!['on', 'off', 'status'].includes(verb)) throw new Error(`no io-cost verb ${verb}`);
	return `t=$(mktemp)\ncat > "$t" <<'IOCOST_EOF'\n${ioCostText}\nIOCOST_EOF\nsudo -n bash "$t" ${verb}; rc=$?\nrm -f "$t"\nexit $rc\n`;
}

/** The CI burst's command: fio for `seconds`, its JSON result to `out`. */
export const burstCommand = (seconds, out) =>
	[
		'd=$HOME/.cache/io-ab-burst; mkdir -p "$d";',
		`fio --name=ci-burst --directory="$d" --rw=write --bs=1M --size=2G --numjobs=2`,
		`--time_based --runtime=${seconds} --fsync=64 --end_fsync=1 --group_reporting`,
		`--output-format=json --output=${out};`,
		'rm -rf "$d"',
	].join(' ');

/**
 * One window's measurement, in ONE ssh so its clock is the node's: tier 1's
 * io.pressure, the probe in garage.slice for `seconds`, tier 1's again.
 */
export function windowSh(seconds) {
	const snap = (tag) =>
		TIER1_CGROUPS.map(
			(c) =>
				`awk -v k="${tag}.${c}" '{split($5,t,"="); print k"."$1" "t[2]}' /sys/fs/cgroup/${c}/io.pressure`
		).join('\n');
	const loop = [
		'cat /proc/self/cgroup | sed "s/^/cgroup /"',
		`end=$(( $(date +%s) + ${seconds} ))`,
		'while [ "$(date +%s)" -lt "$end" ]; do',
		'  t0=$(date +%s%N)',
		`  r=$(LC_ALL=C dd if=${PROBE_DIR}/read.bin of=/dev/null bs=4k count=1 skip=$((RANDOM % ${(PROBE_FILE_MB * 256) | 0})) iflag=direct 2>&1 | sed -n "s/.*copied, \\([0-9.e+-]*\\) s.*/\\1/p")`,
		`  w=$(LC_ALL=C dd if=/dev/zero of=${PROBE_DIR}/write.bin bs=4k count=1 conv=notrunc,fsync 2>&1 | sed -n "s/.*copied, \\([0-9.e+-]*\\) s.*/\\1/p")`,
		'  echo "probe ${r:-x} ${w:-x}"',
		'  rest=$(( 1000 - ($(date +%s%N) - t0) / 1000000 ))',
		'  [ "$rest" -gt 0 ] && sleep "0.$(printf %03d "$rest")"',
		'done',
	].join('\n');
	return [
		'set -u',
		`sudo -n mkdir -p ${PROBE_DIR}`,
		`[ -s ${PROBE_DIR}/read.bin ] || sudo -n dd if=/dev/urandom of=${PROBE_DIR}/read.bin bs=1M count=${PROBE_FILE_MB} oflag=direct status=none`,
		snap('a'),
		`echo "t0 $(date +%s%N)"`,
		`sudo -n systemd-run --slice=${GARAGE_RESOURCES.slice} --scope --quiet --collect -- bash -c '${loop.replace(/'/g, `'\\''`)}'`,
		`echo "t1 $(date +%s%N)"`,
		snap('b'),
		'echo "end 1"',
	].join('\n');
}

/**
 * WINDOW_SH's answer: tier 1's io.pressure some/full over the window (% of
 * time), and the probe's p50/p99 (ms), or `why`. A probe that did not run in
 * garage.slice measured the wrong party and is refused.
 */
export function readWindow(text) {
	const out = String(text).split('\n');
	const kv = lines(text);
	if (kv.get('end') !== '1') return { why: 'the window did not finish' };
	const cg = kv.get('cgroup') ?? '';
	if (!cg.includes(`/${GARAGE_RESOURCES.slice}/`))
		return { why: `the probe ran in ${cg || 'no cgroup'}, not under ${GARAGE_RESOURCES.slice}` };
	const us = (Number(kv.get('t1')) - Number(kv.get('t0'))) / 1000;
	if (!(us > 0)) return { why: 'the window has no clock' };
	const pct = (k) => {
		const a = Number(kv.get(`a.${k}`));
		const b = Number(kv.get(`b.${k}`));
		return Number.isFinite(a) && Number.isFinite(b) ? Math.round(((b - a) / us) * 1000) / 10 : null;
	};
	const tier1 = Object.fromEntries(
		TIER1_CGROUPS.map((c) => [c, { some: pct(`${c}.some`), full: pct(`${c}.full`) }])
	);
	const samples = out
		.filter((l) => l.startsWith('probe '))
		.map((l) => l.split(' ').slice(1).map(Number));
	const ok = samples.filter(([r, w]) => Number.isFinite(r) && Number.isFinite(w));
	if (ok.length < Math.max(1, samples.length / 2))
		return { why: `the probe failed ${samples.length - ok.length} of ${samples.length} samples` };
	const ms = (xs, p) =>
		Math.round(
			percentile(
				xs.map((x) => x * 1000),
				p
			) * 10
		) / 10;
	return {
		seconds: Math.round(us / 1e5) / 10,
		tier1,
		tier1Some: Math.round(TIER1_CGROUPS.reduce((n, c) => n + (tier1[c].some ?? 0), 0) * 10) / 10,
		probe: {
			samples: samples.length,
			fails: samples.length - ok.length,
			writeP50: ms(
				ok.map((s) => s[1]),
				50
			),
			writeP99: ms(
				ok.map((s) => s[1]),
				99
			),
			readP99: ms(
				ok.map((s) => s[0]),
				99
			),
		},
	};
}

/** fio's JSON (group_reporting): the burst's write bandwidth in MB/s, or null. */
export function burstMBps(fioJson) {
	try {
		const j = JSON.parse(String(fioJson).slice(String(fioJson).indexOf('{')));
		const bw = j?.jobs?.[0]?.write?.bw_bytes;
		return Number.isFinite(bw) ? Math.round((bw / 1e6) * 10) / 10 : null;
	} catch {
		return null;
	}
}

const mean = (xs) => {
	const v = xs.filter((x) => typeof x === 'number');
	return v.length ? Math.round((v.reduce((a, b) => a + b, 0) / v.length) * 10) / 10 : null;
};

/** The verdict over all windows: see the header for what ships. */
export function verdict(windows, floor = 0.25, band = 0.25) {
	const by = (s) => windows.filter((w) => w.state === s);
	if (!by('off').length || !by('on').length)
		return { ships: null, why: 'needs at least one window in each state' };
	const m = (ws) => ({
		probeWriteP99: mean(ws.map((w) => w.probe.writeP99)),
		probeReadP99: mean(ws.map((w) => w.probe.readP99)),
		tier1Some: mean(ws.map((w) => w.tier1Some)),
		ciMBps: mean(ws.map((w) => w.ciMBps)),
	});
	const off = m(by('off'));
	const on = m(by('on'));
	const kept = off.ciMBps ? Math.round((on.ciMBps / off.ciMBps) * 100) / 100 : null;
	const reasons = [];
	if (!(on.probeWriteP99 < off.probeWriteP99))
		reasons.push(
			`Garage's write+fsync p99 did not fall (${off.probeWriteP99} -> ${on.probeWriteP99} ms)`
		);
	if (!(on.tier1Some <= off.tier1Some * (1 + band) + BAND_PRESSURE_PTS))
		reasons.push(`tier 1's io.pressure rose past the band (${off.tier1Some}% -> ${on.tier1Some}%)`);
	if (kept === null) reasons.push('CI had no measured pace while OFF');
	else if (kept < floor)
		reasons.push(
			`CI kept ${Math.round(kept * 100)}% of its OFF pace, under the ${Math.round(floor * 100)}% floor`
		);
	return {
		ships: reasons.length === 0,
		why: reasons.length
			? reasons.join('; ')
			: "Garage's p99 fell, tier 1 held within the band, and CI kept its floor",
		off,
		on,
		ciKept: kept,
	};
}

function args(argv) {
	const o = {
		node: null,
		windows: 6,
		seconds: 300,
		settle: 30,
		floor: 0.25,
		band: 0.25,
		mode: 'iocost',
		rlat: 5000,
		wlat: 10000,
		dryRun: false,
		json: false,
	};
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		const num = () => Number(argv[++i]);
		if (a === '--windows') o.windows = num();
		else if (a === '--seconds') o.seconds = num();
		else if (a === '--settle') o.settle = num();
		else if (a === '--floor') o.floor = num();
		else if (a === '--band') o.band = num();
		else if (a === '--mode') o.mode = argv[++i];
		else if (a === '--rlat') o.rlat = num();
		else if (a === '--wlat') o.wlat = num();
		else if (a === '--dry-run') o.dryRun = true;
		else if (a === '--json') o.json = true;
		else if (!a.startsWith('-') && !o.node) o.node = a;
		else throw new Error(`unknown argument ${a}`);
	}
	if (!o.node) throw new Error('name the node: io-cost-ab-tier1.mjs <node>');
	if (!['iocost', 'qos', 'bfq'].includes(o.mode))
		throw new Error('--mode must be iocost, qos or bfq');
	for (const k of ['windows', 'seconds', 'settle', 'floor', 'band', 'rlat', 'wlat'])
		if (!Number.isFinite(o[k]) || o[k] < 0) throw new Error(`--${k} must be a number >= 0`);
	if (o.seconds < 30) throw new Error('--seconds must be at least 30');
	return o;
}

async function main() {
	keepStdoutWhole();
	const o = args(process.argv.slice(2));
	const log = (s) => process.stderr.write(`[io-cost-ab-tier1] ${s}\n`);
	const sh = async (script, opts = {}) => {
		const r = await runOn(o.node, script, {
			as: 'admin',
			timeoutMs: (o.seconds + 120) * 1000,
			...opts,
		});
		if (!r.ok) throw new Error(`${o.node}: ${r.error ?? r.stderr.trim()}`);
		return r.stdout;
	};
	const pre = readPreflight(await sh(PREFLIGHT_SH));
	if (pre.why) throw new Error(`${o.node}: ${pre.why}`);
	if (pre.state === 'mixed') throw new Error(`${o.node}: io.cost is on for some root disks only`);
	// qos and bfq switch from a node with io.cost off, and put that back.
	if (o.mode !== 'iocost' && pre.state !== 'off')
		throw new Error(`${o.node}: --mode ${o.mode} starts only from io.cost off`);
	const machine = loadManifest().machines?.[o.node];
	const memoryMaxMb = ciCeilingMb(machine, pre.memTotalMb);
	log(
		`${o.node}: root disk ${pre.disks.join(', ')}, io.cost ${pre.state}; tier 1 ${TIER1_CGROUPS.join(', ')} at ${TIER1_IO_WEIGHT}; ` +
			`schedulers ${Object.values(pre.sched).join(', ')}; mode ${o.mode}` +
			(o.mode === 'qos' ? ` (p95 read ${o.rlat} us, write ${o.wlat} us)` : '') +
			`; probe on ${pre.meta}'s filesystem; burst as CI under ${memoryMaxMb} MiB; ${o.windows} x ${o.seconds}s`
	);
	if (o.dryRun) {
		process.stdout.write(
			JSON.stringify({ node: o.node, ...pre, memoryMaxMb, dryRun: true }) + '\n'
		);
		return;
	}
	// For qos and bfq the node starts OFF (checked above), whatever io.cost read.
	const start = o.mode === 'iocost' ? pre.state : 'off';
	let state = start;
	const set = async (want) => {
		if (state === want) return;
		state = 'switching';
		await sh(switchSh(o.mode, want, pre.disks, { sched: pre.sched, rlat: o.rlat, wlat: o.wlat }));
		state = want;
	};
	const restore = async () => {
		if (state !== start) {
			// A switch that failed halfway is put back as if it had landed.
			if (state === 'switching') state = 'on';
			await set(start).catch((e) =>
				log(`RESTORE FAILED, the node may still be ${o.mode} on: ${e.message}`)
			);
		}
		await sh(`sudo -n rm -rf ${PROBE_DIR}`).catch(() => {});
		log(`restored ${o.mode} ${start} (schedulers ${Object.values(pre.sched).join(', ')})`);
	};
	for (const sig of ['SIGINT', 'SIGTERM'])
		process.on(sig, () => restore().finally(() => process.exit(130)));
	const windows = [];
	try {
		for (let i = 0; i < o.windows; i++) {
			const want = i % 2 === 0 ? 'off' : 'on';
			if (state !== want) {
				await set(want);
				await new Promise((r) => setTimeout(r, o.settle * 1000));
			}
			const unit = `io-ab-burst-${Date.now()}`;
			const out = `$HOME/.cache/${unit}.json`;
			const started = await runOn(
				o.node,
				ciShapedScript(burstCommand(o.seconds, out), { memoryMaxMb, unit }),
				{
					as: 'ci',
					timeoutMs: 60_000,
				}
			);
			if (!started.ok || !started.stdout.includes(`CI-SHAPED ${unit}`))
				throw new Error(`the burst did not start: ${started.error ?? started.stderr.trim()}`);
			const w = readWindow(await sh(windowSh(o.seconds)));
			if (w.why) throw new Error(`window ${i + 1}: ${w.why}`);
			const fio = await runOn(
				o.node,
				`for k in $(seq 60); do systemctl --user is-active -q ${unit} || break; sleep 2; done; systemctl --user stop ${unit} 2>/dev/null; cat ${out}; rm -f ${out}`,
				{ as: 'ci', timeoutMs: 180_000 }
			);
			const ciMBps = burstMBps(fio.stdout);
			windows.push({ window: i + 1, state: want, ...w, ciMBps });
			log(
				`window ${i + 1} ${want}: Garage write+fsync p50 ${w.probe.writeP50} p99 ${w.probe.writeP99} ms, read p99 ${w.probe.readP99} ms ` +
					`(${w.probe.fails}/${w.probe.samples} failed); tier 1 io some ${w.tier1Some}%; CI ${ciMBps} MB/s`
			);
		}
	} finally {
		await restore();
	}
	const result = {
		node: o.node,
		mode: o.mode,
		...(o.mode === 'qos' ? { rlat: o.rlat, wlat: o.wlat } : {}),
		disks: pre.disks,
		start,
		windows,
		verdict: verdict(windows, o.floor, o.band),
	};
	process.stdout.write((o.json ? JSON.stringify(result) : JSON.stringify(result, null, 2)) + '\n');
}

if (isMain(import.meta.url)) {
	main().catch((e) => {
		process.stderr.write(`[io-cost-ab-tier1] ${e.stack ?? e}\n`);
		process.exit(1);
	});
}
