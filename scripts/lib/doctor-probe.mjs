import { WIFI_MANAGER_PROBE } from './node-interfaces.mjs';
import { EFFECTIVE_MEMORY_MAX_SH } from './cgroup-ceiling.mjs';
import { PM2_LOGS_SH } from './doctor-findings-pm2-logs.mjs';
import { IO_WEIGHT_SH } from './doctor-findings-io-weight.mjs';

/** Seconds of all-core load the thermal reading is taken under. Fixed, by §H. */
export const LOAD_SECONDS = 60;

/**
 * A `~`-relative path this file will embed, UNQUOTED user data, into a remote
 * shell command (`doctorProbe`'s `seedCachePaths`). Deliberately strict: only
 * `~/`, then letters, digits, `.`, `_`, `/` and `-`. No spaces, no quotes, no
 * `$`, no `;` — nothing a shell would treat as anything other than a literal
 * path segment. A manifest value that does not match this is DROPPED, never
 * "best-effort" embedded; see `doctorProbe`'s own `seedCachePaths` doc.
 */
export const SAFE_CACHE_PATH = /^~\/[A-Za-z0-9._/-]+$/;

// ═══════════════════════════════════════════════════════════════════════════
// THE NODE-HALF PROBE
// ═══════════════════════════════════════════════════════════════════════════

/** Why an operator's `--no-load` run carries no under-load reading. */
export const NO_LOAD_WHY =
	'the load phase was disabled with --no-load, so no under-load temperature was taken';

/**
 * Why a `--cadence` run carries no under-load reading for the backstop.
 *
 * hokon is the backstop and the production host. Probing it is in scope, but a
 * nightly 60s all-core load on the box serving production is not. Its findings are advisory anyway, so the
 * missing reading costs no verdict. A hand-run `fleet doctor` still loads it.
 */
export const BACKSTOP_CADENCE_NO_LOAD_WHY =
	'a scheduled (--cadence) run never loads the backstop, which is the production host; run fleet doctor by hand for its under-load temperature';

/**
 * Every pm2 manager on the node, its ceiling and how many apps it runs.
 *
 * Claimed against the tenant registry and the app layer's host list by
 * doctor-run (lib/hosting-claims.mjs); the node only measures. The app count
 * is the daemon's direct children, from the kernel: pm2's own list also
 * carries stopped apps, and an "idle" manager is one RUNNING none. The
 * ceiling is the EFFECTIVE one (lib/cgroup-ceiling.mjs): a tenant's pm2 is
 * bounded by its hosting slice, not by its own unit file. Needs `effmax`,
 * `say` and `unk` defined ahead of it.
 *
 * A manager is known by the process it RUNS, not by its unit's name.
 * `pm2-*.service` also matches hokon's pm2-oom-guard.service, a bash loop
 * that ranks OOM victims inside pm2-hadoku, and doctor reported it as an
 * unclaimed pm2 manager every night. A unit whose main process is alive
 * counts only when that process is pm2's God Daemon (`PM2 vX.Y.Z: God
 * Daemon (...)`). A unit with no main process, or one that exited between
 * the two reads, is KEPT: there is nothing to read, and dropping it would
 * hide a dead manager.
 */
export const PM2_UNITS_PROBE = [
	"if PU=$(systemctl list-units --no-legend --plain 'pm2-*.service' 2>/dev/null); then",
	'  n=0',
	'  for u in $(printf "%s\\n" "$PU" | awk "NF{print \\$1}"); do',
	'    m=$(systemctl show -P MainPID "$u" 2>/dev/null)',
	'    if [ "${m:-0}" -gt 0 ] 2>/dev/null; then',
	'      case "$(ps -o args= -p "$m" 2>/dev/null)" in',
	'        "PM2 v"*) a=$(ps --ppid "$m" --no-headers 2>/dev/null | wc -l) ;;',
	'        "") a=U ;;',
	'        *) continue ;;',
	'      esac',
	'    else a=U; fi',
	'    cg=$(systemctl show -P ControlGroup "$u" 2>/dev/null)',
	'    say "pm2Unit.$u" "$(effmax "$cg" U) $a"',
	'    n=$((n+1))',
	'  done',
	'  say pm2Units.count "$n"',
	'else unk pm2Units "systemctl could not list this node\'s pm2 units"; fi',
].join('\n');

/**
 * Every temperature sensor on the node, one `<key> <millidegrees>` line each
 * (`sensors`), and the summed core throttle count (`throttles`). Shared with
 * `fleet qualify`'s sampler (lib/qualify-sampler.mjs) so both read the same
 * sensors under the same keys; `cpuSensor` (doctor-parse.mjs) picks the die.
 */
