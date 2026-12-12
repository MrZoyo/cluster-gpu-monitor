# Architecture and Trade-offs

[简体中文](ARCHITECTURE.md) | English | [Documentation](README.en.md) | [Project home](../README.en.md)

This document describes current behavior, metric semantics, and trust boundaries. See the
[configuration reference](CONFIGURATION.en.md) for fields and the
[deployment guide](DEPLOYMENT.en.md) for installation commands.

## Goals and non-goals

Cluster GPU Monitor targets a handful to a few dozen self-managed GPU servers without a shared
scheduler. It prioritizes:

- Collecting through the central host's existing SSH configuration without installing agents.
- Retaining long-term utilization and attributing VRAM occupancy to operating-system usernames.
- Supporting capacity planning with a small self-hosted service rather than a full telemetry stack.

It does not provide second-level alerts, scheduling, quota enforcement, audit-grade identity mapping, or
billing. A single SQLite service is also not intended for thousand-node high-frequency telemetry.

## Data flow

```text
inventory.yaml + ~/.ssh/config
              │
              ▼
Central collector ── ssh <alias> bash -s ──► GPU nodes
              │                              nvidia-smi / amd-smi / rocm-smi
              │                              ps + /proc (no remote files)
              ▼
SQLite: dimensions + raw samples + 5-minute / 1-hour rollups
              │
              ▼
Read-only FastAPI ──► vanilla HTML / JavaScript / bundled ECharts
```

`inventory.yaml` defines logical topology and stable identifiers. Addresses, ports, accounts,
keys, and `ProxyJump` stay in the collector account's `~/.ssh/config`. Changing a network path
does not change database identity.

## Optional PAI data flow

A separate PAI collector uses a compatible CLI to call read-only cloud APIs and stores quotas, nodes,
pod mappings, workloads and metrics in `pai.db`. Web reads the database without cloud credentials;
page requests never initiate cloud collection. Disabled PAI has no registered routes.

Bare-metal usage is attributed to operating-system usernames; PAI uses RAM owners/submitters.
The two forms of accounting stay separate. PAI retains raw metrics for 24 hours by default;
workload/UTC-hour usage estimates and per-quota hourly usage history are kept for 32 days. Physical counts, requests, quota allocation and
idle-time capacity are distinct; see the [PAI guide](PAI.en.md) for semantics and service isolation.
The weekly API reads hourly history using the configured IANA timezone, first weekday and rollover time.
The page, CSV and synthetic demo share that calendar rule; fractional boundary hours are apportioned by overlap.

## Optional Slurm data flow

Slurm snapshots arrive by one of two routes into one separate `slurm.db`. When pulling, a read-only
source service on the cluster side reads the Slurm CLI and per-card metrics, and the Monitor-side
collector fetches its snapshot on a timer. When pushing, a standard-library script on a cluster
host signs trimmed raw output and POSTs it to the Monitor, where the Monitor-side collector checks
the signature on a loopback port and builds the snapshot with the same parsing functions. Web only
reads the database: it holds no token or secret, receives no pushes, and page requests never query
Slurm. Disabled Slurm has no registered routes.

Jobs are attributed to Slurm usernames and are not merged with bare-metal or PAI usage. Snapshots
are kept for 24 hours by default; finished allocations feed the finished-job list and the
card-hour ranking. Endpoints, limits and idle tracking are described in the [Slurm guide](SLURM.en.md).

## Modules

Bare-metal monitoring is the base. A platform such as PAI or Slurm is an optional module next to it, with
its own configuration, collector process and database. Modules never read each other's data, and
a failing module does not affect the rest.

| Part | Location | Contents |
| --- | --- | --- |
| Backend | `src/gpumon/<module>/` | Configuration, collector, store and API; `api.py` exposes `router` and `enabled()` |
| Backend list | `src/gpumon/modules.py` | Lists every module; a module that is not enabled registers no routes |
| Pages | `web/js/<module>.js` | Calls `Modules.register` with its addresses, pages, home card, health light and ranking entry |
| Page list | `web/index.html` | Shared scripts, module views and registration entry points in dependency order |

