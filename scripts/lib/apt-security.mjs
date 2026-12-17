/**
 * apt-security — will a claw actually INSTALL Debian security updates?
 *
 * THE INCIDENT THIS EXISTS FOR (2026-10-25). node-bootstrap wrote
 * `Unattended-Upgrade::Allowed-Origins { "${distro_id}:${distro_codename}-security"; }`,
 * which unattended-upgrades expands to `o=Debian,a=trixie-security`. Debian's
 * security archive is `a=stable-security, n=trixie-security, l=Debian-Security`,
 * so the pattern matched nothing, on every node the profile ever imaged. The
 * timer fired daily, the log said "No packages found that can be upgraded
 * unattended", and that line reads exactly like a patched box. Measured that
 * day: 29 to 70 pending security updates per claw.
 *
 * So the check here EXECUTES the policy rather than reading the file it wrote
 * (AGENTS.md: "the reader for a facet may not read what the writer wrote"). It
 * runs `unattended-upgrade --dry-run -d` and reads two things from it — the
 * origins it actually resolved, and the packages it would actually pick — and
 * sets them beside apt's own count of upgradable packages whose candidate is
 * from Debian-Security (`apt-get -s dist-upgrade`). Security updates pending
 * and none selected IS the incident, whatever the file says. The periodic
 * switches are read from `apt-config`, apt's merged view of every conf.d file,
 * and the timers from systemd.
 *
 * ONE SOURCE, TWO RENDERERS. The profile's `unattendedUpgrades` block is the
 * policy. node-bootstrap renders it on a fresh node (between its
 * `BEGIN/END apt-security render` markers) and {@link renderUnattendedConf}
 * renders it for `fleet apt-security --confirm` on a node already in service.
 * apt-security.test.mjs runs the bootstrap block and compares the bytes.
 *
 * Pure: the I/O lives in `scripts/apt-security.mjs`.
 */

/** The Release `Label` of Debian's security archive — the field the pattern must pin. */
export const SECURITY_LABEL = 'Debian-Security';

/** Where the two files live; `APT_CONF_D` on the node is the test seam. */
const APT_CONF_D = '/etc/apt/apt.conf.d';

/** The periodic switches, verbatim from node-bootstrap step 10. */
export const AUTO_UPGRADES_CONF =
	'APT::Periodic::Update-Package-Lists "1";\n' +
	'APT::Periodic::Unattended-Upgrade "1";\n' +
	'APT::Periodic::AutocleanInterval "7";\n';

/** Both have to be enabled: one refreshes the lists, the other installs from them. */
const APT_TIMERS = ['apt-daily.timer', 'apt-daily-upgrade.timer'];

const isProse = (k) => k.startsWith('$');

/** The block without its `$why` annotations — the part that images anything. */
function policyOf(block) {
	return Object.fromEntries(Object.entries(block ?? {}).filter(([k]) => !isProse(k)));
}

/**
 * The fleet's one apt policy, from every declared profile.
 *
 * Nothing maps a node to a profile after it is imaged, so a policy the
 * profiles DISAGREE on has no answer for a node in service. That is a refusal,
 * not a pick: choosing one would converge half the fleet onto a shape its
 * profile does not declare.
 *
 * @param {Map<string, object>} profiles `loadNodeProfiles().profiles`
 */