export const SENSORS_SH = [
	'sensors() {',
	'  i=0',
	'  for z in /sys/class/thermal/thermal_zone*/; do',
	'    [ -r "$z/temp" ] || continue',
	'    printf "zone.%s.%s %s\\n" "$i" "$(cat "$z/type" 2>/dev/null)" "$(cat "$z/temp" 2>/dev/null)"',
	'    i=$((i+1))',
	'  done',
	'  i=0',
	// ITERATE `temp*_input`, NOT `temp*_label`. A label is optional and the
	// sensor that matters most here does not have one: claw-5 is an FX-8350
	// whose `k10temp` exposes `temp1_input` with NO `temp1_label`, so a
	// label-driven loop found zero sensors on it and `fleet doctor` reported
	// "no readable sensor under /sys/class/thermal or /sys/class/hwmon" on a
	// box whose die temperature was sitting there in sysfs. The reading is the
	// thing that exists; the label is how it is spelled.
	'  for h in /sys/class/hwmon/hwmon*; do',
	'    n=$(cat "$h/name" 2>/dev/null || echo unnamed)',
	'    for f in "$h"/temp*_input; do',
	'      [ -r "$f" ] || continue',
	'      v=$(cat "$f" 2>/dev/null) || continue',
	'      [ -n "$v" ] || continue',
	'      b=$(basename "$f" _input)',
	'      if [ -r "${f%_input}_label" ]; then l=$(tr " " "_" < "${f%_input}_label"); else l="$b"; fi',
	'      printf "hwmon.%s.%s.%s %s\\n" "$i" "$n" "${l:-$b}" "$v"',
	'    done',
	'    i=$((i+1))',
	'  done',
	'}',
].join('\n');

/**
 * THE ONE CLOCK READER. Two POSIX-sh functions, each printing one line:
 *
 *   clock_ceiling  ->  `<MHz> <source>`         the fastest the CPU says it may run
 *   clock_now      ->  `<median> <max> <cores>` MHz across cores, measured now
 *   either         ->  `- <reason>`             I could not look, and why
 *
 * WHY IT EXISTS (2026-11-14). claw-5's FX-8350 ran every core at 1400 MHz,
 * under full load, against a 4300 MHz P-state table: hardware thermal control
 * was active with the die at 19 °C, so the board was holding it down. The
 * dispatcher measured the result for two months (p50 2.91x slower than the
 * fleet; 4300 / 1400 = 3.07) and the fleet blamed the 2012 part.
 * `fleet benchmark` read the clock too, from cpufreq, and claw-5 has no cpufreq
 * driver, so the one node with the fault was the one node it could not see.
 *
 * THE CEILING, in order: cpufreq's maximum (boost included); the clock in the
 * model name (`@ 3.50GHz`, Intel's base); else, for AMD family 10h/15h only,
 * the highest enabled entry of the P-state table in MSRs C001_0064..6B, via
 * root and the msr module (loaded for the read and unloaded again if this
 * loaded it). Other families encode those registers differently and are said
 * to be unreadable rather than decoded wrongly.
 *
 * THE CURRENT CLOCK is the kernel's per-core figure, which it measures from
 * the APERF/MPERF counters, so the reader refuses a CPU without `aperfmperf`
 * instead of passing on a nominal number. It is only true for a BUSY core:
 * an idle core reports a stale fallback (claw-5's idle cores flickered
 * between 1400 and 4300 while pinned), so a caller samples it only while a
 * load is running. The MEDIAN is what callers judge: one core's spike must not
 * vouch for the other seven.
 *
 * `CLOCK_CPUINFO` and `CLOCK_SYS` stand in for `/proc/cpuinfo` and
 * `/sys/devices/system/cpu` so the tests can run this against cpuinfo captured
 * from a real node. Nothing on a node sets them.
 *
 * Shared byte-for-byte: `doctorProbe` embeds it, and `benchmark-node.sh`
 * carries a copy between `# >>> CPU_CLOCK_SH` markers that
 * `cpu-clock-guard.test.mjs` holds identical to this string. That same test
 * fails any other file that reads the clock's sources itself.
 */