The shell `web/js/app.js` and the home page `web/js/home.js` build the module switch, routes, home
cards and health light from that registry and contain no platform code. The fields are described at
the top of `web/js/modules.js`. With bare metal alone there is no home page or module switch, and
the interface is the same as without modules.

To add a platform, create a package under `src/gpumon/`, add it to `modules.py`, write the page
script and include it in `index.html`. API calls used by the page go in `web/js/api.js`. To show
it in the static demo, add its sample data and address mapping to `scripts/export_static_demo.py`.
A module that registers without a required field is not shown, and the others carry on.

Each platform uses `<module>-*.js` files for the model, shared components and individual views.
The entry point registers the module last. A failed home card keeps its previous data with a warning
while other cards and source states update. Tests read script order from `web/index.html`.
Run `bash scripts/test-browser.sh` with the test dependencies pinned in [CI](../.github/workflows/test.yml).

## Collection model

Each round processes only `active` hosts:

Each active host has its own schedule within the global `max_concurrency` limit. A single SSH
connection returns a completed host heartbeat first and queries GPUs only when that host's cooldown
expires. Completed hosts are persisted immediately, using separate host/GPU receive timestamps.
Slow GPU queries reduce only that host's GPU polling rate; CPU, memory and load remain independent.

When vendor is unspecified, the first successful detection is cached persistently. Known vendors
can be set explicitly; update inventory when replacing hardware with a different vendor. Normal
NVIDIA collection makes two SMI calls, reusing process-query PIDs. Initial detection may make one
additional call. AMD parsing has synthetic tests but still lacks real-hardware validation.

Remote output remains untrusted and bounded by connection/phase timeouts, combined output bytes,
and per-host/global object budgets. Missing process detail remains unknown rather than implying idle.

## Topology and lifecycle

The logical hierarchy is capacity domain → cluster → host → discovered GPUs. Identifiers serve
different purposes:

| Identifier | Purpose | Change policy |
| --- | --- | --- |
| Cluster/host `key` | Historical database identity | Do not change after deployment |
| `ssh_alias` | Lookup key in `~/.ssh/config` | Change when addresses or bastions change |
| `display_name` | UI label | Change freely |
| GPU UUID | Associates card and process samples | Discovered from vendor tools |

Status semantics:

- `active`: collected and included in current statistics and liveness.
- `planned`: capacity placeholder only; shown as planned capacity, but not collected or included in
  utilization-coverage denominators.
- `retired`: no longer collected and hidden from the UI; database rows and samples remain, while
  current statistics and user rankings exclude the host.

Removing inventory entries cannot express these states and makes historical ownership harder to
interpret. Retire resources by status instead.

## Storage and rollups

SQLite runs in WAL mode. The collector is the only writer and keeps a long-lived connection. Each
Web query opens a read-only connection protected by both `mode=ro` and
`PRAGMA query_only=ON`.

| Data | Table | Primary use |
| --- | --- | --- |
| Raw GPU samples | `sample_gpu` | Current values, recent utilization, and rollup source |
| Raw process samples | `sample_proc` | Current users and user GPU hours |
| Raw host samples | `sample_host` | CPU, memory, and load |
| 5-minute GPU rollups | `rollup_gpu_5m` | 12-hour and 24-hour windows |
| 1-hour GPU rollups | `rollup_gpu_1h` | 48-hour through 1-month windows |
| 1-hour host rollups | `rollup_host_1h` | Historical host metrics |

Rollups process only closed time buckets and advance incrementally with watermarks. The persistent
collector advances 5-minute rollups every minute, 1-hour rollups every five minutes, and retention
cleanup every hour. `gpumon rollup-once` runs the same rollup and cleanup logic manually.

### Query windows

The UI supports `12h`, `24h`, `48h`, `72h`, `1w`, `2w`, and `1m`:

| Window | Query source | Bucket width |
| --- | --- | --- |
| `12h`, `24h` | `rollup_gpu_5m` | 5 minutes |
| `48h`, `72h`, `1w`, `2w`, `1m` | `rollup_gpu_1h` | 1 hour |
| Every user-ranking window | `sample_proc` | Raw poll interval |

