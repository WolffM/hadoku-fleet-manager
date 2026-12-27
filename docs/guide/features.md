# Features

What Fleet Manager does, for the operator running it. How it works inside is
in [contributing.md](contributing.md).

There is no browser UI and no tier ladder. Every feature below is reached
through the `fleet` CLI, or through the platform's own management service.
That service runs this package in-process. "Node" is a machine the fleet
manages; a **claw** is a node whose only job is CI (a subset, not a
synonym); a **runner** is one registration of a node against one repo.

Two things it owns sit outside the six features below. It writes
machine-generated blocks into the platform's own docs — the CI alert watch
list (`fleet ci-watch`) and the workflow-to-runner blast-radius table
(`fleet inventory`) — each checked for staleness with `--check`. And it does
**not** own general cron dispatch, repo branch-protection policy, or anything
scoped to a single repo; those stay in the platform's management service.

## Runner-fleet health and dispatch

**What it does.** Watches every node's liveness and decides, job by job,
which node takes it. A node earns the label that lets GitHub schedule work
on it only while it is safe: not quarantined, not drained, not failed by
its last check-in. An unsafe node simply stops being offered work rather
than being specially excluded. Placement ranks candidates by how busy they
are and how long they have been idle, plus two safety rules. A node slow at
one kind of job loses that kind to faster nodes, once two of its runs
there agree; a job that runs long and fails on every node is slow on none
of them. Shards are compared only with shards of the same split, so a job
split six ways is never timed against the same job run whole, and a
bootcamp canary is never timed as the CI job it is named after (jdk21's runs
two forge specs as `forge-e2e (1)`). A slow node still takes the job
once it has waited as long as running there would cost. A node with too
little recent job history to rate gets its speed from its CPU benchmark, so a
node held off work does not lose its rating for running none. When the chosen
node is expected to run the job past its own `timeout-minutes`, read from the
workflow file, the decision is marked `timeLimit`. That mark is shadow for
now: it is logged and recorded, and changes no placement. A heavy job may double
up on a node already running one heavy job, but only after it has waited
long enough. No job, heavy or light, doubles past the node's CI memory line: on a
node that hosts a service, CI is throttled at a line below the node's RAM.

**How to use it.** `fleet queue-health --json` and `fleet decisions [--job
ID | --node X | --repo R]` read back what the dispatcher saw and why a job
went where it went. Every dispatch decision is written to a log with the
candidates it considered, in order, and why each skipped one was skipped.
`GET /fleet` (served by the platform's management service) is the same
report the command station renders.

**What it does not do.** It does not run the jobs themselves — GitHub's own
Actions runner does that, once this package has registered it and minted it
a credential. A job that waits past a long ceiling is reported as queued, not
silently retried. A job whose every possible node is under a drain that ends
by itself on a date is reported as held by that drain, with its reason and end
time. It is not treated as a sign the fleet stopped serving, and it counts
again once the drain ends. A job that every node refuses while the
dispatcher goes on placing other work is reported as unplaceable, with each
node's refusal, rather than as an outage: it is still a finding, and the fix
is a placement rule or a missing label. A job that waits because every node
that could take it is already running work is reported as saturated, not as
an outage, while the dispatcher keeps starting jobs elsewhere. If that wait
passes the long ceiling, it is a finding again. A matrix job held back by its
own run's `max-parallel` is the run waiting on itself, not the fleet: once
GitHub has left one of the fleet's runners idle beside such a job, the
dispatcher stops minting for the rest of that family until a slot frees, and
job history counts each one's wait from the moment a sibling finished. A
queue-health sweep that cannot finish its reads in time, as in a network
outage, stops reading and reports which repos it could not read, rather than
being killed with nothing to say.

**When most of the fleet goes dark at once.** If at least three claws, and
at least half of those in service, stop answering for two fast-loop passes in
a row, that is reported as one fleet outage rather than as one failure per
machine, since that many dropping together points at the network or the
power. The report names the dark claws, why the probe could not use each one,
and what the gateway's own status pages say (unreachable, the bridge's
network missing, a node at the wrong address). A second line says when the
claws came back and how long they were gone. Drained and excluded claws are
not counted, because they may be off on purpose. Both lines are posted, once
per outage, even across a restart of the controller. While the outage lasts,
and in the first minute after a boot before the fleet has been probed, the
alerts that say "could not look at this claw" go to the alert ledger instead
of the channel: disk unreadable, queued with no runner, offline for two
hours, and the hosting and provisioning convergers' pages. Anything still
wrong once the claws answer is posted then. The verdict is exported
(`getFleetOutage`, `fleetOutageHold`), so the site's alerters can hold their
own per-claw posts the same way.