export function aptSecurityPolicy(profiles) {
	const seen = [];
	for (const [id, p] of profiles) {
		if (!p?.unattendedUpgrades) throw new Error(`profile ${id} declares no unattendedUpgrades`);
		seen.push([id, policyOf(p.unattendedUpgrades)]);
	}
	if (!seen.length) throw new Error('no profile declares unattendedUpgrades');
	const [firstId, policy] = seen[0];
	for (const [id, other] of seen.slice(1)) {
		if (JSON.stringify(other) !== JSON.stringify(policy)) {
			throw new Error(
				`profiles ${firstId} and ${id} declare different unattendedUpgrades, and nothing records ` +
					'which profile imaged a node in service, so there is no single policy to converge on'
			);
		}
	}
	const pats = policy.originsPattern;
	if (!Array.isArray(pats) || !pats.length || !pats.every((s) => typeof s === 'string' && s)) {
		throw new Error('unattendedUpgrades.originsPattern must be a non-empty list of patterns');
	}
	if (!pats.some((s) => s.includes(`label=${SECURITY_LABEL}`))) {
		throw new Error(
			`no unattendedUpgrades.originsPattern names label=${SECURITY_LABEL}, so nothing pins the ` +
				'security archive — the 2026-10-25 shape'
		);
	}
	for (const k of ['automaticReboot', 'removeUnusedKernelPackages']) {
		if (typeof policy[k] !== 'boolean')
			throw new Error(`unattendedUpgrades.${k} must be a boolean`);
	}
	// Optional, and absent means NO: a profile copy older than fleet-manager#258
	// installs nothing from a point release.
	const deps = policy.pointReleaseDependencies ?? false;
	if (typeof deps !== 'boolean')
		throw new Error('unattendedUpgrades.pointReleaseDependencies must be a boolean');
	return { ...policy, pointReleaseDependencies: deps };
}

/** `/etc/apt/apt.conf.d/50unattended-upgrades`, byte for byte what node-bootstrap writes. */
export function renderUnattendedConf(policy) {
	return [
		'Unattended-Upgrade::Origins-Pattern {',
		...policy.originsPattern.map((p) => `    "${p}";`),
		'};',
		`Unattended-Upgrade::Remove-Unused-Kernel-Packages "${policy.removeUnusedKernelPackages}";`,
		'Unattended-Upgrade::Remove-Unused-Dependencies "true";',
		`Unattended-Upgrade::Automatic-Reboot "${policy.automaticReboot}";`,
		'',
	].join('\n');
}

const END = 'END apt-security';

/**
 * The node half of the check. Read-only apart from what the dry run itself
 * does: it downloads what it would install into apt's cache and appends to its
 * own log, which is what the daily timer does too.
 *
 * WHAT THE DRY RUN SELECTS is two things it prints, and `SELECTED` is their
 * union (fleet-manager#258, 2026-12-17). `Packages that will be upgraded:`
 * names only packages that are already installed. A package the upgrade
 * installs NEW, as a dependency of one of those, is named only in the
 * `applying set [...]` lines that follow: the sets unattended-upgrades
 * installs, one at a time. Every kernel ABI bump is that shape:
 * `linux-image-amd64` is upgraded and `linux-image-6.12.122+deb13-amd64` is
 * new. Reading the first line alone called the new kernel refused on five
 * claws in two days, while each dry run said
 * `applying set ['linux-image-6.12.122+deb13-amd64', 'linux-image-amd64']`.
 * A refused set is in neither place: it fails the sanity check before either
 * line is printed.
 *
 * The dry run takes apt's lock. When apt-daily holds it the dry run exits
 * non-zero, and that is reported as "could not look" with the dry run's last
 * words, never as drift and never as clean.
 */
