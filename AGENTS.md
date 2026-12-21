# hadoku-fleet-manager

Library + CLI that manages the hadoku CI fleet. Published as
`@wolffm/fleet-manager`, consumed **in-process by mgmt-api**. Not a service,
no port, no PM2 entry — **as deployed today**. `src/serve.ts` already ships a
standalone entrypoint (`FLEET_PORT`, defaulting to 4010, `FLEET_LOOPS=off` for
the cutover) meant to run as its own PM2 app once leave-hadoku-site Phase 2
lands; it is not wired to the `fleet` CLI and nothing runs it in production
yet (`docs/planning/fleet-manager-extraction-2026-08-29.md`).

**This repo is PUBLIC. `WolffM/hadoku-fleet-manager-private` holds the rest.**
It was cut from one squashed commit on 2026-10-22. The private repo
(checkout `~/repos/hadoku-fleet-manager-private`) keeps three things:

- **`docs/planning/`**, at the SAME relative path. `bash scripts/attach-private.sh`
  symlinks it into this checkout, so every `docs/planning/…` path cited here
  and in code comments resolves. Run it once per clone and per worktree. If
  the directory is missing, run that script; nothing was deleted.
- **The issue tracker up to the cut.** A bare `#N` in a comment or doc means
  that tracker's issue N, not this repo's. Cite issues filed here as
  `fleet-manager#N`. From any OTHER repo, cite the private tracker as
  `fleet-manager-private#N`; every pre-cut reference elsewhere was rewritten
  to that form on 2026-10-23, because this repo numbers from #1 again.
  In a commit message, write `WolffM/hadoku-fleet-manager-private#N`: GitHub
  links a bare `#N` there to THIS repo's issue N.
- **The 762 commits before the cut.** The same script grafts them under this
  repo's root, locally, so `git log` and `git blame` reach them.

**Where a thing goes:** code, tests, manifests and anything a stranger may
read go here. Incident write-ups, network or security detail, plans, handoffs
and issues about any of those go to the private repo. Write planning docs
through the symlink and commit them THERE. `publish-safety-guard.test.mjs`
fails the build if anything under `docs/planning` is tracked here, or if any
tracked file carries a private address, MAC, tailnet name or a
`.publish-denylist` entry. That list is gitignored here and mirrored in the
`PUBLISH_DENYLIST` secret. Keep the two in sync.

**A private repo is never named here**, in code, a comment, a test or a doc.
The denylist carries their names. Two appear under stand-in names, `bevy-crate`
and `wasm-game`, wherever an incident note or a fixture needs to say which
repo. Code that must reach a private repo reads its name from the operator's
manifest: a workload proof's target is `proofRepos[<capability id>]`
(`jobProofRepo`, `src/lib/workload-gate.ts`).

**A branch begun before the cut: REBASE it, never merge it.** The graft makes
old and new history look like one, so `git merge` succeeds and the result
looks clean. But `git push` ignores grafts, and that merge commit's private
parent would upload all 762 private commits. `check-public-history.mjs`
refuses it in pre-push; `--no-verify` skips that too, so do not. `git rebase
main` replays only the branch's own commits and is safe. A commit of the
branch's that touches `docs/planning` will then fail the build; move that
change to the private checkout.

**In THIS repo, push to `ppe`, never to `main`**
(`docs/planning/ppe-promotion-2026-11-01.md`). ppe is this repo's alone; every
other hadoku repo keeps its own push rules. `git push origin HEAD:ppe`; a
refused push means `ppe` moved, so `git fetch`, `git rebase origin/ppe`, push
again. CI (`check`) runs on every `ppe` push, and `ppe-promote.yml`
fast-forwards `main` to the newest green `ppe` commit at most every 30 minutes,
or once `ppe` has been quiet for 10 (`workflow_dispatch` with `force` promotes
now). A red push is reverted on `ppe` and an issue names its `Session:`
trailer, so end every commit message with `Session: <your session>`. `main`'s
ruleset refuses your push; a hotfix straight to `main` is the operator's, never
an agent's. The promoter and the main-to-ppe sync are `scripts/ppe/`. The pre-push hook runs only the two leak guards
(`check-public-history`, `publish-safety-guard`); the suite runs in CI, so run
`pnpm check` yourself before pushing anything you are not sure of. The version
is set by `publish.yml` at publish time (registry newest + 1 patch) and is
never committed; a committed version moves only for a deliberate minor or
major bump.