export const CPU_CLOCK_SH = [
	'clock_pstate_mhz() {',
	'  case "$1" in [89abcdef]*) ;; *) return 0 ;; esac',
	'  _cl=$((0x$(printf %s "$1" | cut -c9-16)))',
	'  echo $(( (100 * ((_cl & 63) + 16)) >> ((_cl >> 6) & 7) ))',
	'}',
	'clock_ceiling() {',
	'  _ck=$(cat "${CLOCK_SYS:-/sys/devices/system/cpu}/cpu0/cpufreq/cpuinfo_max_freq" 2>/dev/null)',
	'  case "$_ck" in ""|*[!0-9]*) ;; *) echo "$((_ck / 1000)) cpufreq"; return 0 ;; esac',
	'  _cg=$(sed -n "s/^model name.*@ *\\([0-9]*\\.[0-9]*\\)GHz.*/\\1/p" "${CLOCK_CPUINFO:-/proc/cpuinfo}" | head -1)',
	'  if [ -n "$_cg" ]; then awk -v g="$_cg" "BEGIN{printf \\"%d brand\\\\n\\", g * 1000 + 0.5}"; return 0; fi',
	'  _cv=$(sed -n "s/^vendor_id[^:]*: *//p" "${CLOCK_CPUINFO:-/proc/cpuinfo}" | head -1)',
	'  _cf=$(sed -n "s/^cpu family[^:]*: *//p" "${CLOCK_CPUINFO:-/proc/cpuinfo}" | head -1)',
	'  if [ "$_cv" != AuthenticAMD ] || { [ "$_cf" != 16 ] && [ "$_cf" != 21 ]; }; then',
	'    echo "- no cpufreq driver, no clock in the model name, and no P-state table this reader decodes (${_cv:-unknown vendor}, family ${_cf:-unknown})"',
	'    return 0',
	'  fi',
	'  _cz=',
	'  if [ ! -e /dev/cpu/0/msr ]; then ${SUDO:-} modprobe msr 2>/dev/null && _cz=1; fi',
	'  _cm=0',
	'  for _cr in 64 65 66 67 68 69 6A 6B; do',
	'    _ch=$(${SUDO:-} dd if=/dev/cpu/0/msr bs=8 count=1 skip=$((0xC00100$_cr)) iflag=skip_bytes status=none 2>/dev/null | od -An -tx8 | tr -d " \\n")',
	'    if [ ${#_ch} -ne 16 ]; then _cm=0; break; fi',
	'    _cp=$(clock_pstate_mhz "$_ch")',
	'    if [ -n "$_cp" ] && [ "$_cp" -gt "$_cm" ]; then _cm=$_cp; fi',
	'  done',
	'  if [ -n "$_cz" ]; then ${SUDO:-} modprobe -r msr 2>/dev/null; fi',
	'  if [ "$_cm" -gt 0 ]; then echo "$_cm msr-pstate"; else echo "- no cpufreq driver and no clock in the model name, and the AMD P-state registers could not be read (root and the msr module are needed)"; fi',
	'}',
	'clock_now() {',
	'  if ! grep -qw aperfmperf "${CLOCK_CPUINFO:-/proc/cpuinfo}" 2>/dev/null; then',
	'    echo "- the kernel does not measure this CPU\'s running clock (no aperfmperf flag), so the per-core figure would be a nominal number"',
	'    return 0',
	'  fi',
	'  awk -F: "/^cpu MHz/{ a[n++] = int(\\$2 + 0.5) } END { if (!n) { print \\"- /proc/cpuinfo printed no per-core clock\\"; exit } for (i = 1; i < n; i++) { v = a[i]; j = i - 1; while (j >= 0 && a[j] > v) { a[j + 1] = a[j]; j-- } a[j + 1] = v } print a[int((n - 1) / 2)], a[n - 1], n }" "${CLOCK_CPUINFO:-/proc/cpuinfo}"',
	'}',
].join('\n');

export const THROTTLES_SH =
	'throttles() { t=0; for c in /sys/devices/system/cpu/cpu*/thermal_throttle/core_throttle_count; do [ -r "$c" ] || continue; t=$((t + $(cat "$c" 2>/dev/null || echo 0))); done; echo "$t"; }';

/**
 * The shell the node runs. Emits a line protocol and decides nothing.
 *
 *   `DOCTOR-BEGIN v1` … `DOCTOR-END <host>`   sentinels
 *   `D <key> <value>`                          a fact
 *   `U <key> <reason>`                         I could not look, and why
 *   `S <line>`                                 one raw line of smartctl output
 *   `WMGR …`                                   {@link WIFI_MANAGER_PROBE}'s own
 *
 * A run without `DOCTOR-END` is SILENCE, not an empty result — same rule
 * `bootcamp.mjs` applies to `PROBE-END` and `parseSummary` applies to its
 * `SUMMARY` line. A node that died halfway through prints plenty and finishes
 * nothing, and reading that as "nothing to report" is how an audit goes green
 * on a box it never finished talking to.
 *
 * SENSOR KEYS ARE EMITTED ONCE AND REUSED. `sensors()` is defined in the shell
 * and called for the idle reading and for every sample during the load, so
 * `idle.<key>` and `peak.<key>` are guaranteed to be the SAME physical sensor.
 * Picking the die sensor on the control side (see {@link cpuSensor}) would be
 * worthless if the two halves could disagree about which sensor that was.
 *
 * `storageProbeSh` is `scripts/storage-probe.sh`'s text (#138): the one device
 * loop, run as root through a quoted heredoc so the doctor reads SMART on EVERY
 * disk with the same probe the inventory and the benchmark use. Its lines come
 * back prefixed `T ` (its own `S <dev>` lines would read as the root drive's
 * smartctl output otherwise). Absent, the probe says so as `U storage`.
 *
 * @param {{loadSeconds?: number, force?: boolean, seedCachePaths?: string[], noLoadWhy?: string,
 *          storageProbeSh?: string}} [opts]
 *   `loadSeconds: 0` disables the load phase and says so as an `unknown`.
 *   `force` loads the box even while CI is building on it.
 *   `seedCachePaths`: `~`-relative paths (wave 4c §E's manifest `$seeds[*].cache`
 *     / `$seeds[*][*].cache`) to size alongside the other known consumers. A
 *     path that does not match {@link SAFE_CACHE_PATH} is silently dropped
 *     here — never embedded into the remote shell unvalidated. The caller is
 *     responsible for deriving this from the manifest; this file only
 *     validates what it is handed.
 */