export function probeScript() {
	return `set -u
echo "BEGIN apt-security"
out=$(sudo -n unattended-upgrade --dry-run -d 2>&1); rc=$?
echo "DRYRUN-EXIT $rc"
printf '%s\\n' "$out" | grep -m1 'Allowed origins are:' | sed 's/^.*Allowed origins are:[[:space:]]*/ORIGINS /'
sel=$(printf '%s\\n' "$out" | sed -n -e 's/^.*Packages that will be upgraded:[[:space:]]*//p' -e 's/^.*applying set \\[\\(.*\\)\\][[:space:]]*$/\\1/p' | tr -d "',[]" | tr -s ' ' '\\n' | sort -u | tr '\\n' ' ')
echo "SELECTED $sel"
[ "$rc" = 0 ] || printf '%s\\n' "$out" | tail -n 2 | sed 's/^/DRYRUN-TAIL /'
printf '%s\\n' "$out" | sed -n 's/^sanity check failed for: .* : //p' | sort -u | head -n 3 | sed 's/^/REFUSED /'
if sim=$(apt-get -s -o Debug::NoLocking=1 dist-upgrade 2>&1); then
	cand=$(printf '%s\\n' "$sim" | grep '^Inst ' | grep '${SECURITY_LABEL}' | awk '{print $2}' | tr '\\n' ' ')
	echo "CANDIDATES $(printf '%s\\n' "$sim" | grep '^Inst ' | grep -c '${SECURITY_LABEL}')"
	echo "CANDIDATE-PKGS $cand"
	missed=
	for p in $cand; do case " $sel " in *" $p "*) ;; *) missed="$missed $p" ;; esac; done
	# What installing the refused ones would take: their Breaks/Depends, as apt
	# resolves them. pointReleasePlan judges it; nothing here installs.
	if [ -n "$missed" ]; then
		if need=$(apt-get -s -o Debug::NoLocking=1 install --only-upgrade $missed 2>&1); then
			printf '%s\\n' "$need" | grep -E '^(Inst|Remv) ' | sed 's/^/NEEDS /'
		else
			echo "NEEDS-ERR $(printf '%s\\n' "$need" | tail -n 1)"
		fi
		deps=$(printf '%s\\n' "$need" | grep '^Inst ' | grep -v '${SECURITY_LABEL}' | awk '{print $2}' | tr '\\n' ' ')
		[ -z "$deps" ] || echo "AUTO $(apt-mark showauto $deps 2>/dev/null | tr '\\n' ' ')"
	fi
else
	echo "CANDIDATES ERR $(printf '%s\\n' "$sim" | tail -n 1)"
fi
UPL=; UU=
eval "$(apt-config shell UPL APT::Periodic::Update-Package-Lists UU APT::Periodic::Unattended-Upgrade 2>/dev/null)"
echo "PERIODIC \${UPL:-unset} \${UU:-unset}"
for t in ${APT_TIMERS.join(' ')}; do
	e=$(systemctl is-enabled "$t" 2>/dev/null)
	echo "TIMER $t \${e:-not-found}"
done
echo "${END}"
`;
}

/**
 * The probe's answer, or `{ ok: false, error }`. An answer cut off before its
 * end marker is "could not look", however much of it arrived.
 */
export function parseProbe(text) {
	const lines = String(text ?? '')
		.split('\n')
		.map((l) => l.trim());
	if (!lines.includes(END)) {
		return { ok: false, error: `probe output ended before its end marker: ${tail(text)}` };
	}
	const field = (tag) => lines.find((l) => l === tag || l.startsWith(`${tag} `));
	const rest = (tag) => field(tag)?.slice(tag.length + 1) ?? null;
	const exit = Number(rest('DRYRUN-EXIT'));
	if (!Number.isInteger(exit)) return { ok: false, error: 'probe printed no dry-run exit status' };
	if (exit !== 0) {
		const why = lines
			.filter((l) => l.startsWith('DRYRUN-TAIL '))
			.map((l) => l.slice(12))
			.join(' | ');
		return {
			ok: false,
			error: `unattended-upgrade --dry-run exited ${exit}${why ? `: ${why}` : ''}`,
		};
	}
	const cand = rest('CANDIDATES');
	if (cand === null || !/^\d+$/.test(cand)) {
		return {
			ok: false,
			error: `apt could not count pending security updates: ${cand ?? 'no answer'}`,
		};
	}
	const [update = 'unset', upgrade = 'unset'] = (rest('PERIODIC') ?? '').split(/\s+/);
	const timers = Object.fromEntries(
		lines
			.filter((l) => l.startsWith('TIMER '))
			.map((l) => l.split(/\s+/))
			.map(([, t, state]) => [t, state ?? 'not-found'])
	);
	const selected = (rest('SELECTED') ?? '').split(/\s+/).filter(Boolean);
	// Absent (an older probe's answer) is `null`, not "no candidates": the
	// judgement then falls back to the count.
	const names = field('CANDIDATE-PKGS');
	return {
		ok: true,
		origins: rest('ORIGINS'),
		selected,
		candidates: Number(cand),
		candidatePkgs: names === undefined ? null : rest('CANDIDATE-PKGS').split(/\s+/).filter(Boolean),
		refused: lines.filter((l) => l.startsWith('REFUSED ')).map((l) => l.slice(8)),
		needs: lines.filter((l) => l.startsWith('NEEDS ')).map((l) => l.slice(6)),
		needsError: rest('NEEDS-ERR'),
		auto: (rest('AUTO') ?? '').split(/\s+/).filter(Boolean),
		periodic: { update, upgrade },
		timers,
	};
}