**When `main` has to move now**, in this order:

1. **The commit is green on `ppe` and the timer is just slow.** Promote it
   yourself. This is not a hotfix; nothing skips a check:

       gh workflow run ppe-promote.yml -R WolffM/hadoku-fleet-manager -f force=true

2. **The promoter itself is failing.** It pushes with an installation token of
   the hadoku-fleet-gates App that mgmt-api mints per run
   (`POST /api/repo/push-token`; there is no deploy key since 2026-11-16).
   mgmt-api's log line `[repo:push-token]` carries GitHub's reason. A 422
   "permissions requested are not granted to this installation" means the
   operator changed the App's permissions but the INSTALLATION has not
   accepted them yet; that blocked every promotion for ~12 h on 11-16.
   Tell the operator; it is a click on their side, not a code fix.
3. **An untested commit must reach `main` (CI or the promoter is down, and it
   cannot wait).** STOP and ask the operator to run `hotfix-push`. Agents never
   run it, nor hand it to `!`: running it IS the operator's consent, so it
   refuses without a real terminal and makes them type the repo name. Give
   them the command:

       cd ~/repos/hadoku-fleet-manager   # any checkout of this repo, any age
       # commit the fix (Session:/Trigger:/Evidence: trailers), then:
       node ~/srv/hadoku_site/scripts/admin/hotfix-push.mjs hadoku-fleet-manager

   It carries only the commits on neither `origin/main` nor `origin/ppe`,
   rebuilds them on a fresh `origin/main` without touching the checkout,
   shows what lands, and pushes as the App: the `ppe-main` ruleset's only
   bypass actor. A conflict stops it with nothing pushed. Afterwards
   `ppe-sync` merges `main` back into `ppe`. `publish.yml` publishes only on
   ci.yml's verdict for the commit, and a hotfix has none: its push run waits
   30 minutes and goes red, and the fix ships with the next promotion. To ship
   it at once, the operator also dispatches publish (a dispatch does not wait):

       gh workflow run publish.yml -R WolffM/hadoku-fleet-manager

   Source: hadoku_site `scripts/admin/hotfix-push.mjs`.