export function doctorProbe({
	loadSeconds = LOAD_SECONDS,
	force = false,
	seedCachePaths = [],
	noLoadWhy = NO_LOAD_WHY,
	storageProbeSh = null,
} = {}) {
	const secs = Number.isFinite(loadSeconds) && loadSeconds > 0 ? Math.floor(loadSeconds) : 0;
	// Embedded in a remote shell line inside double quotes, so nothing that
	// shell would expand may reach it.
	if (!/^[\w\s.,;:()'-]+$/.test(noLoadWhy))
		throw new Error(`doctorProbe: unsafe noLoadWhy ${noLoadWhy}`);
	return [
		'set -u',
		// A value may be empty (a grep that matched nothing); `say` refuses it so
		// an empty string can never masquerade as a measurement.
		'say() { if [ -n "${2:-}" ]; then printf "D %s %s\\n" "$1" "$2"; else printf "U %s %s\\n" "$1" "the node produced no value for this"; fi; }',
		'unk() { printf "U %s %s\\n" "$1" "$2"; }',
		'if [ "$(id -u)" = 0 ]; then SUDO=""; else SUDO="sudo -n"; fi',
		'if $SUDO true 2>/dev/null; then ROOTOK=yes; else ROOTOK=no; fi',
		'echo "DOCTOR-BEGIN v1"',
		'say schema 1',
		'say hostname "$(cat /proc/sys/kernel/hostname 2>/dev/null)"',
		'say product "$(cat /sys/class/dmi/id/product_name 2>/dev/null)"',
		'say kernel "$(uname -r)"',
		'say startedAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
		'say uptimeSec "$(cut -d" " -f1 /proc/uptime | cut -d. -f1)"',
		'say cores "$(grep -c ^processor /proc/cpuinfo)"',
		'say load1 "$(cut -d" " -f1 /proc/loadavg)"',
		'say rootElevation "$ROOTOK"',
		// ── every temperature sensor, named, emitted by ONE function ──────────
		SENSORS_SH,
		THROTTLES_SH,
		CPU_CLOCK_SH,
		'SENSED=0',
		'while read -r k v; do printf "D idle.%s %s\\n" "$k" "$v"; SENSED=$((SENSED+1)); done < <(sensors)',
		'[ "$SENSED" -gt 0 ] || unk idle.sensors "no readable sensor under /sys/class/thermal or /sys/class/hwmon"',
		'say idle.throttleCount "$(throttles)"',
		// The ceiling only. An idle clock is not a measurement (CPU_CLOCK_SH),
		// so the running clock is read inside the load phase or not at all.
		'CC=$(clock_ceiling)',
		'case "$CC" in "- "*) unk clock.ceiling "${CC#- }" ;; *) say clock.ceilingMhz "${CC%% *}"; say clock.ceilingSource "${CC#* }" ;; esac',
		// ── watchdog: what it will do about load, and what sensor it watches ──
		'say watchdog.active "$(systemctl is-active watchdog 2>/dev/null)"',
		'say watchdog.enabled "$(systemctl is-enabled watchdog 2>/dev/null)"',
		'say watchdog.keepalive "$(systemctl is-active wd_keepalive 2>/dev/null)"',
		'if [ -r /etc/watchdog.conf ]; then',
		'  WDL=$(grep -E "^[[:space:]]*max-load-(1|5|15)[[:space:]]*=" /etc/watchdog.conf | tr -d " " | paste -sd, -)',
		'  say watchdog.loadTrigger "${WDL:-none}"',
		'  say watchdog.maxTemp "$(grep -E "^[[:space:]]*max-temperature" /etc/watchdog.conf | tr -d " " | cut -d= -f2)"',
		'  WDS=$(grep -E "^[[:space:]]*temperature-sensor" /etc/watchdog.conf | tr -d " " | cut -d= -f2)',
		'  if [ -n "$WDS" ]; then say watchdog.sensorPath "$WDS"; say watchdog.sensorMilliC "$(cat "$WDS" 2>/dev/null)"; else unk watchdog.sensorPath "watchdog.conf names no temperature-sensor"; fi',
		'else unk watchdog.conf "/etc/watchdog.conf is not readable"; fi',
		'say crashes "$(last -x reboot 2>/dev/null | grep -c crash)"',
		// ── root filesystem and the physical device behind it ─────────────────
		'say disk.root.fs "$(findmnt -no FSTYPE --target / 2>/dev/null)"',
		'say disk.root.totalKb "$(df -P / | awk "NR==2{print \\$2}")"',
		'say disk.root.availKb "$(df -P / | awk "NR==2{print \\$4}")"',
		'say disk.root.usePct "$(df -P / | awk "NR==2{gsub(/%/,\\"\\",\\$5);print \\$5}")"',
		'say mem.totalKb "$(awk "/^MemTotal:/{print \\$2}" /proc/meminfo)"',
		'say mem.availKb "$(awk "/^MemAvailable:/{print \\$2}" /proc/meminfo)"',
		'RSRC=$(findmnt -no SOURCE --target / 2>/dev/null | sed "s/\\[.*\\]//")',
		'RDEV=$(lsblk -rnso NAME,TYPE "$RSRC" 2>/dev/null | awk "\\$2==\\"disk\\"{print \\$1}" | tail -1)',
		'if [ -n "$RDEV" ]; then say disk.root.device "$RDEV"; else unk disk.root.device "could not resolve a physical device behind ${RSRC:-an unreadable root source}"; fi',
		// ── the `_work` filesystem — wave 4c §F, the operator's disk ask ──────
		//
		// The SAME directory `ephemeral-tick.ts`'s own space probe targets
		// (`~/.hadoku/jit`, falling back to `~/.hadoku` then `$HOME` — a node that
		// has never minted has no `jit` directory yet, and that absence is not
		// "unreadable"). Reported here as DATA, never a gate — `disk-watch.ts`
		// owns the early-warning judgement on this same filesystem, on its own
		// absolute-GB lines; doctor still judges `/` on the existing percentage
		// rule and, below, judges `_work` the same way ONLY when it is a
		// genuinely DIFFERENT filesystem from `/` — on most of this fleet today
		// it is the same device, and double-reporting one full disk as two
		// findings would be noise, not signal.
		// ONE spelling of the node's fleet directory in this probe — same move,
		// same reason, as `ci-throttle-install.sh`'s and `clean-runner-debris.sh`'s
		// own `NODE_DIR` (ecosystem-literals.test.mjs's WAVE 4B LANE C entry): a
		// script running ON a node must name it once and cannot resolve it from
		// the controller's environment, because there is no controller
		// environment to read at the point this probe runs.
		'NODE_DIR="$HOME/.hadoku"',
		'WORKDIR="$NODE_DIR/jit"',
		'[ -d "$WORKDIR" ] || WORKDIR="$NODE_DIR"',
		'[ -d "$WORKDIR" ] || WORKDIR="$HOME"',
		'say disk.work.fs "$(findmnt -no FSTYPE --target "$WORKDIR" 2>/dev/null)"',
		'say disk.work.totalKb "$(df -P "$WORKDIR" | awk "NR==2{print \\$2}")"',
		'say disk.work.availKb "$(df -P "$WORKDIR" | awk "NR==2{print \\$4}")"',
		// THREE-STATE, not yes/no: `$RSRC`/`$WSRC` unreadable must read as
		// "unknown", never collapse into "different" — that would draw a second
		// disk-free finding for a disk doctor never actually distinguished from
		// root.
		'WSRC=$(findmnt -no SOURCE --target "$WORKDIR" 2>/dev/null)',
		'if [ -z "$WSRC" ] || [ -z "$RSRC" ]; then say disk.work.sameAsRoot unknown',
		'elif [ "$WSRC" = "$RSRC" ]; then say disk.work.sameAsRoot yes',
		'else say disk.work.sameAsRoot no; fi',
		// ── where the space went: the known large consumers, read-only `du -sk`
		//
		// `sizeKb` reports 0 for a directory that does not exist — a node that
		// never earned a capability, never minted, or never built a pnpm package
		// has no cache for it, and that is a fact about the node, not a read
		// failure. It only emits `U` (via `say`'s own empty-string rule) if `du`
		// itself produced nothing for a directory that DOES exist, which is the
		// actual "could not look" case.
		'sizeKb() { if [ -d "$1" ]; then command du -sk "$1" 2>/dev/null | tail -1 | cut -f1; else echo 0; fi; }',
		'say consumer.jitKb "$(sizeKb "$NODE_DIR/jit")"',
		'say consumer.warmKb "$(sizeKb "$NODE_DIR/warm")"',
		'say consumer.cacheKb "$(sizeKb "$HOME/.cache")"',
		// NEVER TRUST `pnpm store path` ALONE — `pnpm-store-doctor.sh` already
		// measured it reporting `.../store/v10` while `v11` is the store actually
		// in use on this fleet. Same resolution that script uses: look for what
		// EXISTS beside the reported path, newest version first.
		'PSTORE_REPORTED=$(pnpm store path 2>/dev/null | tail -1)',
		'PSTORE=""',
		'if [ -n "$PSTORE_REPORTED" ] && [ -d "$PSTORE_REPORTED" ]; then',
		'  PSTORE="$PSTORE_REPORTED"',
		'elif [ -n "$PSTORE_REPORTED" ]; then',
		'  PROOT="${PSTORE_REPORTED%/*}"',
		'  for cand in $(ls -d "$PROOT"/v* 2>/dev/null | sort -V -r); do [ -d "$cand/files" ] && PSTORE="$cand" && break; done',
		'fi',
		'if [ -n "$PSTORE" ]; then say consumer.pnpmStoreKb "$(sizeKb "$PSTORE")"; else unk consumer.pnpmStoreKb "pnpm store path produced nothing this run could resolve to an existing directory"; fi',
		// Seed caches (wave 4c §E): one `D`/`U` line per DECLARED cache path, keyed
		// by the path itself so a reader never has to re-derive which capability it
		// belonged to from an index. Absent `seedCachePaths` emits nothing — no
		// `$seeds` in the manifest is "no seed caches", never an error.
		...seedCachePaths
			.filter((p) => SAFE_CACHE_PATH.test(p))
			.map((p) => `say 'consumer.seed|${p}' "$(sizeKb "$HOME/${p.slice(2)}")"`),
		// ── SMART, from the drive's firmware, with the reason when it cannot ──
		// Scoped to the ROOT device on purpose. claw-4 carries four empty USB
		// card-reader slots (sdc..sdf) that answer "Unknown USB bridge" forever;
		// a per-/sys/block sweep would emit four permanent unreadable findings
		// per run on a node whose actual disks are both fine, which is how a
		// findings list stops being read.
		'if [ -z "$RDEV" ]; then unk smart "the root block device could not be resolved, so no drive was queried"',
		'elif [ ! -x /usr/sbin/smartctl ]; then unk smart "smartctl is not installed on this node (/usr/sbin/smartctl absent); it is in both node profiles toolchain.packages"',
		'elif [ "$ROOTOK" != yes ]; then unk smart "reading SMART needs root and sudo -n was refused on this node"',
		'else',
		'  say smart.device "$RDEV"',
		'  SOUT=$($SUDO /usr/sbin/smartctl -H -A "/dev/$RDEV" 2>&1)',
		'  if [ -n "$SOUT" ]; then printf "%s\\n" "$SOUT" | sed "s/^/S /"; else unk smart "smartctl produced no output at all for /dev/$RDEV"; fi',
		'fi',
		...storageBlock(storageProbeSh),
		// ── staged reboot. Same file and shape `preflight.mjs` already judges. ─
		'if [ -f /var/run/reboot-required ]; then',
		'  say reboot.required yes',
		'  say reboot.stagedAtEpoch "$(stat -c %Y /var/run/reboot-required 2>/dev/null)"',
		'  if [ -f /var/run/reboot-required.pkgs ]; then say reboot.packages "$(tr "\\n" "," < /var/run/reboot-required.pkgs | sed "s/,$//")"; fi',
		'else say reboot.required no; fi',
		// ── CI registrations, and whether this box is working right now ───────
		'say runners.registered "$(systemctl list-units "actions.runner.*" --no-pager --plain 2>/dev/null | grep -c running)"',
		'say runners.failed "$(systemctl list-units "actions.runner.*" --state=failed --no-pager --plain 2>/dev/null | grep -c failed)"',
		// Doctor runs as admin, and claw-1/2/3 mount /proc hidepid=invisible: a
		// plain pgrep there counted 0 with jobs live, and the load phase below
		// loaded the box beside them (wave bootcamp2 Q5, claw-2 2026-11-11).
		// Through `sudo -n` where admin has it (every claw); plainly only where
		// /proc is not hidepid; otherwise UNKNOWN, never 0.
		'if sudo -n true 2>/dev/null; then BUSY=$(sudo -n pgrep -c -f "[R]unner\\.Worker" 2>/dev/null | head -1)',
		'elif awk \'$2=="/proc" && /hidepid=(1|2|invisible|noaccess)/\' /proc/mounts 2>/dev/null | grep -q .; then BUSY=U',
		'else BUSY=$(pgrep -c -f "[R]unner\\.Worker" 2>/dev/null | head -1); fi',
		'case "$BUSY" in ""|*[!0-9]*) BUSY=U ;; esac',
		'if [ "$BUSY" = U ]; then unk runners.busy "CI jobs could not be counted: /proc hides them from this user and sudo -n was refused"; else say runners.busy "$BUSY"; fi',
		// ── every failed system unit, and since when ──────────────────────────
		//
		// Not just `actions.runner.*`. claw-5 and claw-6 failed
		// systemd-networkd-wait-online on EVERY boot from their 2026-08-31/09-01
		// install until 10-27 — a preseed-era networkd config for a radio neither
		// box has, costing each boot two minutes — and `fleet benchmark` printed
		// `failed units: 1` for claw-6 on 10-04 without anything turning it into
		// a finding. The timestamp is what tells a leftover from something new.
		// A COUNTED zero is emitted as 0; a systemctl that cannot list is `U`.
		'if FU=$(systemctl list-units --state=failed --no-legend --no-pager --plain 2>/dev/null); then',
		'  say failedUnits.count "$(printf "%s\\n" "$FU" | grep -c .)"',
		'  for u in $(printf "%s\\n" "$FU" | awk "NF{print \\$1}"); do',
		'    say "failedUnit.$u" "$(systemctl show -P StateChangeTimestamp --timestamp=unix "$u" 2>/dev/null | tr -d @)"',
		'  done',
		'else unk failedUnits "systemctl could not list this node\'s units"; fi',
		// ── the default-route NIC: link speed and flaps this boot ─────────────
		//
		// 2026-11-03: claw-4's NIC dropped its link 633 times in 1h43m, each time
		// renegotiating at 100 Mbps (a damaged cable: gigabit needs all four
		// pairs), and the node was off the network with two services on it.
		// Nothing read either number. Speed is the kernel's own; a Wi-Fi link has
		// none worth judging, so only `kind` is said for it. The flap count is
		// this boot's kernel journal, matched on the interface's name.
		'NIC=$(ip -o route show default 2>/dev/null | awk "{print \\$5; exit}")',
		'if [ -n "$NIC" ]; then',
		'  say nic.iface "$NIC"',
		'  if [ -d "/sys/class/net/$NIC/wireless" ]; then say nic.kind wifi; else say nic.kind wired; fi',
		'  SP=$(cat "/sys/class/net/$NIC/speed" 2>/dev/null)',
		'  case "$SP" in ""|-*) unk nic.speedMbps "the kernel reports no link speed for $NIC";; *) say nic.speedMbps "$SP";; esac',
		'  if KL=$(journalctl -k -b --no-pager -o cat 2>/dev/null); then',
		'    say nic.linkDowns "$(printf "%s\\n" "$KL" | grep -c "$NIC.*Link is Down")"',
		'  else unk nic.linkDowns "this boot\'s kernel journal could not be read"; fi',
		'else unk nic "no default route"; fi',
		EFFECTIVE_MEMORY_MAX_SH,
		PM2_UNITS_PROBE,
		// Every pm2 daemon's apps against its open files (#143).
		PM2_LOGS_SH,
		'pm2_logs',
		// Whether the root disk enforces the io.weight cgroups declare (#158).
		IO_WEIGHT_SH,
		'io_weight',
		'if E=$(journalctl -b 0 -p err --no-pager 2>/dev/null); then say errorsThisBoot "$(printf "%s\\n" "$E" | grep -vcE "ACPI|Bluetooth")"; else unk errorsThisBoot "the journal could not be read by this user"; fi',
		// ── which stack owns the radio. node-interfaces.mjs owns the question. ─
		//
		// IN A SUBSHELL, and that is not style. `WIFI_MANAGER_PROBE` is one
		// `;`-joined string ending in `exit 0` — correct when it is the whole
		// remote command, fatal when it is a stanza of a longer one. Inlined bare,
		// it ended the probe: every node reported its wifi and then nothing, no
		// `DOCTOR-END`, and the run read as UNREACHABLE on a box that had just
		// answered 60 lines. Caught by executing it, not by reading it.
		`( ${WIFI_MANAGER_PROBE} )`,
		'RADIO=',
		'for d in /sys/class/net/*/wireless; do [ -e "$d" ] || continue; RADIO=$(basename "$(dirname "$d")"); break; done',
		'if [ -n "$RADIO" ]; then',
		'  say wifi.iface "$RADIO"',
		'  say wifi.operstate "$(cat "/sys/class/net/$RADIO/operstate" 2>/dev/null)"',
		'  say wifi.carrier "$(cat "/sys/class/net/$RADIO/carrier" 2>/dev/null)"',
		'  if [ -x /sbin/iw ]; then',
		'    L=$(/sbin/iw dev "$RADIO" link 2>/dev/null)',
		'    say wifi.ssid "$(printf "%s\\n" "$L" | awk -F"SSID: " "/SSID: /{print \\$2; exit}")"',
		'    say wifi.signalDbm "$(printf "%s\\n" "$L" | awk "/signal:/{print \\$2; exit}")"',
		'    say wifi.freqMhz "$(printf "%s\\n" "$L" | awk "/freq:/{print \\$2; exit}")"',
		'  else unk wifi.link "iw is not installed on this node, so the radio cannot be asked for its SSID or signal"; fi',
		'fi',
		// ── the load phase: a FIXED 60s, all cores, and the peak of every sensor
		secs > 0
			? [
					`LOADSECS=${secs}`,
					`FORCE=${force ? 1 : 0}`,
					// UNKNOWN IS NOT IDLE: a count that could not be taken refuses the
					// load exactly as a busy one does.
					'if [ "$BUSY" = U ] && [ "$FORCE" != 1 ]; then',
					'  unk load "could not count CI jobs here, so the node may be building — loading it would slow a consumer\'s job and skew the reading. Re-run with --force once it is known idle."',
					'elif [ "$BUSY" != U ] && [ "$BUSY" -gt 0 ] && [ "$FORCE" != 1 ]; then',
					'  unk load "CI was building here ($BUSY worker(s)) — loading the box would slow a consumer\'s job and skew the reading. Re-run with --force, or when the node is idle."',
					'else',
					'  say load.seconds "$LOADSECS"',
					'  NPROC=$(grep -c ^processor /proc/cpuinfo)',
					'  say load.workers "$NPROC"',
					'  say load.throttleBefore "$(throttles)"',
					'  i=0; while [ "$i" -lt "$NPROC" ]; do (timeout "$LOADSECS" sha512sum /dev/zero >/dev/null 2>&1) & i=$((i+1)); done',
					'  declare -A PEAK',
					'  sample() { while read -r k v; do cur=${PEAK[$k]:-0}; if [ "$v" -gt "$cur" ] 2>/dev/null; then PEAK[$k]=$v; fi; done < <(sensors); }',
					// The median clock across cores, best and last, from samples taken
					// INSIDE the loop only: the sample after `wait` reads idle cores,
					// whose clock is a stale fallback (CPU_CLOCK_SH).
					'  CBEST=0; CLAST=0; CN=0; CWHY=',
					'  csample() { c=$(clock_now); case "$c" in "- "*) CWHY=${c#- }; return 0 ;; esac; c=${c%% *}; CN=$((CN+1)); CLAST=$c; if [ "$c" -gt "$CBEST" ]; then CBEST=$c; fi; }',
					'  END=$(( $(date +%s) + LOADSECS ))',
					'  while [ "$(date +%s)" -lt "$END" ]; do sample; csample; sleep 3; done',
					'  wait 2>/dev/null',
					'  sample',
					'  for k in "${!PEAK[@]}"; do printf "D peak.%s %s\\n" "$k" "${PEAK[$k]}"; done',
					'  if [ "$CN" -gt 0 ]; then say load.clockBestMhz "$CBEST"; say load.clockLastMhz "$CLAST"; say load.clockSamples "$CN"; else unk load.clock "${CWHY:-no clock sample was taken while the load ran}"; fi',
					'  say load.throttleAfter "$(throttles)"',
					'  say load.finishedAt "$(date -u +%Y-%m-%dT%H:%M:%SZ)"',
					'fi',
				].join('\n')
			: `unk load ${JSON.stringify(noLoadWhy)}`,
		'echo "DOCTOR-END $(cat /proc/sys/kernel/hostname 2>/dev/null)"',
	].join('\n');
}

const STORAGE_EOF = 'FLEET_STORAGE_PROBE_EOF';

/**
 * Every disk, through storage-probe.sh (#138). As root when `sudo -n` works,
 * else as the probe's user, which the inventory records as `storage.root no`
 * and every drive as `not-root`: a refusal, never a pass.
 */
export function storageBlock(sh) {
	if (!sh) {
		return [
			'unk storage "the doctor was not handed storage-probe.sh, so no disk but root was read"',
		];
	}
	if (sh.split('\n').includes(STORAGE_EOF)) {
		throw new Error(`doctorProbe: storage-probe.sh contains its own terminator ${STORAGE_EOF}`);
	}
	return [
		'if [ "$ROOTOK" = yes ]; then SPRUN="$SUDO sh -s"; else SPRUN="sh -s"; fi',
		`$SPRUN 2>&1 <<'${STORAGE_EOF}' | sed "s/^/T /"`,
		sh,
		'storage_probe',
		STORAGE_EOF,
	];
}