/** Up to eight names, then a count, so one drift line stays readable. */
function listed(names) {
	return names.length > 8
		? `${names.slice(0, 8).join(', ')} and ${names.length - 8} more`
		: names.join(', ');
}

/**
 * A refused security update's POINT-RELEASE DEPENDENCIES (fleet-manager#258,
 * the operator on hadoku_site#833, 2026-12-11).
 *
 * The origin pattern is security-only, so unattended-upgrades cannot install a
 * security update that needs a package only a Debian point release ships. On
 * 2026-12-10 claw-1 and claw-2, imaged before 13.8, refused glibc
 * 2.41-12+deb13u6: libc6-dev u6 `Breaks: libdpkg-perl (<< 1.22.22)`, and
 * 1.22.22 is in 13.8 `stable`, not in `stable-security`. Every claw imaged
 * from 13.8 already had it.
 *
 * The probe simulates installing exactly the refused candidates (`NEEDS`
 * lines, apt's own resolution of their Breaks and Depends). What that pulls in
 * from outside the security archive is the plan. It is installable only when
 * every such package comes from Debian's own point-release pocket that pairs
 * with the security pocket the updates came from (`stable-security` pairs with
 * `stable`), and nothing is removed. Anything else is a `refusal`: a decision
 * the profile does not make.
 *
 * Packages from the security archive are not in the plan: unattended-upgrades
 * installs those itself once the dependency is in place.
 *
 * @returns {{ install: { pkg: string, version: string, from: string, fresh: boolean, auto: boolean }[],
 *             refusal: string | null }}
 */
export function pointReleasePlan(p) {
	const none = { install: [], refusal: null };
	if (p.needsError) {
		return {
			...none,
			refusal: `apt could not resolve what the refused updates need: ${p.needsError}`,
		};
	}
	const needs = p.needs ?? [];
	if (!needs.length) return none;
	const removed = needs.filter((l) => l.startsWith('Remv ')).map((l) => l.split(/\s+/)[1]);
	const inst = needs.filter((l) => l.startsWith('Inst ')).map(parseInst);
	const unparsed = inst.filter((i) => !i.pkg);
	if (unparsed.length) return { ...none, refusal: `apt printed an Inst line this cannot read` };
	const isSecurity = (i) => i.origins.some((o) => o.label === SECURITY_LABEL);
	const pockets = new Set(
		inst
			.filter(isSecurity)
			.flatMap((i) => i.origins)
			.filter((o) => o.label === SECURITY_LABEL && o.archive.endsWith('-security'))
			.map((o) => o.archive.slice(0, -'-security'.length))
	);
	const auto = new Set(p.auto ?? []);
	const install = inst
		.filter((i) => !isSecurity(i))
		.map((i) => {
			const own = i.origins.find((o) => o.label === POINT_RELEASE_LABEL && pockets.has(o.archive));
			return {
				pkg: i.pkg,
				version: i.version,
				from: own ? own.text : i.origins.map((o) => o.text).join(', ') || '(no origin)',
				fresh: i.fresh,
				auto: i.fresh || auto.has(i.pkg),
				own: Boolean(own),
			};
		});
	const foreign = install.filter((d) => !d.own);
	const plan = install.map(({ own: _own, ...d }) => d);
	if (removed.length) {
		return { install: plan, refusal: `installing them would REMOVE ${listed(removed)}` };
	}
	if (foreign.length) {
		return {
			install: plan,
			refusal:
				`${listed(foreign.map((d) => `${d.pkg} (from ${d.from})`))} would come from outside ` +
				`Debian's own ${[...pockets].join('/') || 'point-release'} pocket`,
		};
	}
	return { install: plan, refusal: null };
}