**Every commit message also carries `Trigger:` and `Evidence:` trailers**,
beside `Session:`. `Trigger:` is one of `plan` (a wave or planning doc),
`self` (this session found it), `alert` (a gate or page fired), `operator`,
or `peer:<repo>` (another project's session asked, by issue or message).
`Evidence:` is the measurement the change rests on: a log line, a gate's
output, a query, a reproduction. Write `Evidence: none` rather than leave it
out; that is a fact worth recording. The 10-26 to 11-09 audit had to infer
both from commit bodies, and only 126 of 371 commits even carried `Session:`.

## Before you work an item

From that audit (797 commits across this repo and hadoku_site's fleet paths;
private record `docs/planning/commit-audit-2026-11-09.md`). One commit in
five fixed an earlier commit from the same two weeks. These three rules
address where those fixes came from.

- **A request from another session is a hypothesis, not a diagnosis.** It
  arrives as an issue another repo's session filed, an alert text pasted into
  an issue, or a cross-session message. Before the first fix commit, reproduce
  it or measure it, and record what you measured in the issue. If the request
  names a mechanism, verify the mechanism separately: it is usually what is
  wrong. 30 of 38 peer-requested commits acted with no measurement and 21% of
  them needed a correction, against 5% for work an alert triggered. One was
  redone 56 minutes later because the mechanism the requester proposed did not
  work, which one probe would have shown. A request you cannot reproduce goes back to the requester with what you
  checked; it is not worked on spec.
- **A new gate starts quiet.** A new cron gate goes into `ADVISORY_JOBS`
  (hadoku_site `workers/monitoring-api/src/services/job-alerts.ts`) for at
  least 7 days, and is promoted to paging only once someone has read every
  failure in that window. The commit that promotes it states the count of real
  catches and false positives. A new push-time gate must exit 0 on current
  main, and on every repo it reads, before it blocks anything. identity-model
  G9 turned site main red on 17 tables the day it shipped. fleet-placement and
  cron-budget each went from new to downgraded within a week. Gate loosenings
  went from 2 in the first week to 17 in the second.
- **A large rollout dry-runs first and lists its readers.** A change that
  moves every node, every repo or every credential (node users, ppe, standby
  HA, key rotation) needs two things before it writes anything. First, a
  dry-run or shadow mode that reports what it would change. Second, a
  grep-built list of every reader of what it changes. The node-users cutover
  (`1a1bb8a`) needed 7 follow-up fixes, each of which was a reader nobody had
  listed.

**Live since 2026-08-30.** mgmt-api consumes it in production and the CLI runs
every fleet gate. Migration record:
`docs/planning/fleet-manager-extraction-2026-08-29.md` — read §3 (the client
contract) before adding any export, and §8 (traps) before touching the fleet.

**The four trees a change can live in — and why "published" is not
"deployed" — are in `docs/planning/deployed-not-published-2026-09-05.md`.**
Six fixes were correct, committed and inert because the thing running was
not the thing changed. Read it before concluding a fix did not work.

**Start at `docs/planning/workstreams.md`** if you are picking this up
cold — it is the live workstream board, newest entry first, and says which
wave is in flight. `docs/planning/handoff-2026-09-02.md` is deep background
once you need it: the all-JIT conversion and the five latent assumptions it
billed at once. `docs/planning/handoff-2026-08-30.md` is still the record for
everything before it. It is the shipping loop and its five failure points, the three separate
times a COMMENT has been read as evidence in this codebase, the invariants added
the day the extraction was verified, two ways mutation testing gave a false pass,
and what is actually still open.

**Vocabulary is settled in `docs/VOCABULARY.md`.** A **node** is a box; a
**claw** is a node whose only job is CI (a subset, not a synonym); a **runner**
is one `(node, repo)` registration. Never write bare `host` — it means three
different things. Read it before naming anything new.

## Critical rules

- **One question, one answer: `isLocalNode()`.** "Is this node the box I am
  running on?" is asked in `src/lib/node-identity.ts` and nowhere else. hokon
  refuses ssh to itself, so the false answer reads a node as permanently
  unreachable and the true answer runs another node's script here. It had FIVE
  implementations until 2026-08-30 and only one survived an FQDN;
  `scripts/lib/node-identity-guard.test.mjs` fails the build if a sixth appears.
- **Every command on a node acts as a ROLE: `admin`, `ci` or `dev`.** Node users are
  a first-party concept (operator, 2026-10-27). `src/lib/node-users.ts` is the
  only place a role becomes a user name. Pass `as:` on every `runOn`/`runOnSync`,
  use `nodeShell` in `src/`, and `sshDestination` for a hand-rolled ssh or rsync.
  Never write a user name, `/home/<name>`, `user@1000`, or `$(id -un)` to work
  out who a role is: until the cutover every CI job was root on its claw through
  the one shared user. `scripts/lib/node-users-guard.test.mjs` enforces it; see
  `docs/VOCABULARY.md` and `docs/planning/node-users-2026-10-27.md`.
- **`dev` is the role that runs the operator's agent sessions on a claw**
  (operator, 2026-11-19; `docs/planning/claw-sessions-2026-11-19.md`). It
  exists only on a node whose manifest entry names `users.dev`, and
  `nodeUser(m, 'dev')` THROWS everywhere else: there is no admin fallback,
  because a session as admin has passwordless sudo. `fleet node-users --dev
<node>` creates it (dry run by default). It never runs a CI job and never
  has sudo or a shared group. Its slice weighs `SESSION_WEIGHT` (25) against
  ci's 100, so CI wins a contended node. **A live session is active work**:
  a `claude` process of the dev user, counted as dev by `sessionCount`
  (`scripts/lib/drain-wait.mjs`) and folded into `busyCount`, so every drain
  waiter treats it as a job. The reboot and refresh cycles DEFER such a node
  before draining it (a drain stops new CI, never a session; waiting one out
  would only hold the node's CI capacity off). A session older than
  `SESSION_CAP_SEC` (24 h, operator 2026-11-21) is no longer counted: the
  cycle goes ahead and its line says so. Any new code that decides a node is
  idle enough to disrupt reads `busyCount`, never `jobCount` alone.
  **A session leases as its node** (`leaseIdentity`: `<node>-sessions`), with
  an edge key in the dev user's home that `--dev` delivers from the vault item
  `leaseKeyItem(node)`. It reads that item through hadoku_site's dev-vault,
  never this repo's: this repo is public and its vault key is its CI key. The
  facet proves the key by running `claude-lease whoami` as dev. Its GitHub
  credential is the node's own fine-grained token (`ghTokenItem`), logged into
  dev's `gh` by the same run and proven with `gh api user`; never the
  controller's login or `HADOKU_SITE_TOKEN`.
- **The reader for a facet may not read what the writer wrote.** Cgroup limits
  from `/sys/fs/cgroup/$(ControlGroup)/memory.max`, never `systemctl show`.
  Listeners from the process tree, never a `.env`. Registrations from the GitHub
  API, never a local record. Capabilities by EXECUTING the capability. A verifier
  that reads its own writer's artifact cannot fail — that is how `check:slice`
  stayed green while 11 of 97 units held the wrong kernel ceiling. **The
  idempotency check must read observed state too**, or a gate and a repair share
  a blind spot and fail together.
- **"I could not look" must never render as "nothing is wrong."** An unreachable
  machine, a missing checkout, an unreadable runner listing, zero repos scanned —
  each of these FAILS. Exit 0 with no evidence is a failure, not a pass.

  **Say WHY, and look twice before saying it.** Failing is the necessary half;
  a `catch {}` that discards the reason makes the finding unactionable, because
  a rate limit, a timeout and a deleted repo are three different jobs.
  `check-queue-health` named a repo and nothing else until 2026-09-07, and its
  five findings that day were undiagnosable after the fact. It also had no retry
  against a measured 0.13% transient rate — one blip in one repo out of 27 paged
  `@here`, and every one recovered untouched on the next run. `READ_ATTEMPTS` is
  2 and the reason is carried into the finding. Retrying is NOT tolerating: a
  repo that fails every attempt is still unreadable and still fails the gate.

  **Corollary: no gate may get EASIER to pass the worse the failure gets.**
  `queue-health` excludes runs past a one-hour ceiling from its p95, which is
  correct — two uncancellable runs from 2026-08-17/19 would otherwise pin it red
  forever. But it meant a 20-minute stall reddened while a two-hour one went
  green, because every casualty eventually crossed the line and left the
  percentile. On 2026-09-07 the fleet served nothing from 01:56 to 04:08 and the
  gate reported `ok: true, queued: 0` through the back half. If you exclude a
  category, check what happens when a real failure MANUFACTURES that category.
  The fix was an age band — `ZOMBIE_SECONDS`, days-old zombies versus fresh
  casualties — because the data telling them apart was already in hand.

- **`--json` is a contract.** mgmt-api cron jobs parse subcommand stdout and
  treat a non-zero exit as a FINDING, not a crash. Parseable stdout wins over the
  exit code. Breaking that turns every real finding into "the checker broke".
  **Which jobs, by name, is declared in `scripts/lib/json-contract.mjs`** and
  gated by the test beside it. The LIST is the declaration — this file carried a
  bare count instead, and was wrong twice. Renaming a subcommand under contract
  is a CROSS-REPO change; the gate names the mgmt-api file to fix in the same
  pass.
- **Manifests are operator config, not package content.** They are resolved
  through `FLEET_MANIFEST_DIR` — never a `__dirname` walk — and it defaults to
  `<site>/scripts/admin`. **That hadoku_site copy is the live one**: production
  reads it, and every writer (`reconcile --write-coverage`, `enroll`,
  `bootcamp --write`, `provision`) writes it. In THIS repo
  `manifests/fleet-runner-{manifest,coverage}.json` are TEST FIXTURES; an edit
  there changes nothing live. The data moves here at leave-hadoku-site Phase 2,
  not before. `node-profiles.json` and `egress-slices.json` are the exception:
  authored in `manifests/` and copied to the site (`manifests/README.md`). A node's `maxConcurrent` is its only per-node ceiling,
  thermal included — changing it is a safety decision, not tuning. (The tier
  ladder and `runner-tiers.json` were retired on 2026-09-21; see
  `src/fleet-loop.ts`.) Resolution must THROW on a missing directory: a
  manifest that resolves to nothing reports a healthy fleet of zero machines.
- **A CONDITIONAL GitHub call and an UNCONDITIONAL one do not cost the same, so
  a cadence that is safe for one can be fatal for the other.** The dispatcher's
  queued-runs listing sends an ETag and a 304 is genuinely free — measured, the
  budget does not move — so its ceiling is not its spend and it can run as often
  as you like. **Since 2026-10-16 every `ghGet` is conditional too** (`ghCache`
  in `src/lib/github-client-cache.ts`). This file used to say that a reader needing CURRENT
  state cannot send an ETag; that was wrong — a 304 is GitHub saying the body it
  would serve NOW is the one we hold, so the reap may delete on it. What stays
  true is that a listing which CHANGED between calls is charged: a busy repo's
  runner listing flips `busy` constantly. So a conditional read lowers the
  typical bill and leaves the CEILING where it was — size every cadence as if
  each call were charged, and never speed a timer up because 304s are free.
  Speeding up a timer speeds up **everything hanging off it**, and each thing
  needs its own arithmetic.

  This is not hypothetical. Moving dispatch from the ladder's 60s tick to its own
  15s one (2026-09-05) took the reap from 1,620 to 6,480 calls/hr against a
  5,000/hr budget, and the change reasoned carefully about the listing path only.
  The fleet then spent **19 minutes of every hour** unable to poll or mint —
  `remaining: 0` at ~:13 past, reset at ~:33 — which surfaced as `ci:queue-health`
  flapping and jobs that all started at ~:32 regardless of when they arrived.
  `REAP_INTERVAL_MS` now gates the sweep on its own clock, and
  `dispatch-pass.test.ts` asserts the per-hour arithmetic at fleet size.

  **Measure before estimating.** Since 2026-10-16 (#119) `GET /fleet` carries
  `githubBudget[]`: GitHub's own `x-ratelimit-*` per token plus this process's
  calls by caller. One `[gh-budget] window ended` log line per hour names every
  spender, and a page fires below 20% before anything is refused. Four
  blackouts were diagnosed by arithmetic before that existed;
  `docs/planning/api-budget-2026-10-16.md` is the last one.

  When the budget IS spent, `runner-health` suppresses further calls until the
  reset rather than retrying — a spent budget is one fact about the TOKEN, not a
  fault in one call. Suppression returns each function's **"could not look"**
  value (`null`, `{status:'error'}`, `ok:false`) and must NEVER return
  `unchanged`, which would tell the dispatcher its cached queue is still current.

- **When one node works and others do not, diff the NODES before reasoning
  about the code.** Issue #17 took three diagnoses; the two wrong ones were
  confident and came from reading source and a planning doc that described the
  design before a later commit changed it. The one that held was `ls -a` on a
  working node and a broken one, diffed: the broken ones carried a file GitHub
  had written server-side. A planning doc standing in for the code is the
  fourth time a COMMENT has been read as evidence here. Corollary: a backoff
  makes a broken node QUIET, so "zero failures" is not "fixed" — read the
  canary or the backoff file, not the absence of log lines.

- **`createFleetManager` is a singleton.** The moving code holds 16 module-level
  mutable singletons. It throws on a second call — do not "fix" that by removing
  the guard.
- **A host can be passive.** `FleetHost.controller` (default `true`) gates
  `start()`. `docs/control-plane.md` holds the controller assumption, which
  contracted subcommands are host-bound (`scripts/lib/json-contract.mjs`), and
  why `~/.hadoku/jit/*` and `standing.env` are per-node, not controller-local.
- **No AI attribution** in commits or PRs.
- **Never `runs-on: ubuntu-latest`.** The fleet form is
  `${{ fromJSON(vars.CI_RUNNER) }}` — BARE, no `|| '[...]'` fallback.
  `CI_RUNNER` is normally **SET**, to `["self-hosted","hadoku-builder"]`, and
  this package's `src/ci-runner-fallback.ts` writes it to every covered repo on
  every 10-minute tick; mgmt-api moves it to `"ubuntu-latest"` only while every
  claw is offline. Setting it by hand pins the fleet onto billed minutes and gets
  reverted within 10 minutes.

  It is persistent repo state: if this package stops running, the last value
  written stays and CI keeps scheduling. WolffM is a USER account, so there are
  no org-level variables to inherit — every repo carries its own. When auditing
  the form, **blank comments first**: several repos carry a comment reading "do
  NOT restore the `vars.CI_RUNNER || ...` fallback here", and a raw grep scores
  that as usage of the thing it forbids. `fleet check-runner-var` measures the
  live population; do not keep a census in this file.

  **Capacity may be UNMEASURED, and that is not zero.** `syncHostedFallback`
  takes `number | null`; `null` holds the tick and writes nothing. Under all-JIT
  every claw's capacity comes from the fast loop's probe, which is null until its
  first pass ~60s after boot — so runner-health's first tick after any restart
  reads zero claws on a healthy fleet (observed 2026-09-07 over three deploys:
  1, 10, 0, 3, against a steady 6 between them, with `runners_checked=true`).
  `desired` has no debounce, so one such tick would pin every repo to billed
  minutes. `census` draws the line as `ephemeralUnknown` and every consumer must
  consult it. The type does NOT enforce this at the call site: the sum of the two
  counts is a `number`, which satisfies `number | null` perfectly well. The guard
  is held by a tick-level test in `src/tests/hosted-fallback.test.ts`, not by the compiler.

  **Detection is guarded. WRITING still is not.** `fleet reconcile`'s own
  `runnerVar` finding (wave gates2, 2026-11-08; built from the shared
  `scripts/lib/runner-var.mjs`, the same classifiers `fleet check-runner-var`
  still exposes standalone for hand-running) catches a repo whose workflows
  read `CI_RUNNER` without it being set — the case `ci-runner-fallback.ts`
  named for a year before either existed. Neither WRITES
  the variable: `syncHostedFallback` is still the only writer anywhere, and it
  still iterates `coveredRepos()`, so it structurally cannot reach a repo that is
  not in the roster yet. A NEW repo therefore has no `CI_RUNNER` until the
  nightly reconcile admits it. That is why `hadoku_site/templates/*` still carry
  a fallback and must NOT be converted to bare: the bare form is correct for a
  covered repo and fatal for a template, whose output is by definition not
  covered yet.

  Since 2026-09-01 that fallback is `'"ubuntu-latest"'`, **not** the claw labels.
  A scaffolded repo has no runners either, so falling back to labels nothing
  carries aims its jobs at nothing and QUEUES them silently — the 854 minutes
  hadoku-games-host sat on 2026-08-23. Hosted builds it, and the repo moves to
  the fleet on its own once mgmt-api writes the variable. That also removes the
  last copy of the fleet's label set outside this package.
  `hadoku_site/scripts/test/template-runner-form.test.mjs` enforces both halves —
  no claw labels, and no bare form.

- **The CI job must stay named `check`.** It is this repo's required status
  context. Rename it and every PR becomes permanently unmergeable waiting on a
  context that never reports.
- **`pnpm lint` does NOT catch type-aware bugs; `pnpm check` does.** The
  type-aware set runs only under `ESLINT_TYPE_AWARE=1` (`pnpm run lint:types`),
  and `check` runs `lint:types` in place of `lint`, so CI fails a ppe push that
  breaks it (fleet-manager#250). A green `pnpm lint` alone is not evidence an
  async change is safe.
- **Files have a ceiling: 800 lines for source, 1,000 for tests** (operator,
  2026-10-31; wave 5n lane D) — pure-move splits kept stopping at 1,200-1,450
  lines because nothing made SIZE the target. `scripts/lib/file-size-guard.test.mjs`
  gates every tracked file under `src/`, `scripts/`, `herdr/`, `deploy/` against
  `scripts/lib/file-size-debt.json`, a ratchet that may only shrink: a listed
  file that grew, shrank, healed, or was deleted all fail until the entry is
  fixed. Lower one with `node scripts/file-size-debt.mjs --write`; raising one,
  or adding a new one, needs `--allow-growth <path>`. The post-waves refactor
  pass must empty this list.

## Known gaps — read before assuming these work

- **This repo is inside the fleet-wide gates.** It is in
  `fleet-runner-coverage.json`, `ci-watch.generated.json` and branch
  protection. It is deliberately NOT in hadoku_site's PAT rotation list
  (`manage_github_token.py`): a public repo holds no PAT, and its workflows
  fetch tokens from the vault with `KEY_SERVICE_FLEET_MANAGER`, which
  key-lifecycle rotates. It is NOT in coverage `facets`, and that is
  CORRECT rather than a gap: `deriveFacets` writes a key only for a repo with
  `@wolffm/*` dependencies, a UI app, or a micro-frontend, and this package has
  no `dependencies` field at all. So `check-header-fleet` / `check-tier-fleet` /
  `check-mf-externals` genuinely have nothing to say about it. Do not "fix" this
  by adding a facets entry by hand — the file is generated by
  `fleet reconcile --write-coverage`.
- **No guarded install.** See above — `pnpm-guarded-install.sh` lives in the
  hadoku_site checkout and cannot be invoked from here without vendoring.
- **`reconcile` truncates the repo universe at 500 and says nothing.** It reads
  `gh repo list <owner> --limit 500`. At 26 covered repos that is nowhere near,
  but nothing signals truncation, so crossing it would silently shorten the
  roster and `ci:fleet-coverage` would report clean coverage of a subset —
  the same shape as the zero-repo case that gate now refuses. Left unfixed
  deliberately: a guard against a limit the fleet is not close to is speculative,
  and the fix is a page-until-empty loop rather than a bigger number.

## Layers and the structure guards

Every non-test `.ts`/`.mjs` file under `src/` and `scripts/` has a layer.
Imports point DOWN this stack, and a domain never imports another domain:

    composition  →  surfaces  →  domain (lifecycle | ci-scheduling | tenancy)
                 →  observation  →  automation  →  state  →  access  →  config

- **`scripts/lib/layer-map.json` is the placement data.** Entries are ordered
  globs and the first match wins; `scripts/lib/layer-map.mjs` is the matcher
  and documents the placement rules in its header. A new file that no glob
  classifies correctly gets an entry with a `why`.
- **`scripts/measure-layers.mjs --json`** (after `pnpm run build`) walks the
  real import graph. Cut (iii), with observation as its own stratum below the
  domains, is the gated one. `scripts/lib/layer-guard.test.mjs` fails a NEW
  violation; `scripts/lib/layer-debt.json` lists the three left on purpose.
  Cuts (i), (ii) and (iv) are reported, not gated.
- **Fix an edge by moving the shared thing down** (a pure helper to config,
  a one-writer record to state, another system's data to access), never by
  reclassifying a file to whatever layer passes. A re-export from the old
  module does not clear the edge; the importer must point at the new home.
- **File size:** 800 lines for source, 1,000 for tests
  (`scripts/lib/file-size-guard.mjs`). Files already over it are listed in
  `scripts/lib/file-size-debt.json`, which may only shrink:
  `node scripts/file-size-debt.mjs --write` after a split.
- **`scripts/lib/f-guards/`** holds the other ratchets (one writer per
  record in `f3-one-writer.json`, the allowed readers of `pm2-hosts.json` in
  `debt.json`, and so on). Moving a function that a ratchet names moves its
  key in the same commit.

The target shape and why it was cut this way: `docs/planning/refactor-plan-2026-10-28.md` §3.

## Layout

| path           | holds                                                                                                         |
| -------------- | ------------------------------------------------------------------------------------------------------------- |
| `src/`         | the library: monitors, the fast loop, dispatch, supervision, `routes/fleet`                                   |
| `src/runners/` | JIT provisioning + placement (workstream B)                                                                   |
| `src/cli.ts`   | the single `fleet` CLI entry — one door, `COMMANDS` is the whole table                                        |
| `src/lib/`     | shared helpers — `node-identity` and friends                                                                  |
| `scripts/`     | what the subcommands spawn, plus `lib/` guards that read the source tree                                      |
| `scripts/lib/` | `tier-detectors.mjs` is a published subpath export; hadoku_site imports it                                    |
| `manifests/`   | test fixtures of the live manifest + coverage; `node-profiles`/`egress-slices` authored here. NOT published.  |
| `herdr/`       | herdr plugins (`hadoku.fleet`, `hadoku.sessions`), linked from a checkout. NOT published. See `docs/herdr.md` |
| `docs/`        | operations + the migration plan                                                                               |

## Secrets

Via the `hadoku_site` broker only. `.devvault.local.json` (gitignored) holds this
checkout's vault key; dev-vault resolves it from CWD, so commands must run from
the repo root. NEVER a `.env` file, never a raw token in an npmrc.