**Whether a label can really be served.** The label floor counts a capability
as served when an online runner carries it. A second, stricter count runs
beside it in shadow. It asks what GitHub itself will ask: is the runner
registered to the repo whose jobs need the label, is its node in service, and
does it carry every label those jobs ask for, not just this one. Through the
2026-11-30 power cut the first count reported `jdk21` served by a runner that
could take none of the jobs waiting for it. The stricter count records each
disagreement, and the snapshot carries both counts. It pages nothing until a
week of disagreements has been read. When the runner listing cannot be read,
the log line and the snapshot give GitHub's actual reason (unreachable, rate
limited, a status code) instead of guessing at the token.

**Containment.** Every job runs in a memory-capped unit that may lower its
CPU priority but never raise it. A unit still running ten minutes after
GitHub closed its job is stopped: a starved runner can lose touch with
GitHub and run on for an hour holding the memory it was starving for. On the
shared workstation node, CI is the first thing the kernel reclaims and the
first thing oomd kills under memory pressure, before the production services
beside it.

A job that hit its memory cap leaves a floor: the next run of that job is
placed only on a node whose slice clears it. Hitting the cap means memory the
job could not give back came near it, or the job was killed there; a build
whose file cache filled its unit has not hit anything, because the kernel
drops cache to make room. The floor belongs to the job
that was capped, not to its repo's other jobs. A job the metrics have never
seen waits under its repo's floor for its first ten minutes, in case it is a
capped job under a new name. After that it places like any other job, so a
new job can never be stranded by its siblings' floors.

## Node onboarding

**What it does.** Carries a bare machine through six phases:

1. Image it.
2. Turn it into a server (no sleep, ssh, firewall, watchdog).
3. Enroll it as a declared node.
4. Provision it (install everything a runner needs).
5. Verify it against what was actually installed, not what the manifest
   claims.
6. Only then admit it to real scheduling.

A node **earns** a capability (a routing label) by having a probe actually
execute it, not by a manifest entry alone.