/** Debian's own Release `Label` for the main archive and its point releases. */
const POINT_RELEASE_LABEL = 'Debian';

/**
 * `Inst <pkg> [<old>] (<new> <Label>:<Version>/<Archive>[, ...] [<arch>])`, as
 * `apt-get -s` prints it. A package with no `[<old>]` is a fresh install.
 */
function parseInst(line) {
	const m = /^Inst (\S+) (?:\[([^\]]*)\] )?\((\S+) (.*?) \[[^\]]+\]\)/.exec(line);
	if (!m) return { pkg: null };
	const origins = m[4].split(/,\s*/).map((text) => {
		const o = /^(.+?):[^/]*\/(\S+)$/.exec(text.trim());
		return o
			? { text: text.trim(), label: o[1], archive: o[2] }
			: { text: text.trim(), label: '', archive: '' };
	});
	return { pkg: m[1], fresh: m[2] === undefined, version: m[3], origins };
}

/** `dpkg 1.22.22, libdpkg-perl 1.22.22 (Debian:13.8/stable)` for one drift line. */
function depList(install) {
	const froms = [...new Set(install.map((d) => d.from))];
	return `${listed(install.map((d) => `${d.pkg} ${d.version}`))} (${froms.join('; ')})`;
}

/**
 * What is wrong with an answered probe, one sentence each. Empty means the
 * node will install security updates on its next timer.
 */
export function judgeProbe(p) {
	const drift = [];
	const securityPinned = new RegExp(`\\b(l|label)=${SECURITY_LABEL}\\b`).test(p.origins ?? '');
	if (!securityPinned) {
		drift.push(
			`the dry run resolved origins "${p.origins ?? '(none printed)'}", and none pins label=${SECURITY_LABEL}`
		);
	}
	// EVERY PENDING SECURITY UPDATE MUST BE SELECTED, not merely one of them
	// (fleet-manager#258). On 2026-12-10 claw-1 had six glibc updates pending
	// and refused, and one containerd update selected; "selected is non-empty"
	// read that as converged. Judged by name when the probe listed them.
	const picked = new Set(p.selected);
	const missed = p.candidatePkgs
		? p.candidatePkgs.filter((name) => !picked.has(name))
		: p.selected.length
			? []
			: Array.from({ length: p.candidates });
	if (missed.length) {
		const named = p.candidatePkgs ? `: ${listed(missed)}` : '';
		const plan = pointReleasePlan(p);
		const fix = plan.install.length
			? plan.refusal
				? `; installing them needs ${depList(plan.install)}, which the repair may not install: ${plan.refusal}`
				: `; they need ${depList(plan.install)} first`
			: plan.refusal
				? `; ${plan.refusal}`
				: '';
		const why = p.refused?.length
			? `; unattended-upgrades refused them (${p.refused.join('; ')})${fix || ', and a policy rewrite does not change that'}`
			: fix;
		drift.push(
			missed.length === p.candidates
				? `${p.candidates} security update(s) are pending and the dry run selects none of them${named}${why}`
				: `${missed.length} of ${p.candidates} pending security update(s) are not selected by the dry run${named}${why}`
		);
	}
	if (p.periodic.update !== '1' || p.periodic.upgrade !== '1') {
		drift.push(
			`apt-config has APT::Periodic::Update-Package-Lists=${p.periodic.update} and ` +
				`Unattended-Upgrade=${p.periodic.upgrade}; both must be 1`
		);
	}
	for (const t of APT_TIMERS) {
		if (p.timers[t] !== 'enabled') drift.push(`${t} is ${p.timers[t] ?? 'not-found'}, not enabled`);
	}
	return drift;
}