`raw_days` must therefore cover the longest 30-day ranking. Validation currently requires at
least 31 days and defaults to 35. See the
[configuration reference](CONFIGURATION.en.md#how-to-set-retention-days-theres-a-gotcha) for the
complete retention rules.

The bare-metal store in `db/store.py` delegates live reads to `db/snapshot.py` in one WAL read
transaction. Attribution in `db/usage.py` excludes a missing card from current users even when its old
sample is recent. `db/metrics.py` filters history and series by active inventory. A batch groups each
rollup table into disjoint time ranges in one query and combines their sums for the requested windows.
The overview uses the same weighted global mean for `summary.util_avg`. Its `summary.util_coverage`
is the fraction of expected active GPU seconds with valid samples, between 0 and 1.

## Metric semantics

“Current,” “recent,” and “selected-window average” are intentionally different values:

| UI value | Source and rule | Purpose |
| --- | --- | --- |
| Instantaneous | Latest raw sample for each GPU | Tooltip and single-GPU details |
| Recent utilization | Sampling-duration-weighted mean of the last 10 minutes; forced to zero when the latest three samples are all `≤5%` | GPU card value, color, and busy state |
| Window average | Rollup mean weighted by valid sample duration for each metric | Capacity planning and historical comparison |

Training loads often oscillate between 0 and 100 between steps. The recent value avoids treating a
short gap as idle, while the three-sample rule lets a stopped job fall to zero quickly. The current
busy threshold is recent utilization `≥10%`.

An idle-but-occupied card must have a user process holding more than zero VRAM and recent
utilization below `5%`. A process with no VRAM does not count as a user, and a missing recent value
is never guessed to be idle-but-occupied.

`coverage` divides valid observation weights by expected inventory GPUs multiplied by the full
window duration. Raw sample counts remain available; each metric excludes its own N/A observations.
Low coverage must not be presented as a complete-window conclusion.

### Online state and freshness

Host heartbeat, collector attempts, and GPU samples are checked independently. The freshness window
is `max(120,4*poll_interval_s)` seconds. Slow/failed GPU queries do not alone make a host offline.
An expired collector produces `unknown`, while a reachable host with slow GPU queries is `overloaded`.
Unknown current values are not idle; previous observations remain explicitly historical.
For reachable hosts, the latest complete sample can support a card display fallback for 180 seconds.
Yellow borders and stripes indicate its status, tooltips retain the time, and the average stays visible.
This does not change unknown values in current statistics, users or anonymous summaries.
See [adaptive probing](ADAPTIVE_PROBING.en.md) for protocol, timing and migration details.

### GPU hours

Attribution uses the operating-system username reported by `ps`. At each poll, multiple PIDs for
the same username on the same GPU are deduplicated, then add that observation's sampling weight divided by 3600 (legacy samples retain the configured interval). If several
users share one GPU, each receives the full interval; time is not divided among them.

This is useful for usage trends, not billing. SSH failures undercount, actual round timing can
differ slightly from the configured interval, and usernames do not model projects, jobs, or real
identities.

## Security and privacy boundaries

A production deployment should separate three trust domains:

| Component | Required access | Access it should not have |
| --- | --- | --- |
| Collector / backup | SSH configuration and keys, SQLite write access | Public ingress |
| Web | Read-only configuration and SQLite | SSH home, keys, database writes |
| Caddy / network layer | TLS, authentication, source restrictions | Collection credentials |

The Web application has **no built-in login or authorization system**. It binds to `127.0.0.1` by
default. Team access should use an authenticating HTTPS reverse proxy; personal access can use an
SSH tunnel. Interactive FastAPI documentation is disabled by default in production. Expensive
queries also have concurrency, queue, execution-time, and result-count limits.

The public API removes SSH aliases and GPU UUIDs, but may still return display names, host metadata,
usernames, and process names. `mask_users=true` is readable masking, not irreversible anonymization
and not access control. Never commit real inventory, settings, SSH configuration, keys, or a
production database to the public repository.


PAI audit adds `cluster_hour` / `cluster_cursor` observations and `usage_paused` pause boundaries.
Borrowing adds no pool capacity; unmapped cards stay unknown. GPU-minute samples cover measured time only;
efficiency divides effective by measured occupied time. Tables are additive and can be ignored on rollback.