Every node also carries one **toolchain floor**: the packages both node
profiles declare, which imaging installs, plus the tools
`fleet converge-toolchain` checks and `--write` repairs, which the nightly
refresh also installs wherever one is missing. Browser fonts are part of it
(Playwright's Debian font set plus DejaVu), so a browser test renders a page
with the same fonts on every claw.

**How to use it.** `fleet enroll` writes a proposed manifest entry and exits
non-zero until an operator commits it — enrollment is the one place a node
describes itself; everywhere else the manifest declares and a probe observes.
`fleet provision`, then `fleet bootcamp` to prove the capabilities a node
should have. `fleet bootcamp --prove` also runs the workload proofs that are
due, the most urgent first. When its caller says when it will be killed
(`HADOKU_KILL_AT_MS`), it starts none it cannot finish before then and leaves
the rest for a later night. A bootcamp that is killed lifts its own drains and
records nothing. A workload proof runs the label's real job on the drained
node and times it against the same job on nodes already proven. jdk21 runs
cardtable's forge, avx2 a vibeCheck scan, and cargo-bevy a Bevy project's
workspace build. ml-cpu runs a fixed slice of dataplatform's training, on a
bundle it keeps for the purpose. nvenc-h264 and clamav each push one made-up
episode through watchparty's real ingest, and each label is judged on its own.
docker runs a server image's publish job, building the image's base stage
without pushing it. `hadoku-builder`, the label every ordinary job routes on,
has a canary too (`ci-canary.yml`): one test suite pinned to a commit and one
pinned browser, the same work on every claw. It judges the claw's pace and
never whether it takes general CI.
A proof whose job lives in a private repo names that repo in the operator's
manifest (`proofRepos`), not in this package.
service-host routes no CI job, so its proof is a rehearsal instead
(`fleet prove-service-host`): the hosting door's own scripts place a
throwaway pm2 tenant in a 256 MiB slice, the tenant serves on loopback, its
unit is restarted and the app comes back from its dump, a copy of the
running tunnel's config is asked to route a name to it, and the door's
teardown removes all of it. A teardown that leaves anything behind fails
the proof. It runs beside CI with no drain, in under a minute, and only on
a node hosting nothing: a node with a slice is proven by that slice, hourly.
Nothing reaches DNS or the edge. A new proof ships in **shadow**: its canary runs and its verdict is
recorded and reported (`shadow-fail`, `shadow, would withhold: …`), but no
node loses the label over it and nothing pages, until the operator takes
`shadow` off its budget. cargo-bevy, ml-cpu, nvenc-h264, clamav, docker, service-host and hadoku-builder
are shadow. A canary is timed the moment it ends, against whoever ran before
it, so the first claw of a round has nobody to compare with. After each prove
run every time is judged again with all the claws in, and a verdict that would
change is reported, in shadow too.

**One catalogue holds every test the fleet runs on a claw**, in five groups:
`labels` (each label and tool, executed), `speed` (the hardware benchmark),
`canary` (one real job per label), `stress` (network, memory, disk,
concurrency, reboot) and `disk` (the read-only storage checks).
`fleet qualify --list` prints it. `fleet qualify --machine <node> --full` is
the batch a new machine gets when `fleet provision` first benchmarks it.
`--only canary,benchmark` runs any tests or groups again later. The nightly
jobs are fixed selections: `ci:qualify` runs `stress`, and `fleet bootcamp
--prove` the canaries that are due. Each test says what it needs of the node:
nothing, CI drained, or the whole machine. A qualification
judges each node against its own learned range, not one bar for every box.
A bar the hardware cannot meet is recorded as that node's weak point. A
reading outside the node's usual range is a drift finding, and the range
re-learns at the new reading. A node that carries prod work never runs a test
that needs the whole machine; the rest of a selection still runs. That is a node with a tenant declared on it, a drain planned inside the
window, or a live process under its `hosting.slice`. The nightly
`qualify --next` skips it, so a qualification never loads or reboots a hosting node.
Onboarding a storage disk is the one exception: the burn-in, the disk
bench and the node-impact soak take CI off the node and load one disk,
and never touch the apps or reboot. They may run on a node whose apps
each have another host still serving them through the window, as long as
nothing else is running in the node's hosting slice. A node that is
itself the app's whole box, or has a drain planned in the window, is
still refused. A burn-in's plan, before `--confirm`, says whether the
real run would be allowed. The node-impact soak also records how long the storage
pool and each app spent stalled while its load ran, and names any that
stalled a tenth of the time or more. For now that is a note on the
result, not a reason to fail it.
Bootcamp's nightly idle re-measure asks the same question, and also skips
a leased node. The previous record stands, and the skip is reported as a
warning, never a finding. The nightly health check judges each node's
CPU temperature and clock under load the same way.

`fleet qualify --only disk` checks every disk other than the root disk for the
storage pool. It refuses shingled (SMR) disks: a rotational model nobody has
identified stays blocked and is never assumed safe. It also checks each
drive's own SMART health record. Both checks only read. `fleet qualify
--burn-in <serial> --confirm` then reads every sector of one disk while the
node is drained, and writes and verifies every sector too if the disk is
blank. It runs in parts and picks up where it stopped. A disk that fails is
a fact about that node's hardware. It never becomes a task for the operator.

`fleet garage-layout` manages the storage pool itself: which nodes are Garage
zones, how much of which disk each one gives, and one bucket per tenant
namespace (`dp-<ns>`, a global alias, the tenant's key granted read and
write). `--declare`, `--drain` and `--bucket` only record what should be;
with no flag it prints the plan against what the cluster and the nodes
report, and touches nothing. `--apply` carries it out: it installs Garage
and its secrets on a new zone, connects it, applies the layout, creates the
buckets. It refuses a change that breaks a capacity rule. Each disk stays
under 80% full. The pool never drops below 3 healthy zones. The space
outside the biggest zone must hold everything in it. A zone leaves by
draining, never by removal. An operator can override a refused rule with
`--override "<reason>"`, and the reason is kept. Nothing overrides a reading
that could not be taken. With exactly 3 zones the last rule cannot hold, and
the plan reports that instead of refusing.

A node with no spare disk can still be a zone: `--declare <node> --root 200G`
gives the pool a fixed quota of the root filesystem, in its own directory.
The quota plus what the rest of the node already holds on `/` must stay
under 80% of it. The root disk must have passed the SMR and SMART checks;
it is never burned in. CI counts the quota as taken, so builds never grow
into it, and no cleanup ever deletes pool data. The nightly health check
judges such a zone against its quota and against the 80% line of `/`.

`fleet storage-pool` is the pool's hourly check. It reads the cluster live
and fails when any block has sat on fewer than 3 copies for more than a
day, or a disk is over 85% full. A disk over 75%, a member down, or a pool
that could not survive losing one member is a warning and does not fail it.
With exactly 3 zones that last one is reported as the pool's known state.
It also asks every member what it sees, because one member can see all
three up while the other two cannot see it. A member that sees another
one as failed or never seen is a warning for a day and fails it after
that. The report lists each member's view, so a split names who cannot
see whom. A cluster it could not read fails it, and so does a member
whose own view it could not read, unless the other members see that
member down. With no storage node at all it says
"no pool" and passes.

**What it does not do.** It will not admit a node to scheduling on the
manifest's say alone — a capability a probe cannot confirm is not offered,
even if the operator believes it should be there.

### Keeping a LAN address through a power cut

**What it does.** `fleet lan-pin` makes each node's DHCP client refuse the
servers listed in the manifest's `lan.denyDhcpServers` (a bridge that falls
back to its factory router mode, say), and ask for the address in its
`machines[].lan` record. A node then holds its address through a gateway
that comes back with its reservations wiped. It also reports two things it
observes rather than reads from config: whether a DHCP client is actually
running on the node's LAN interface, and whether the current lease came from
a denied server.

It also gets each node back onto the tailnet after a reset. The dhcpcd block
turns off the 169.254 link-local fallback, because with no DHCP answer that
address made a tailscale login hang instead of fail and retry; one claw stayed
off the tailnet after the 2026-12-21 storm until tailscaled was restarted by
hand. And every node it writes gets a small watchdog timer: once a minute it
checks tailscale, and if the login has been stuck for three minutes while the
node's gateway answers, it restarts tailscaled and logs why. A node that was
taken down on purpose, or whose key has expired, is left alone.

**How to use it.** Run it bare (or `--machine <node>`) to see each node's
client, address and what would change; `--confirm` writes the change. For
dhcpcd that is one managed block at the end of `dhcpcd.conf` (the original
is kept beside it), followed by a reload of the running client. For
NetworkManager it is the connection's reject list, which applies at its next
activation. The watchdog is a script and a systemd timer, rewritten whenever
they differ from the release's; a node missing only the watchdog does not have
its DHCP client touched.

**What it does not do.** It never starts a DHCP client and never re-applies
a NetworkManager connection: either could drop the one link a Wi-Fi-only node
has. A node with no running client is reported with the command to start one.
It does not touch the gateway's reservation table, and the fleet does not
need one: the gateway wipes it on every reset, and after the 2026-12-21 storm
every node came back at its recorded address on lan-pin's request alone.
Nightly `fleet preflight` reports a node whose address moved.

**Who runs it.** You, for an existing node. A new node gets it from
`fleet provision`, as the step right after its LAN address is recorded. Every
night `fleet preflight` runs the same check without writing anything, and
reports a node that has drifted, has no client running, or leased from a
denied server. It also reads the gateway's own status pages, which need no
login, and reports when no radio broadcasts the bridge's network name on the
bridge's band, if the manifest names one (a reset can merge both bands under
one name, and a name left only on 2.4 GHz does not help a 5 GHz bridge), or when the gateway does
not see the bridge as active at all. (The manifest may pin the bridge's
address too; the live one leaves it out, because nothing reaches the bridge by
address and a reset moves it.) From the same device list it reports any node the gateway
sees at an address other than its recorded one, naming where it went, and any
other device sitting on a node's address. That read works when ssh by name
does not, which is exactly when a node's address has moved. The gateway's
address, the bridge's network name and MAC live in the manifest's `lan`
block, and each node's MAC and address in its own `machines[].lan`.

### A disk for the storage pool

**What it does.** `fleet storage-format` turns one qualified spare disk into
storage-pool space: one GPT partition, ext4 (or xfs), an fstab line by UUID
with `nofail`, and a mount at `/srv/storage/<serial>` with a `garage/` data
directory. It destroys whatever is on the disk, so its refusals are the
feature.

**How to use it.** Run it bare, or with `--machine <node>`, to see each spare
disk's verdict and the exact script it would run. Nothing but a read-only
probe touches the node. `--machine <node> --disk <serial> --confirm` formats
that one disk, and it runs under the same drain-and-wait-for-idle hold
qualification uses.

**What it does not do.** It never formats a disk named by device (`sdb`
moves between boots), the root disk, a mounted disk, a disk shared by two
serials, or one that has not passed every disk qualification test. A disk
with an existing partition table or filesystem also needs
`--wipe-signature`. The script on the node reads the serial and every
refusal again just before its first write, and stops having written nothing.

**A disk for CI instead.** `--purpose ci-home` formats the disk the same way
and moves the CI user's whole home onto it, so CI's builds, caches and runner
trees stop writing to the disk a storage zone shares with them. It is the
whole home and not only the runner tree, because the standing runner is a
hardlink of the runner payload, and a hardlink cannot cross from one disk to
another. The CI user is locked out for the copy: its account is expired and
given back exactly the expiry it had on every path. The fleet's probes log in
as that user every few seconds, and each login starts its session again,
along with a memory watcher that writes into the home. With the lockout in
place, CI's session is stopped (a node's CI user runs container and
memory-watching services even with no job). The copy is compared by checksum
before anything moves. The original stays on its old
disk until the new one is mounted in its place and CI's session is running
again. A failure after the swap puts everything back. It refuses a home that
is not on the root disk, one fstab already names, a node with a CI job
running, or a home that would not fit the disk with a quarter to spare. If
the disk is missing at a later boot, the node reads its CI space as
unreadable and takes no CI work, instead of filling the root disk under an
empty mount point. A run that formatted the disk but did not finish the
move is planned as `would-move` the next time: the format is not done
again, only the move, and only onto a disk whose fstab line this tool wrote.

### Agent sessions on a node

**What it does.** Lets a node host the operator's interactive agent sessions
(a Claude session under herdr), so the builds and browsers a session starts
use that node's cores instead of the controller's. Each hosting node gets a
third user for it, the **dev** user, beside the one that manages the node and
the one that runs CI. It has no sudo and belongs to no shared group, and its
whole slice of the machine is weighted below CI's: a session gets an idle
machine to itself, and CI wins when both want it.

**How to use it.** `fleet node-users --dev <node>` is a dry run that lists
what would change; `--confirm` creates the user, copies the controller's own
`claude` binary to it, logs in as it to prove the path, and records the user
in the manifest. `fleet node-users --machine <node>` reads everything back
from the node and reports `sessions: ok` or what drifted. `--dev <node> --back
--confirm` undoes it, and deletes the user's keys from the home it keeps.

A session leases its Claude token from crossposter's account pool as the
node's own identity, `<node>-sessions`, through crossposter's `claude-lease`,
which the setup copies beside `claude`. So one node's sessions can be granted
or revoked on their own, and a rate limit a session hits benches the account
for everyone. The operator mints that identity once per node; the setup then
delivers its key and proves it by asking the edge who it is. A session pushes and
calls GitHub on a token of the node's own too, which the same setup logs the
user's `gh` in with and proves by asking GitHub who it is.

A live session counts as work in progress. The nightly refresh and the
reboot cycle skip a node while a session runs there, and come back to it once
it ends; a session more than a day old no longer counts, and the cycle says
so when it goes ahead.

Work that skipped the dev role is visible too, though nothing acts on it
yet. A build run in a plain ssh session as the admin user is not a job and
not a session, so the refresh, the reboot cycle and dispatch all see an idle
node. The five-minute performance sample therefore also reads what the admin
user's ssh sessions used, from the kernel's own per-group counters. When
that work runs for 15 minutes or more, using at least half a core or
stalling on the disk a quarter of the time, `fleet doctor` names the node,
the hours and the process behind it as a warning (`offbooks-work`). It holds
no job back and defers no reboot while its false alarms are counted.

**What it does not do.** It stores no credential on the node. It never
removes the home directory on undo (only the account), and it refuses to undo while anything
still runs as that user.

## Drains, leases and the backstop

**What it does.** Takes a node out of CI for maintenance (a **drain**) or for
a fixed window (a **lease** — "lend this node to something else until this
time"), and can schedule either ahead of when it starts. One particular
node, the fleet's **backstop**, is held in reserve: it is minted for on
demand rather than kept standing with idle listeners, and is only brought in
when every other node is busy or down, never for an ordinary backlog.

**How to use it.** `fleet drain <node> --kind lease --for 48h --reason
"..."`, or `--in 30m` / `--at <iso>` to schedule one ahead of time; `--undo`
ends it early. `fleet drain --status` says who is out of service right now.
Naming several nodes rolls them: one is drained, and the next waits until it
is back serving its tenants. A drain that would take a second of one hosted
app's nodes out at once is refused unless `--force`.
`fleet backstop --status` prints the backstop switch, the box's own load and
memory against the thresholds that would bring it in, and the last verdict;
`fleet backstop --force <node> [--for 60m]` overrides it by hand.

**What it does not do.** A drain never kills a job already running — it
waits for `fleet drain --status` to say the node is actually drained before
the operator starts anything that assumes it is empty. The backstop is never
a candidate for hosting another app's service.

## The scheduled jobs' clock, in shadow

**What it does.** The estate's scheduled jobs (33 profiles, 96 jobs) are
fired today by the site's cron-worker and run through mgmt-api. That clock is moving
into fleet-manager, so that a job is placed by the same rail as CI, on a node that has
earned the label its resources need. The first slice only watches. Every
minute it works out which profiles should have fired, in each profile's own
time zone, and checks each fire against the dispatches mgmt-api really
started. A fire is `dispatched` (with how late its first job started),
`overlap` (the previous run was still going, which cron-worker skips on
purpose) or `missed`. A first job that started with no fire near it is
`unpredicted`, usually a run started by hand.

**Where to look.** One JSON line per verdict in
`<state dir>/schedule-shadow/shadow-<day>.jsonl`, and the `fleet:schedule-shadow`
row in the job registry. Missed and unpredicted fires are logged at info
level. Nothing alerts yet: the clock has to agree with cron-worker for a
while before it is trusted to fire anything.

**What it does not do.** It fires nothing and changes nothing; cron-worker
is still the clock. A profile run on a trigger rather than a schedule
(`memtriage`, on memory pressure) has no fires to predict and is listed as
unclocked. A restart forgets what it had seen, so it judges only fires after
it started.

## Hosting a tenant service

**What it does.** Lends a node's spare memory and CPU to another repo's own
long-running service (a **tenant**), beside CI or, on a smaller node,
instead of it. The fleet gets the node online and reports its status; the
tenant decides what runs inside the resources it was given and owns its own
failover. A tenant can ask for a **count** of capacity units instead of a
specific node, and the fleet's converger meets that count on enough separate
nodes to survive one of them going down.

**How to use it.** `fleet hosting <node> --tenant <name> --memory 4G --cores
4 --shared` declares a shared slice (CI keeps the node, ranked below the
slice); drop `--shared` to hand the tenant the whole node. `fleet
hosting-demand <tenant> --slices N` asks for a count; `fleet
hosting-converge --dry-run` shows what the converger would do about it.
`fleet hosting --check` verifies a declaration against what the kernel
actually enforces, not against the record that declared it.

Tenants share a node with the storage pool, and both come before CI. Garage
runs in a protected slice of its own on every storage node, with memory held
for it and CPU weighed level with the tenants. CI's memory line leaves room
for both. When a protected share changes, the hourly hosting check moves
CI's line to match, and no tenant restarts. Both also carry a disk priority
above CI's, which takes effect once the disks are set to honour one. The five-minute performance
sample also reads each of them separately: how often Garage, each tenant and
CI were stalled waiting for CPU, memory or disk. That is the evidence for
deciding disk priorities on the claws. Nothing warns on it yet.

The nightly health check (`fleet doctor`) also reads every PM2 daemon on
every node, tenant or not, and checks that each running app's log files are
still open in that daemon. PM2 never reopens a log after a write fails (a
full disk, for instance), so the app keeps running and its output goes
nowhere. That shows up as a warning. `fleet doctor --machine <node>
--reload-logs` reopens the logs as that daemon's own user and restarts
nothing.

It also checks that disk priorities are real. A service can ask for a
bigger share of the disk than the work beside it (`IOWeight`), but the
kernel only honours that on a disk that runs io.cost or the BFQ scheduler.
On a fast SSD it usually runs neither, so the request does nothing. Doctor
warns when the root disk ignores the weights a node declares. It also warns
when a heavy weight is capped by its parent slice: weights are shared down
the tree, so production at 1000 against builds at 20 still splits 50:50 if
both parent slices weigh 100. `scripts/io-cost.sh` shows what it would
change, can turn io.cost on, can weigh system.slice above user.slice so
that cap lifts, and can keep both across reboots.
`scripts/io-cost-ab.mjs` measures the change before it is kept, under
whatever load the box has, with both off and then both on. What it is for
is the person at the desktop: a small disk probe runs where the desktop
runs, and the change ships only if that probe's slowest responses get
faster, production's IO pressure and readiness latency do not get worse,
and the lower-priority jobs keep at least a quarter of their pace.
`scripts/io-cost-ab-tier1.mjs <node>` asks the same question of a claw,
where the party to protect is the storage pool and the hosted apps rather
than a desktop. In every window it starts the same write burst exactly as a
CI job is started. It times a small read and a write with fsync on the disk
that holds the storage pool's metadata, charged to the pool's own slice.
The change ships only if those writes get faster, the pool's and the
tenants' IO pressure does not rise, and CI keeps a quarter of its pace. It
turns the change on and off over ssh for the windows, puts back what it
found, and keeps nothing. It tries three ways of making the disk honour the
weights: io.cost with the kernel's own settings (`--mode iocost`), io.cost
told how slow a read or write may get (`--mode qos`), and the BFQ scheduler
(`--mode bfq`). The first, on claw-10 on 2026-12-03, made Garage's typical
write faster and its slowest ones slower, so it was not kept.

Weights cannot see everything, though. On a btrfs-over-dm-crypt root, much
of the writing is filesystem bookkeeping that no cgroup is charged for, so
the agent sessions and the production host's own CI also get a hard disk
cap sized to what the device can really take, and the agent sessions a
memory ceiling, so a runaway test dies in its own slice instead of pushing
production out of memory. Every 2 seconds the controller reads the
production host's pressure and its own, and warns (one post, no page) when
the host looks about to stall, before the claws lose their coordinator.
Production itself carries no soft memory cap. One once put every production
app to sleep at once for almost six hours. Its limit is now a hard one that
kills a single runaway app instead, and the same 2-second read warns the
moment any cap above production starts to bite.

When that warning starts because memory is short, it also records which
programs are making the kernel compact memory. Production on this host
stalls while gigabytes are free, because nearly every attempt to assemble
large blocks of memory fails, and the fix depends on whose requests start
those attempts. The warning runs `scripts/compaction-trace.sh capture` as
root, through a sudo grant for that one command and nothing else. It is a
90-second, read-only trace of two kernel events. It runs one at a time and
at most once an hour, and puts tracing back the way it found it however it
exits. Each capture leaves a table in `/var/log/compaction-trace/` (per
program: how many compactions it started, of what size, and its cgroup)
and a quiet ledger row (`host-pressure-trace`) that names the file. The
operator installs it once with `sudo bash scripts/compaction-trace.sh
install`. Until then the warning says once that it is missing and does
nothing more. It never changes a memory setting.

**What it does not do.** It never guesses which node is best for a tenant
that has not opted into automatic placement (`placement.auto: true`) — for
everyone else it only reports what it would do. A singleton service never
gets a second primary copy by accident; moving one is a deliberate,
recorded move.

## Repo-fleet audits

**What it does.** Walks every repo this fleet covers for the same handful of
CI contracts, and reports every repo that drifted, by name:

- whether its workflow reads the fleet's own runner label instead of a
  hard-coded one;
- whether its tier vocabulary matches the shared rules;
- whether a micro-frontend's externals are declared correctly;
- whether its CI header follows the shared contract;
- whether a Rust cache step in its workflows, or in an action they call,
  would delete the cargo tools installed on the node that runs it.

**How to use it.** `fleet header-audit --json`, `fleet identity-model --fleet
--json`, `fleet tier-fleet --json` and `fleet mf-externals --json` each run
one auditor; `fleet reconcile --json` reports (and `--confirm` fixes) a
repo's runner coverage against the manifest, and carries the Rust cache
finding as `cargoBin`. That finding is advisory: it is reported and never
fails the run.

**What it does not do.** These auditors read each repo's current default
branch; they do not open a PR to fix what they find. The Rust cache check
follows actions this fleet's owner publishes, at the ref each workflow pins,
and the two third-party actions known to clean that directory; any other
third-party action is counted, not read. A repo with no
`@wolffm/*` dependency and no micro-frontend genuinely has nothing for the
header or externals auditors to say, which is a fact about that repo, not a
gap in the auditor.

**The runner labels a workflow may ask for** are published as
`manifests/runner-labels.json`: every capability label, the three labels
GitHub puts on every self-hosted runner, and the `lane-*` pattern. It is
generated from the capability registry (`node scripts/runner-labels.mjs
--write`) and a test fails when it is stale, so a linter in another repo can
read it from this public repo and tell a real fleet label from a typo.

## The operator CLI

**What it does.** One `fleet <subcommand>` command is the whole operator
surface — about twenty scripts behind one door, so there is one place to
discover what exists and one thing for the tests to reason about. Every
subcommand prints, to stderr, which checkout and which installed version
answered — the same code can live in several trees that update on different
schedules, and this line is what tells them apart.

**How to use it.** `fleet --help` prints the live list, generated from the
command table rather than hand-copied. Every machine-scoped subcommand takes
`--machine <name>`; a bare positional machine name is refused rather than
silently guessed. `FLEET_NO_BANNER=1` silences the provenance line for a
caller that compares stderr byte for byte. A signal sent to `fleet` (a
caller's timeout, Ctrl-C) is passed to the subcommand it is running, so a
killed command stops rather than running on unseen.

**What it does not do.** A subcommand under the `--json` contract always
answers on stdout as JSON, even on a finding that also sets a non-zero exit
code. A caller that checks the exit code before reading stdout would
mistake a real finding for a crash.

## The GitHub API budget

**What it does.** Reads GitHub's own rate-limit headers after every call and
tracks what each caller inside the package spends. A cadence that is cheap
for one kind of read (a conditional request GitHub answers "nothing
changed" to, for free) is not assumed cheap for a kind that is not
conditional. Pages before the budget is close to spent, rather than after a
call starts failing.

**How to use it.** `GET /fleet` carries a `githubBudget` array: the token's
remaining budget from GitHub, next to this process's own calls by caller.
One log line per hour names every spender.

**What it does not do.** It does not slow a cadence down automatically when
the budget tightens — budget spent means further calls are suppressed until
the next reset, read back as "could not look," never silently treated as
"nothing changed."

## herdr and the simulator

**What it does.** Two small tools for the operator, not for the fleet
itself. A pair of [herdr](https://herdr.dev) plugins show the fleet, and a
search over past Claude sessions, inside a terminal multiplexer, read-only.
`fleet simulate` replays a whole day of real job history through the actual
dispatcher logic in virtual time, with no real node touched, and scores a
candidate placement policy against what really happened. A placement
change can be judged this way before it reaches a real queue. A job the
replay moves to another node takes as long as that kind of job ran there,
unless the two nodes' runs of it are too far apart to be the same work (a
build that skips when nothing changed, say), when it moves by the nodes'
overall speed instead.

**How to use it.** `herdr plugin link herdr/hadoku-fleet` then `herdr plugin
action invoke hadoku.fleet.open` opens a workspace of panes, one per node
plus the fleet-wide gates. `fleet simulate --tune` sweeps a policy's knobs
over the same replayed history.

**What it does not do.** Neither tool writes anything to a real node. The
simulator scores a policy against history that already happened; it does not
predict load the fleet has not yet seen.

## Trivia

The bulk repo-fleet auditors spend a dedicated GitHub App's own rate-limit
pool rather than the operator's personal one, so a big audit run never
competes with the operator's own GitHub use for budget (`e0feb22`).
