# Hosting nodes and leases

The fleet can lend a node to a **tenant**: another repo's resident workload,
served beside CI or on a box with no CI on it. The scope was set by the operator on 2026-10-24. The fleet
gets nodes online, reports their status, and **serves the resources it declares**.
The tenant decides which node runs its work INSIDE its slices, and owns
failover and alerting. Since 2026-10-28 (operator ruling, fleet-manager#16)
the fleet can also pick the nodes for a tenant's slices and meet its demand
for them: see "Slices on demand" below. A tenant opts into that with
`placement.auto: true`; without it, the fleet only plans.

A tenant may also rank the nodes it wants with `placement.order`, best first
(cardtable: `["claw-8", "claw-9", "claw-5"]`, its slowest claw last). The plan
ranks listed nodes in that order ahead of everything else, and only then by CI
cost. It is a ranking, not a filter: a listed node that fails a `require` rule
is still refused, and an unlisted node that fits ranks after the list.

The first tenant is hadoku-cardtable, which hosts Forge matches. Its request is
`docs/requests/FLEET_MANAGER_FORGE_HOSTING.md` in that repo.

## Leases: a node for a window

```sh
fleet drain claw-8 --kind lease --for 48h --reason "cardtable stress lease"
fleet drain claw-3 --kind lease --for 20m --reason "cardtable calibration"
fleet drain claw-3 --undo                     # end it early (cancels planned drains too)
fleet drain claw-3 --undo --keep-planned      # lift only the drain in force
```

A bare `--undo` also cancels every drain planned for the node. An automated
hold (qualify, bootcamp, the refresh cycle) lifts what it set with
`--keep-planned`, so a lease someone planned for later survives it.

A lease is a drain that **ends by the clock**. Every reader treats a record past
its `until` as absent, through one function (`effectiveDrains`), so the
dispatcher, the gates and `--status` cannot disagree about whether a lease is
over. A drain never kills a running job: wait for `fleet drain --status` to say
`drained` before starting load.

`--in 30m` / `--at <iso>` schedule a drain instead of starting it. Scheduled
drains appear in `fleet node-status --json` under `notices` until they start.

**One of a tenant's nodes at a time** (fleet-manager#265). A drain that would
keep two of one tenant's primary nodes out at once is refused, naming the
tenant and the node already out; `--force` overrides. "Out" is the tenant's
own reading: cardtable places nothing on a claw whose drain starts or ends
within 30 min, whatever the kind. So a lease counts for the 30 min before its
start and before its end, and its body does not (cardtable serves on a leased
claw). A maintenance, training or reboot drain counts for its whole body too.
A short lease is inside its own end's window from the moment it starts.
The reboot and refresh cycles defer on this refusal, without a finding.

```sh
fleet drain claw-8 claw-9 claw-10 --kind lease --for 20m --reason "agent install"
fleet drain claw-8 claw-9 claw-10 --reason "agent install" --each './install.sh "$FLEET_NODE"'
```

Naming several nodes **rolls** them. It drains the first and waits until its
drain has ended and `node-status` reads it usable for each of its tenants
again. Only then does it drain the next. A step ends by `--for`, or by
`--each`: the command runs once the node's drain is written, and exit 0 lifts
it. A step whose node is not serving again within 15 min stops the roll and
names the nodes it never drained. So does a refused drain, or a failed
`--each` (that node stays drained).

## Hosting nodes

```sh
fleet hosting claw-9 --tenant cardtable --memory 4G --cores 4 --shared   # CI stays
fleet hosting claw-8 --tenant cardtable --memory 12G --cores 6           # whole box, no CI
fleet hosting claw-9 --install ./run --sha256 <hex>   # the tenant's executable, root-owned
fleet hosting claw-9 --restart                        # after the agent upgrades itself
fleet hosting --check                                 # declared vs observed, from the kernel
fleet hosting claw-9 --end --in 30m                   # at least 15 min of notice
fleet hosting claw-9 --keep                           # take the end back, units still there
fleet hosting claw-9 --remove                         # after the end has passed
fleet hosting claw-9 --ci-shaped [--wait] -- <cmd>    # a process contained as a CI job is (tests)
```

Every action takes `--json`: one document on stdout, `{ ok, action, node,
state, reason, ... }`, and exit 0 only when the action was done. A declaration
is `ok` only once `--check` reads the whole guarantee back.

A node may hold several shared slices, one per tenant (claw-4 holds
pygmalion and archivebot). A declaration for a tenant new to the node goes
through that tenant's placement plan and the node's fit with every other slice
already counted. On such a node every other action names its tenant
(`fleet hosting claw-4 --tenant archivebot --reassert`), and the door refuses
to guess. The parent `hosting.slice`'s protection and CI's headroom are sized
from all of the node's slices; removing one re-asserts the rest at the new sum.

`fleet hosting-verify` runs `--check` hourly inside mgmt-api and re-asserts any
slice that is not guaranteed, from its record (fleet-manager#31). A slice the
re-assert does not fix pages once, then daily; a node that did not answer is
logged, not paged, because node-status pages it already.

It also re-asserts one guaranteed slice per node whose CI line sits over a
tier-1 system slice's guarantee (the advisory `hosting-ci-headroom-tier1`;
`REASSERT_REPAIRS` in `src/lib/node-resources.ts`). Garage's `garage.slice`
holds 1.5 GiB on each zone, and CI's `MemoryHigh` must leave it, so a
guarantee that changes moves CI's line within the hour, with no restart (a
re-assert restarts a tenant only when a unit's text changed). On 2026-12-03 the
first such line was moved by hand on claw-8, claw-9 and claw-10. An advisory
that survives its re-assert stays an advisory, never a page.

The same way, `hosting.slice` and Garage's `garage.slice` carry tier 1's IO
weight (`TIER1_IO_WEIGHT`, 1000 against CI's default 100, both top-level
beside `user.slice`). It is inert until a disk enforces weights (io.cost or
BFQ), which no claw did on 2026-12-03; it is declared first so the A/B that
decides io.cost measures the weights tier 1 will really carry. A parent
without it is the advisory `hosting-io-weight`, which the hourly re-assert
writes: only the parent's unit changes, set on the live cgroup, no tenant
restarts. Garage's toolchain repair applies a slice-only change the same
way, without restarting Garage.

The same pass sweeps **every** node's pm2 daemons, not only the nodes a tenant
holds, for a pm2 tenant's app under another user: running, or saved in a dump
that a reboot brings back (`lib/hosting-pm2-strays.mjs`, fleet-manager#43). A
tenant's pm2 names are its app plus whatever its own dump holds (archivebot runs
as `archive-bot`). On 2026-11-01 the admin user's pm2 on claw-4 and claw-6 still
carried pygmalion from before its 10-29 move into `pygmalion-svc`, resurrected by
a reboot, and a secret rotation reached only the tenant's copy. A stray pages
like an unconverged slice and is never removed by the verifier: run
`pm2 delete <name> && pm2 save --force` as its owner. Without `sudo -n` (hokon)
only admin's own pm2 is read, and any other user's daemon is reported unread.

### Two modes

**Shared** (`--shared`) is the default for cardtable. CI keeps the box and ranks
below the slice. The operator's priority, 2026-10-25, is pm2 and deploy CI first,
then the tenant, then all other CI. Deploys run on hokon, which never hosts, so
on a claw the tenant outranks every CI job. **What the slice is not using goes
back to CI**:

- **CPU**: the slice's parent `hosting.slice` has `CPUWeight=10000` against
  `user.slice`'s 100 (where CI runs). The slice's own `CPUQuota` caps it at the
  declared cores. Measured on claw-9 on 2026-10-25 with CI saturating 8 CPUs:
  the slice got 3.96 of its 4. Equal weight gave 3.35. When the slice is idle,
  CI gets all of them.
- **Memory**: `MemoryMin` on the slice and its parent. CI's ceiling does not
  move. Instead the dispatcher **holds back** the part of the slice the tenant
  is not using, reading the slice's `memory.current` on the same ssh as free
  memory, so no new job is admitted into it. The whole declaration is held
  back for 10 minutes after a declaration, and while the slice holds less than
  256 MiB (the agent is not up yet).
- **OOM order**: every CI unit runs at `oom_score_adj` 500, and the agent at
  -500. A CI job that grows into the tenant's share anyway is the one the
  kernel kills.

**Whole** (no `--shared`) holds CI off the node with a drain of `kind:
hosting`, so the tenant has the box alone. Use it for a node too small to share,
or one the tenant wants free of CI.

### What is served, and where it is read back

Nothing is read from a unit file the fleet wrote.

| fact                   | written by                                                                                                                                                         | read back from                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| memory                 | `MemoryMax`, `MemoryMin`, `MemorySwapMax=0` on `hosting.slice/hosting-<t>.slice`                                                                                   | `memory.max`, `memory.min`, `memory.swap.max` in its cgroup                         |
| protection reaches     | `MemoryMin` on `hosting.slice`                                                                                                                                     | the parent's `memory.min` (a parent at 0 caps the child at 0)                       |
| cores                  | `CPUQuota=N*100%`                                                                                                                                                  | `cpu.max`                                                                           |
| priority               | `CPUWeight=10000` on `hosting.slice`                                                                                                                               | the parent's `cpu.weight`                                                           |
| the agent's own user   | `useradd --system`, nologin, its own group                                                                                                                         | `getent`, `id -G` against the CI user's groups, `sudo -l -U`                        |
| files                  | home 0700 owned by the agent; executable and its dir root-owned; a pm2 tenant's tokenless `.npmrc` (0600) and its `/etc/logrotate.d/hosting-<app>` (daily, 7 kept) | `stat`; each declared file by its sha256                                            |
| agent supervised       | system unit, `User=`, `Restart=always`, started by a `.path` unit                                                                                                  | the process on the port: its uid, cgroup and `oom_score_adj`                        |
| CI ranks below         | `ciUnitProperties` on every CI unit, and the standing units' drop-in                                                                                               | every `Runner.*` process: in `runners.slice`, `oom_score_adj ≥ 500`                 |
| CI's headroom (shared) | `MemoryHigh` on `runners.slice` = its `MemoryMax` less the declared slice                                                                                          | `memory.high` against `memory.max` in its cgroup                                    |
| no CI (whole only)     | drain record `kind: hosting`                                                                                                                                       | the process tree: no `Runner.Listener`, no `Runner.Worker`                          |
| controller-only port   | ufw: the controller's LAN address. Tailnet: `hosting-<t>-port.service` drops the port in the `raw` table for every source but the controller's tailnet addresses   | connecting: the controller must get in, another node must time out on every address |

**The agent runs as its own system user** (cardtable §9). The fleet supervises
it and never ships it: `--install` streams the tenant's file over ssh straight
into a root-owned path, checks its sha256 there, then swaps it in. No step
passes through anything the CI user can write. **The CI user keeps NOPASSWD
sudo on the claws** (operator ruling, 2026-10-25), so the separate user stops a
job reaching the agent without sudo. It does not stop a job that deliberately
becomes root.

**The port is open to the controller and nothing else, and that is tested by
connecting.** tailscaled puts its own `ts-input` chain first in INPUT, and it
ACCEPTs everything on `tailscale0`, so ufw never sees tailnet traffic. Any ufw
rule for the tailnet, the mesh allow included, is decoration. On 2026-10-27
claw-8 reached claw-9's agent over the tailnet while `ufw status` showed a
controller-only rule; 0.34.91 then prepended tailnet rules to ufw, and claw-1
still got in. The drop now lives in the `raw` table's PREROUTING, which runs
before every filter chain and which tailscaled never touches, held by a oneshot
unit that re-asserts it at boot and on every deploy. `--check` and
`node-status` probe the port from the controller (must connect or be refused)
and from another node, tried in turn until one answers (must time out on the
LAN and both tailnet addresses). No node able to look is blocking, not a pass.

**A re-deploy that changes no unit leaves the agent running.** A restart kills
the tenant's JVMs, so the agent restarts only when its slice or service unit
actually changed. And a restart signals only the agent: the unit carries
`Delegate=yes` and `KillMode=process`, so the tenant places its workers in its
own sub-cgroups and they outlive the agent (cardtable's JVMs keep their
matches). The slice's `MemoryMax` and `CPUQuota` still bound the whole subtree.
`--remove` kills the workers before it removes the unit.

**Protection keeps pages, not latency.** In cardtable's A6 (2026-10-27) a
global memory squeeze left every one of the slice's pages in place, because
`memory.min` held, and its threads still stalled 66 s in direct reclaim. CI's
ceiling is the node's RAM less its floor and does not subtract the slice, so CI
alone can cause that squeeze. On a shared node the deploy therefore gives
`runners.slice` a `MemoryHigh` of its `MemoryMax` less the slice: past that, CI
reclaims its own cache and is throttled before the box is. Minted units run at
`MemorySwapMax=0`, so this cannot become the swap thrash that keeps
`MemoryHigh` off `runners.slice` everywhere else.

**Placement reads that line (fleet-manager#191).** With no swap, CI memory
that cannot be reclaimed and sits above the line is not killed. The kernel
throttles every job on the node instead. On claw-8 (line 8,235 MB of 15.9 GB)
two cardtable Forge jobs put the node in a memory stall of 75-95% for 20-51
min at a time, with 3 GB still free on the host. The tick's probe reads
`runners.slice/memory.high` on every hosting node (`src/runners/ci-line.ts`).
A heavy job is refused when one more heavy reserve, plus 10%, would not fit
under it. No queue wait lifts that, and a lone heavy job is never refused.
Light jobs count too: any job is refused once the jobs already running, plus
it, would take more reserves than the line holds (no margin for a light job,
whose reserve is the node's p95 over every job). The heavy clause alone let a
light job pair past claw-8's line after its Garage guarantee lowered it to
6,699 MiB, and the pair sat at 99% memory stall for two hours.

**The firewall does not reach loopback.** A CI job on the same node connects to
the agent over `127.0.0.1`, which ufw never filters. So the port being closed to
other nodes is not authentication: the tenant authenticates every request
(cardtable signs them).

**Cores are a quota, not pinned CPUs.** A JVM may not read a nested cgroup's
quota, so size thread pools explicitly (`-XX:ActiveProcessorCount=N`).

**Swap is off for the slice.** A JVM that swaps misses the 5 s AI decision
cutoff and plays worse without raising an error. Running out of memory fails
loudly, and the tenant can handle that.

**The tenant is owed notice.** `--end`, and a `reboot` drain on a hosting node,
must start at least 15 minutes ahead unless `--force`. On a whole-box node any
drain is refused at short notice. On a shared node, a maintenance drain only
takes CI off and needs no notice; it still counts against the tenant's nodes
out at once (see Leases above). `node-status` reports a hosting node that
rebooted with no reboot drain ahead of it.

## Slices on demand

```sh
fleet hosting-demand cardtable --slices 2 --release-order claw-6,claw-5 --json
fleet hosting-demand cardtable --json        # the view only
fleet hosting-converge --dry-run --json      # what the converger would do now
```

The tenant says how many slices it wants, as a **count**, on every poll. The
same N is a no-op, so a restart, a lost call or a duplicate cannot drift it.
The controller runs `fleet hosting-converge` every 5 minutes, and it meets
the count within the request's `slices.min..max`.

**Units and claws are two numbers** (operator, 2026-11-04). The count is in
**units**: `slices.unit` is one unit of capacity, and `slices.min..max` count
units. A **claw** is a failure domain. Each claw holds at most one slice of a
tenant, and that slice is **k units** big: k follows what the claw can lend,
so a strong claw takes several units and a weaker one may hold its one. How
many claws the units spread over is the **spread floor**: the tenant's own
`spread.minNodes`, else the fleet's `FLEET_MIN_NODES` (3,
`scripts/lib/hosting-request.mjs`). The tenant's number overrules the fleet's,
up or down. A singleton or a one-slice service is one claw by definition: its
other copies are `availability.standby`, below.

```json
"slices": { "unit": { "memoryMb": 4096, "cores": 4 }, "min": 2, "max": 6 },
"spread": { "minNodes": 3 }
```

The converger wants `max(demand, minNodes)` units, never past `max`, on at
least `minNodes` claws. `hosting-demand` reports `limits.minNodes`, and the
last pass carries `demanded`, `minNodes`, `desired` and `servingUnits`.

- **Too few:** first one unit on each new claw from `fleet hosting-plan`'s top
  picks until the floor is met. Then each further unit goes to the best claw
  with room for it, by the tenant's `placement.order`: a held claw is
  **resized** in place, a new one is **declared**, and a held claw wins a tie.
  Both go through `fleet hosting`, which observes the node and applies the
  tenant's placement and `slices.max` again. A resize sets the new limits on
  the running cgroups (`systemctl set-property --runtime`) and does not
  restart the agent: `daemon-reload` alone leaves a running slice's limits as
  they were (measured on claw-5, 2026-11-04).
- **Too many:** from the head of the tenant's `--release-order`, always with
  the tenant's `noticeMin`: it ends a whole claw while more than `minNodes`
  would remain and the claw holds no more than the excess. Otherwise it
  **shrinks** the claw toward one unit. Only the tenant knows what a slice
  holds, so with no order it ends nothing and says so.
- **A shrink** is an end with a size, `fleet hosting <node> --tenant <t> --end
--in 15m --memory 4G --cores 4`. The record gets `until` and `shrinkTo`. It
  goes on serving at full size, still reserved against CI, and never lapses.
  Its `ends` notice carries `shrinkTo`, and `hosting-demand` lists it under
  `declared` with both fields, not under `ending`. Once the notice has run, the
  converger re-declares it at the smaller size. `--keep` takes a shrink back,
  as it does an end.
- **Past an end:** it removes the units.

It **acts only for a tenant whose hosting.json says `placement.auto: true`**.
For every other tenant it reports what it would do (`planned`), and
`hosting-demand` returns that view, so a tenant can compare it with its own
judgement first.

A slice on a node that cannot be reached, that fails a required rule, or
that has another drain starting within its notice is **unplaceable**. It is
not counted as serving, and it is never ended by the converger: the tenant
moves its work off and names the slice in its release order.

**`service-host` is earned by a rehearsal** (`fleet prove-service-host`,
`scripts/lib/service-host-rehearsal.mjs`, 2026-12-11, in shadow). The probe
only reads that pm2, cloudflared and the state root are present. On
2026-11-24 claw-8 passed every probe line while holding a standby slice with
no deploy, no dump and a tunnel answering 404. So at `bootcamp --prove`
the rehearsal runs this door's `deployScript` for
a `svccanary` tenant. It starts a node app under that tenant's pm2 as
hadoku_site's deploy does, and checks from `/proc` that the listener runs as
the tenant inside its slice. It restarts the unit and waits for the app to
come back from the dump. It asks the running cloudflared, through a root
temp copy of its config with one added rule, where `svccanary.invalid`
routes. Then `removeScript`, `leftoversScript` and a `userdel` undo it, and
anything left over fails the proof. On a node that already hosts tenants the
canary's slice goes under the parent slice as it stands, so no tenant's
limits, CI headroom or units change. A node whose parent slice does not hold
the sum its records say, or with under 512 MiB available, is left alone
(inconclusive). The live config is never touched: only
a restart rereads it, and a restart drops every tenant's connections.
`node-users` reports `svccanary-svc` as advisory, not unclaimed: it exists
only during a run, and a run removes it.

**A service is placed only on a node the fleet has watched stay up.** Every
`kind: service` tenant is implicitly held to `label:service-host` (the node
CAN serve) and `reliable-host` (it DOES stay up), judged from the 5-minute
capacity samples over the last 14 days (`scripts/lib/host-reliability.mjs`).
A sample counts as down when the node was unreachable, offline or sick
without being drained, so a planned reboot does not count. Nor does a sample
taken while the fleet was dark (at least 3, and at least half, of the
in-service claws down at the same tick, the rule the fleet-outage post uses):
that is the observer, the network or the power, and it would charge every claw
the same minutes. An outage is two or more down samples in a row. There are
two bars:

| bar  | asked of                      | passes with            |
| ---- | ----------------------------- | ---------------------- |
| EARN | a node offered a NEW slice    | ≤ 30 min, ≤ 1 outage   |
| KEEP | a node about a slice it holds | ≤ 240 min, ≤ 3 outages |

A node that fails EARN keeps what it hosts and is given nothing new until the
outage ages out of the window. One that fails KEEP makes its slices
unplaceable, so a service with a standby moves to it. Under 72 hours of
samples is "cannot tell" on both bars: no new slice, and no held one taken
away. `fleet hosting-plan` names the minutes and outages behind every refusal.

**A singleton service is never given a second slice.** Its move goes through
hadoku_site's mover (`service-move`, hadoku_site#491), and the converger says
which node the plan would pick. A singleton on a node that cannot be reached
is never moved off unless it declares `availability.fence: "data-lease"`.
That means a dataplatform lease, with state kept off the node, as pygmalion
does. Two writers are worse than none.
A fenced singleton may also ask for `availability.standby: N`: N more running
copies, each on its own node, that wait on the lease. The plan lists them in
their own `standby` entry, held to every rule the primary is, `runtime`
included. A standby's record carries `role: "standby"`, so it never counts
toward `slices.max`, as serving, or as a second writer. The converger meets the
count with `fleet hosting <node> --role standby`, only beside a primary held in
this layer (a standby of an app-layer instance would be a second instance). It
replaces an unplaceable standby rather than ending it, and ends one past the
count with the tenant's notice. A role never flips in place: promotion is the
lease's job. What a service must do
to earn that fence, and how to request it, is
[service-state.md](service-state.md).

## The placement record, and its reader

```sh
fleet hosting-placement watchparty --json              # live: one ssh per slice node
fleet hosting-placement cardtable --json --max-age 55  # the per-app copy, when younger
fleet hosting-placement --json                         # every registered tenant, under apps[]
```

Where the fleet has placed an app is the hosting ledger itself. There is no
second placements file (design: `capability-placement-2026-10-28.md` §3.1).
The slices say which nodes: `fleet-hosting.json` for shared ones, and drain
records of `kind: hosting` for whole ones. Each primary slice carries the
`epoch` it was declared with. What outlives a slice lives in
`fleet-hosting.json` under `apps.<app>`:

| field      | what it is                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------ |
| `epoch`    | the last fencing token issued. It only goes up, even while the app holds no slice          |
| `move`     | a singleton's open move: `{ from, to, epoch, openedAt, by }`                               |
| `lastMove` | the last move once closed, with `closedAt` and `outcome: committed \| aborted`             |
| `ended`    | slices `--remove` took away in the last 24 h, so a reader can tell "ended" from "vanished" |

**The one writer is the `fleet hosting` door.** The converger and hadoku_site's
mover both act through it:

- A primary declared on a node that did not hold the app gets the next epoch.
  The epoch is written before any record carries it. A re-declare of the slice
  already there keeps the epoch it has.
- A singleton never gets a second primary by accident. Its second place is a
  move, said with `--move` on the new node:
  `fleet hosting claw-4 --tenant watchparty --memory 1536M --cores 2 --shared --move`.
  That issues the new epoch and opens the move, and the old node keeps serving.
  Only one move is open at a time.
- Ending or removing the slice on the node it leaves (`--end --in 15m` after
  the mover has stopped it there and the new node serves) **commits** the
  move. Ending or removing the new node's slice **aborts** it. An aborted
  move's epoch is never given back.
- `--keep` on a singleton is refused while another primary holds it, and
  the converger never keeps such a slice: after a commit, the old node's copy
  is stopped and its state is gone. While a move is open the converger leaves
  the app alone and reports it (soft).

A record from before epochs carries none, and reads as epoch 0. The next
placement or move issues epoch 1. hadoku_site's first fleet-placed commit is
the bootstrap.

**What the reader says** (contract 1, reviewed by cardtable, hadoku_site and
watchparty in the private `hosting-placement-reader-2026-10-31.md`):

```jsonc
{
  "contract": 1, "generatedAt": "…", "cached": false, "ok": true, "app": "watchparty",
  "tenant": { "kind": "service", "auto": true, "singleton": true, "fence": null,
              "slices": { "min": 1, "max": 1 }, "noticeMin": 15, "port": 8079 },
  "placement": { "state": "placed", "epoch": 0, "nodes": ["claw-6"], "target": null },
  "slices": [ { "node": "claw-6", "mode": "shared", "role": "primary", "epoch": null,
                "since": "…", "until": null, "declared": { "memoryMb": 1536, "cores": 2, "port": 8079 },
                "observedAt": "…", "reachable": true, "state": "guaranteed", "why": null,
                "observed": { … }, "findings": [ … ], "notices": [ … ],
                "ci": { "jobs": 1, "heavyJobs": 0, "max": 1, "load1": null, "cores": 4, "at": "…" } } ],
  "ended": [], "lastMove": null, "demand": null,
  "converger": { "at": "…", "live": true, "desired": 1, "serving": ["claw-6"], "actions": [], "blocked": [], "unplaceable": [] },
  "offers": { "at": "…", "ranked": [ … ], "refused": [ … ] }
}
```

- `placement.state`: `unplaced` when no primary slice is in force. `moving`
  while a singleton's move is open: `nodes` is still `[from]`, `target` is
  where it goes, and `epoch` is already the new one, because it goes up when
  the move OPENS so the mover can hand it to the new node's first start.
  `placed` otherwise. A singleton's `nodes` is its one serving primary.
  Another tenant's is every primary in force that is not ending, in its
  release order and then oldest first.
- `slices[].state` comes from the same check `fleet hosting --check` runs
  (lib/hosting-check.mjs), on this app's nodes only: `guaranteed`,
  `not-guaranteed` (the node answered and something is missing; `why` says
  what), `unknown` (it did not answer), or `ended` (past its end; not probed).
  `declared.port` is the record's. When it differs from the registered
  hosting.json, that is the advisory finding `hosting-port-drift`.
- `offers` is the converger's last pass, so the reader sshes no other node. A
  singleton's offers are its move plan.
- **"I could not look" is `ok: false` with `error`.** That covers an
  unreadable registry, ledger, drain, demand or converger file, a slice node
  that did not answer, and a record that cannot be read as one placement (a
  singleton held twice with no move open, or an open move naming a node that
  holds nothing). An unreadable ledger gives `placement: null`, never an empty
  `unplaced`. Exit 0 whenever the document was written, `ok: false`
  included (reader draft §2: the document says it, not the exit code); 2 for
  a usage error or an app that is not registered. The document is on stdout
  in every case.
- `slices[].ci` and `offers.ranked[].ci` are the node's CI pressure, a
  RANKING input for the tenant, never a bar (§5b):
  `{ jobs, heavyJobs, max, load1, cores, at }`, from the newest dispatcher
  decision-log row (`~/.hadoku-mgmt/dispatch-decisions/`) whose `capacity[]`
  names the node. `jobs` is the walk's `busy`, `cores` comes from the
  manifest, and `load1` is always null because nothing persisted carries
  load. **`null` means unmeasured, not idle:** no row in the last 5 minutes.
  The dispatcher writes a row only when it decides something, so a quiet
  fleet reads null. No ssh, and the day file is read from its end.
- No speed figure in contract 1 (cardtable keeps its own, §5b).
- `--max-age N` serves the last whole document for that app, kept per app in
  `~/.hadoku-mgmt/hosting-placement-last/<app>.json`, with `cached: true`
  while it is younger than N seconds. Without it the read is live. That copy
  is the only file this command writes.

hadoku_site's deploy of a `"placement": "fleet"` row reads `placement.nodes[0]`
live (no `--max-age`). It refuses while `moving` or `unplaced`, and gates red
on drift from its committed `{ node, epoch }` (hadoku_site#491 part 2).
cardtable polls it every 60 s with `--max-age 55`, ranks by `ci` ahead of its
own core speed, and ignores `epoch`. Until it has dual-read for a few weeks it
keeps reading `node-status`, whose contract number is separate.

## Service eligibility: which repos a node may run

```sh
fleet hosting-eligibility --json
```

hadoku_site gives each machine its own 7-day credential for each service
identity it may run (its `service-grants-2026-10-31.md`), and the credential
has to be on the node BEFORE the service starts there (fleet-manager#42). Where
a tenant runs now is too narrow for that: the converger moves a
`placement.auto` tenant by itself. So the document says both, per node:

- **`placed`**: the node holds a slice of the tenant in force now, read from
  the ledger. That covers a primary or a standby, one that is ending, and an
  open move's target, which holds its slice before the mover starts it.
- **`eligible`**: for an auto tenant, `placed` plus every **candidate**. A
  candidate is a node that passes every rule of the tenant that is a fact about
  the node. That means each `placement.require` rule, `runtime`, the unit
  fitting the node with no slice on it, and the `ciMayRead` filter once it is
  one. Anything a later pass may change is left out: a drain or lease, other
  tenants' slices, `slices.max`. Those decide when the converger moves the
  tenant, not whether it may. A credential that followed them would be minted
  and retired every time a lease began. For a tenant without `auto`,
  `eligible` is `placed`. Nothing moves it except a person going through
  `fleet hosting`, which writes the slice before the service starts. A
  credential on every node it merely fits would widen what a leak exposes.
- **`unknown`**: an auto tenant's repo whose rules could not be read on that
  node in the last pass, with `why`. The node is neither eligible nor ruled
  out. Keep what was already granted there; do not read it as a revoke.

The backstop (hokon) is never a candidate. It is not lent to tenants, and it is
listed under `notLent`. hadoku_site grants it as the hub.

```jsonc
{
  "contract": 1, "generatedAt": "…", "ok": true, "at": "<converger pass>",
  "nodes": {
    "claw-4": { "placed": ["WolffM/ArchiveBot", "WolffM/hadoku-pygmalion"],
                "eligible": ["WolffM/ArchiveBot", "WolffM/hadoku-pygmalion", "WolffM/hadoku-watchparty"],
                "unknown": [] },
    "claw-1": { "placed": [], "eligible": [], "unknown": [] }
  },
  "notLent": [ { "node": "hokon", "role": "backstop", "why": "…" } ],
  "tenants": [ { "app": "watchparty", "repo": "WolffM/hadoku-watchparty", "kind": "service",
                 "auto": true, "singleton": true, "placed": [ { "node", "role", "mode", "until" } ],
                 "eligible": [ … ], "candidates": [ … ], "unknown": [ … ], "ruledOut": [ { "node", "reasons" } ] } ]
}
```

The repo is the one the tenant's hosting.json was registered from
(`fleet hosting-request <owner/name> --register`), never a table typed here.
Candidates come from the converger's last pass, which executes every tenant's
rules on every claw. The reader itself reaches no node.

**"I could not look" is `ok: false` with `error`, and `nodes: null`, never an
empty map.** That covers an unreadable registry, manifest, drain record,
hosting record or converger pass. It also covers no pass kept, a pass older
than 30 minutes, a pass from before eligibility existed, a tenant the pass
missed, a tenant registered from a local file (its repo is unknown), a slice
of a tenant that is not registered, and no tenant registered at all. Exit 0
when ok, 1 when not, 2 for a usage error. The document is on stdout in every
case.

No published file under `~/.hadoku-mgmt` goes with it. The reader is local
and cheap, and mgmt-api's `keys:machine-grants` runs on the same box, so it
can spawn the CLI like every other contracted reader. A file would need a
writer on a clock of its own and a staleness rule of its own.

## Status

`fleet node-status --json` reports, per node: `reachable` and `observedAt`
(live, one ssh per node during the call), `lastSeenAt`, the CI processes on the
box, the drain in force and `notices` of scheduled starts and ends, the earned
capabilities, the daily health record with its age, and for a hosting node its
mode, the declared resources next to the observed ones, and its scheduled end.
`tenants` lists every slice on the node, oldest first; `hosting` is the oldest
alone, so a tenant placed beside it later never hides it from a reader of
that field. A node that cannot be reached,
whose answer is cut off, or whose health record is more than 36 h old has a
blocking finding and `ok: false`. "Cannot be reached" means every attempt
missed: each node is asked twice, 20 s per attempt, and the `unreachable`
finding's `why` names each attempt's own failure (a timeout reads `no answer
within 20s`). A node that answered only on its second attempt is reachable,
with an advisory `answer-retried` finding saying why the first missed
(fleet-manager#112: a ~20 s pause on hokon's path to the wired claws once
marked five of them unreachable for a single read). The newest read that called
any node unreachable keeps those rows in `node-status-unreachable.json` beside
`node-status-last.json`, which the next read overwrites.