/** `SUMMARY k=v ...`, the shape `parseSummary` and the converger read. */
export function summaryOf(p, drift, extra = {}) {
	const kv = {
		origins: drift.some((d) => d.includes('resolved origins')) ? 'wrong' : 'ok',
		candidates: p.candidates,
		selected: p.selected.length,
		drift: drift.length,
		...extra,
	};
	return `SUMMARY ${Object.entries(kv)
		.map(([k, v]) => `${k}=${v}`)
		.join(' ')}`;
}

/** The repair: both files from the policy, then the timers. Root via `sudo -n`. */
export function repairScript(policy) {
	const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
	return `set -eu
D="\${APT_CONF_D:-${APT_CONF_D}}"
sudo -n mkdir -p "$D"
printf '%s' '${b64(AUTO_UPGRADES_CONF)}' | base64 -d | sudo -n tee "$D/20auto-upgrades" >/dev/null
printf '%s' '${b64(renderUnattendedConf(policy))}' | base64 -d | sudo -n tee "$D/50unattended-upgrades" >/dev/null
sudo -n systemctl enable --now ${APT_TIMERS.join(' ')}
echo REPAIRED
`;
}

/**
 * The point-release repair: install exactly `plan.install` at the versions the
 * probe saw, then run unattended-upgrades, which installs the security updates
 * that needed them. Root via `sudo -n`.
 *
 * It SIMULATES FIRST, on the node, at the moment of install. The probe's plan
 * is minutes old by the time the converger acts on it; if apt would now
 * install anything other than exactly these packages, or remove anything, it
 * stops and says so (`POINTDEPS-CHANGED`) without installing. A package that
 * was automatically installed before (or is new, so a dependency) is marked
 * auto again afterwards, so the repair changes no package's manual/auto state.
 */
export function pointReleaseInstallScript(plan) {
	const pins = plan.install.map((d) => `${d.pkg}=${d.version}`);
	const want = plan.install
		.map((d) => d.pkg)
		.sort()
		.join(' ');
	const auto = plan.install.filter((d) => d.auto).map((d) => d.pkg);
	return `set -u
APT="-o DPkg::Lock::Timeout=300"
sim=$(apt-get -s -o Debug::NoLocking=1 install --no-install-recommends ${pins.join(' ')} 2>&1) || {
	echo "POINTDEPS-CHANGED the simulation failed: $(printf '%s\\n' "$sim" | tail -n 1)"; exit 0; }
got=$(printf '%s\\n' "$sim" | awk '/^Inst /{print $2}' | LC_ALL=C sort | tr '\\n' ' ' | sed 's/ $//')
rm=$(printf '%s\\n' "$sim" | grep -c '^Remv ')
if [ "$got" != "${want}" ] || [ "$rm" != 0 ]; then
	echo "POINTDEPS-CHANGED apt would now install [$got] and remove $rm, not exactly [${want}]"; exit 0
fi
if ! inst=$(sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -q $APT --no-install-recommends \\
	-o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold ${pins.join(' ')} 2>&1); then
	echo "POINTDEPS-FAILED $(printf '%s\\n' "$inst" | tail -n 2 | tr '\\n' ' ')"; exit 0
fi
${auto.length ? `sudo -n apt-mark auto ${auto.join(' ')} >/dev/null` : ':'}
echo "POINTDEPS-INSTALLED ${pins.join(' ')}"
if uu=$(sudo -n unattended-upgrade 2>&1); then
	echo "SECURITY-UPGRADE-RAN"
else
	echo "SECURITY-UPGRADE-FAILED $(printf '%s\\n' "$uu" | tail -n 2 | tr '\\n' ' ')"
fi
`;
}

function tail(text) {
	const t = String(text ?? '').trim();
	return t ? t.split('\n').slice(-2).join(' | ').slice(0, 200) : '(no output)';
}
