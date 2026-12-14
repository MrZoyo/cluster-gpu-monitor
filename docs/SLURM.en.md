# Slurm Monitoring

[简体中文](SLURM.md) | English | [Documentation](README.en.md) | [Project home](../README.en.md)

The optional Slurm module is disabled by default. Each page reads one cluster snapshot. To switch
clusters, use the selector at the top of the Slurm page. Each home card shows the GPU allocation rate,
job compute mean and counts of running and queued jobs. The smaller figures beneath the first two
show allocated / total cards and the pool compute mean respectively. The Slurm page has Overview,
Nodes and Jobs tabs, plus Finished jobs and Ranking when enabled. Overview shows three percentages
side by side, alongside CPU and memory allocations and job counts.

- **GPU allocation rate** divides cards allocated by Slurm (`allocated_gpus`) by cluster capacity
  (`total_gpus`). An allocated card counts even at 0% compute. Unknown counts or zero capacity
  leave the rate unknown. Node state and resource limits can prevent scheduling on unallocated cards.
- **Job compute mean** gives equal weight to each valid reading that can be attributed to a single
  current job. The page shows “—” when there are no eligible readings.
- **Pool compute mean** (`compute_pct`) averages fresh readings across all sampled cards, including
  unallocated ones. The denominator is the number of sampled cards (`compute_sampled`). Missing
  readings are excluded, so multiplying the allocation rate by the job mean can give a different result.

The left side of Overview shows a per-card heatmap by hardware group; each node block also
carries the share of its CPUs and memory that is allocated. On the right, a job panel draws running
and queued jobs as blocks of squares, one square per card, and pointing at a job marks its nodes
and cards. When the job panel is longer than the screen, the heatmap stays on screen while the
page scrolls. The accelerator allocation trend runs across both columns below them. A card
that is not allocated is drawn hollow, a card a queued job asked for is dashed, and cards of a job
with an idle notice carry a ring. Above 24 nodes the heatmap switches to small squares without
digits; the readings stay in the tooltips. Nodes and jobs drill down to detail pages, with curves
per card and per job. The job list includes CPU-only jobs by default and filters by partition,
state, and resource type.

Without `config/slurm.toml`, or with `enabled = false`, the site keeps its existing pages. No
`/api/slurm/*` route is registered and the page has no Slurm entry. Restart Web after changing
the enabled state.

Node, partition and accounting parsing has been checked against output from one real Slurm 26.05
cluster. Push mode, including a PPU per-card digest and job attribution by GRES index, runs on one
real Slurm 26.05 cluster. The pull-mode source service, the card telemetry it reads over SSH with
its UUID mapping, and the NVIDIA adapter are tested against constructed samples only and have not
yet been verified end to end on a real cluster.

## Idle-time allocation and automatic requeue

In Monitor's `config/slurm.toml`, list all idle-time QoS names for each applicable
`[[clusters]]` entry, for example `idle_time_qos = ["opportunistic", "cpu-opportunistic"]`.
Names match exactly. Omit the list to hide service classification. Low-utilization
warnings have their own switch, `idle_enabled`.

- Home and Overview show idle-time GPUs (`summary.idle_time_gpus`) under GPU allocation. They count toward allocated GPUs.
  Queued requests do not count. A dash indicates incomplete job coverage, uncertain QoS
  or allocation counts, or disagreement between job and node totals.
- Blue labels and counts identify idle-time service. A light blue top edge marks cards mapped
  to a single idle-time job. Fill shows compute utilization and a ring indicates an idle warning.
  Allocations can count toward the total even when the exact cards are unknown.
- Click “Idle-time” in the heatmap legend to draw mapped idle-time GPUs as hollow cells.
  Click again to restore them. This only changes the heatmap. Allocation rates, job lists
  and historical figures stay the same. Slurm determines when these GPUs can be reassigned.
- Nodes lists current allocations. Hover for capacity, or open node details for totals when
  they differ. If all allocated GPUs are mapped to idle-time jobs, one blue number shows
  their count. A mixed node shows both the total allocation and its idle-time subset.
- Jobs shows requests for queued jobs and actual allocations once assigned. When these differ,
  hover or open job details for the request. Missing allocations display as a dash.
- Filter jobs by service and requeue setting, or search for a QoS. Pending jobs show candidate
  services, including “Regular or idle-time”. Allocated jobs use the selected QoS.
  Finished jobs use the accounting QoS of each allocation.
- A muted circular arrow indicates automatic requeue. No icon appears when disabled.
  Hover over a question mark for the reason the setting is unknown.
- The `squeue` field `requeue` reports eligibility. Cluster policy determines the outcome.
  A requeued script starts from the beginning and the application handles checkpoint recovery.
  Older snapshots without this field show an unknown setting. Update Monitor and the push
  sender or pull source to collect it. Finished jobs do not infer eligibility from restart counts.

## Data flow

A source service on the cluster side polls the Slurm CLI on a timer and can also read per-card
metrics from compute nodes. Its HTTP API, `GET /v1/snapshot`, returns the most recently built
versioned snapshot. A separate process on the Monitor side pulls that snapshot into `slurm.db`.
Web reads Monitor's local database, which serves page refreshes and concurrent users.

Each cluster runs one source process, and it only reads data. Compute nodes run no resident
program; the source service reads card metrics over SSH.

When the cluster cannot run the source service and the Monitor cannot reach into the cluster, use
[push mode](#push-mode): a cluster host pushes raw output to the Monitor on a timer, and the
Monitor parses it into the same `slurm.db`.

| Data | Source and semantics |
| --- | --- |
| Nodes and allocation | `scontrol` JSON, covering accelerators, CPUs and memory (`real_memory`, `alloc_memory`). Capacity is deduplicated by execution node. Allocated and unallocated cards are shown separately from node states such as DRAIN and DOWN. |
| Jobs and queue | `squeue` JSON. Shows the Slurm state, reason, account, partition, QoS, and the CPU, memory and accelerator amounts; memory comes from `mem` in the TRES strings. Pending arrays keep Slurm's condensed record. |
| Per-card metrics | The source service runs a read-only SSH query on each configured node. It uses `nvidia-smi` or `ppu-smi`, depending on the node's vendor, to read compute utilization and memory. Cells without a fresh sample show as unknown. |
| Jobs and physical cards | Configure an explicit mapping from Slurm GRES slot to card UUID for each host. It is matched against the devices read in the same round. NVIDIA nodes map the `gpu` GRES and PPU nodes map `ppu`. Card index, username, and a job's card count are not enough to establish the link. |
| History charts | Local snapshots are kept for 24 hours. Charts can be queried by node, card, or job. A collection gap breaks the line. |
| Finished jobs and ranking | Optional windowed `sacct` query. Each round keeps at most 5000 finished allocations: those with accelerators first, then the latest to end; the number left out is in `sources.accounting.omitted`, and the ranking is unchanged while the accelerator rows fit. The ranking sums the card hours of finished allocations inside the window, by user and account. Suspended, duplicate, and requeued records are handled by allocation ID. Periods that cannot be split safely are shown as omitted. |

Whether the queue can be read in full depends on the identity the source service runs as.
`jobs_complete` is off by default: the page keeps the cluster's job total as unknown and still
lists the records it has. Set it to `true` only after checking cross-user visibility and partition
coverage. SlurmDBD decides access to history separately. Usernames on the page follow
`privacy.mask_users`.

## Source service

1. Run the source service under a dedicated service identity on the Slurm controller, or on
   another trusted host that has this cluster's Slurm client. The client version must match the
   cluster. The first version targets `data_parser/v0.0.45` in Slurm 26.05.
2. Copy [slurm-source.example.toml](../config/slurm-source.example.toml) to a private
   configuration file. Fill in the cluster ID, the GRES names to monitor, and the collection
   scope. Per-card metrics need `telemetry_vendor` (`nvidia` or `ppu`; a single node can override
   it with `vendor`), the compute nodes that may be queried, the SSH identity, and a verified slot
   mapping. The NVIDIA adapter follows the CSV output of `nvidia-smi` and has not yet been
   verified on a real Slurm cluster with NVIDIA cards. Without a mapping, per-card metrics still
   appear and job attribution stays empty. `gres_names` must include the GRES name for that
   vendor. Each node is read as one vendor, and MIG-enabled NVIDIA cards are not supported. Nodes
   need Bash, the coreutils `timeout`, and util-linux `flock`, which bound the probe time and keep
   driver queries from piling up. Both GNU `timeout` and the Rust `timeout` that Ubuntu ships from
   25.10 work: the latter only ends its direct child on timeout, so the probe ends the whole process
   group itself. A driver call stuck in the kernel can still survive and hold the lock; until it exits,
   probes of that node fail on the lock and its readings show as unknown.
3. Start the service as one process. It binds to the loopback address by default. For access from
   another host, forward HTTPS through a controlled proxy, or bind the service to a private
   address and configure TLS. In production the Monitor client must be able to verify the server
   certificate, and each side takes the bearer token from its runtime environment.

```sh
uv run python -m gpumon.slurm.source_cli --config config/slurm-source.toml
```

The background loop is limited to one round per poll interval. Commands and their output are
bounded, and so is the number of nodes probed at once. API requests read an already serialized
snapshot. The API returns 503 until the first round has node, job, and partition data. After a
failure the service keeps the existing data and its original source time.

## Monitor side

1. Copy [slurm.example.toml](../config/slurm.example.toml) to `config/slurm.toml`. Set
   `enabled = true` and use the same cluster ID as the source service. The page calls node groups
   "Hardware group" by default; set `group_label` to use your own term. It takes a plain string or
   a map from language code to translation, as described in the
   [configuration reference](CONFIGURATION.en.md#localized-custom-text).
2. Configure `source_url` and `token_env`. For offline development, `replay_file` reads a version
   1 snapshot JSON file. Relative paths resolve from `GPUMON_ROOT`. A replay sample used to watch
   live state needs a current sample time.
3. Run one Monitor-side pull first, then start Web and the long-running pull process.

```sh
uv run python -m gpumon.slurm.collector --once
uv run python -m gpumon.slurm.collector
# In another terminal, with the same configuration and GPUMON_ROOT
uv run gpumon web --host 127.0.0.1 --port 8848
```

Monitor paths include `/api/slurm/status`, `/api/slurm/{id}/overview`, and
`/api/slurm/{id}/series`. Reach them through the existing protected site. `history` and `ranking`
need a non-zero `accounting_lookback_hours` on the source service, and then `history_enabled` and
`ranking_enabled` on the Monitor side. Both responses carry
`timezone`, the configured `ranking_timezone`, which the page uses for weeks and days.

`idle_enabled` is off by default and takes effect only with `jobs_complete = true` (without the
whole queue the module cannot tell that a job ended). Once on, only complete and fresh per-card observations advance
the idle timer: every card of the job needs a sample newer than the one last counted for that card,
so the same sample repeated is no new observation. A sample more than two snapshot intervals older than
the snapshot is not used either, since idle time accrues by snapshot time. By default the module is conservative: any non-zero compute utilization or memory
use on any card counts as use. With `idle_uses_memory = false` on a cluster, only compute
utilization counts, and missing memory readings do not stop the timer. A job enters the never-used 30/60-minute branch only if its first valid
observation (rounds that stayed unknown before it do not count) shows zero use and was sampled within
two snapshot intervals of the job start; a push cluster dates it by its oldest card sample, a pulled
cluster by the snapshot time. The snapshot interval is
`poll_interval_s` unless the cluster sets its own `interval_s`. A job that has been observed
in use enters the 60/120-minute branch. A missing sample or an attribution conflict interrupts the
continuous count. Both levels are shown on the page only.

For a cluster whose card telemetry has no memory figures, set `card_memory = false`. The page then
leaves card memory out of tooltips, per-card tables, charts and legends, and in push mode missing
memory no longer marks the telemetry partial. Such a cluster usually also needs
`idle_uses_memory = false`; otherwise the idle state stays unknown.

### Card readings and job placement

`assigned_cards` retains the physical allocation even when the last reading predates the current
attempt. The overview marks that reading with `job_sample=false`, as it does when the start time is
unknown or the reading has expired. The job mean, board, detail, history curve and idle timer all
exclude the sample. A fresh physical reading still contributes to the heatmap and the pool compute mean.
The series endpoint returns the cluster's `interval_s`, falling back to `poll_interval_s`. Charts
break the line between samples more than two such intervals apart.

### Weekly ranking coverage

The ranking's `source_state` describes the latest accounting source. `latest_query.omitted` counts
rows excluded from that query. Its optional `card_rows_omitted` counts those that might hold cards.
The sender treats allocated GRES and uncertain resource counts conservatively. Rolling queries overlap
and a row may already be in the database, so the page shows these counts separately from the weekly
`omitted` and `conflicts`.

The collector merges overlapping query intervals in `slurm.db` and retains intervals for 32 days.
Queries missing only known CPU-only rows still count towards coverage. Missing resource values
count as possible device use. Later complete queries can repair a truncated interval and clear its
warning. Each week starts at midnight on Monday in `ranking_timezone`. Coverage for the current
week runs through the latest query, and last week's coverage must reach the following Monday.
`coverage.state` is `complete` for continuous coverage, `partial` for gaps and `unknown` when
there is no evidence for the period. A healthy source with incomplete or unknown coverage yields
a ranking `state` of `partial`. Coverage describes query intervals and truncation. Verify access
to other users' accounting records separately.

Last week's ranking counts only the portion of a finished allocation that fell in that week.
Allocations started this week contribute neither conflicts nor rows towards last week's 50,000-row
limit. The query reads start times using SQLite's `json_extract` on existing records without a rewrite.

Upgrade Monitor first. The collector adds the `accounting_ranges` table at initialization. A
read-only Web on an older database reports unknown coverage. An upgraded pull source supplies its
query window automatically. Push mode stays compatible with older receivers by default. Once the
receiver is upgraded, add `"report_accounting_window": true` to the sender's JSON configuration.
The next live `sacct` query starts reporting intervals. Older envelopes and offline replays without
window data leave coverage unknown. Remove that option before rolling back the receiver to stop
sending the fields, including those in cached sections.

### Cluster doc links

The Slurm page lists four doc links: user guide `guide`, queueing `queue`, idle rules `idle`,
and card-hour accounting `accounting`. By default each points at its section of the bundled
placeholder page `./help/cluster.html`. Add a `[clusters.docs]` table under the cluster to use
your own addresses:

```toml
[clusters.docs]
guide = "https://docs.example.com/slurm/guide"
accounting = ""   # an empty string hides this link
```

Keys left out keep the default. To hide all of them, set `docs = false` in the cluster and drop
the `[clusters.docs]` table. A link must start with `https://`, or be an in-site path starting
with `./` or `/`. Values starting with `//`, other schemes such as `http:` or `javascript:`, and
values with whitespace, control characters or backslashes fail when the configuration loads. The
overview API sends the links as `docs`. It reads the current configuration on every request, so a
change needs no new collection.

## Push mode

Some clusters only allow dependency-free standard-library scripts on an old system Python, and
nothing outside may connect in. Then a cluster host pushes on a timer and the Monitor-side
collector receives:

- The cluster host runs the single-file script in [contrib/slurm-push](../contrib/slurm-push/README.md)
  (Python 3.6 or later). It runs the same `scontrol` and `squeue` queries as the source service and
  an optional `sacct`, and keeps only the fields the parser reads. Command lines, working
  directories, scripts, environment and output paths never leave the cluster. Per-card readings
  the site already has can go along as a digest.
- The Monitor-side collector listens on loopback, verifies the signature, builds a version 1
  snapshot with the source service's own parsing functions and writes it to `slurm.db`. The Web
  process takes no part and gains no write path.

The payload is a JSON envelope (`kind = "gpumon-slurm-raw"`, `version = 1`) with `cluster_id`,
`collected_at`, `sections` holding `nodes`, `partitions` and `jobs` (each with `at`, `ok`, the
data parser, the cluster name, warnings, an error count and the kept raw records; only the
empty-queue warning `Zero jobs to dump` keeps its text, any other is sent as `null`) and an optional
`accounting` (`sacct --parsable2` text), plus an optional `telemetry` digest. A very busy cluster does
not fail: with more jobs than the sender's `max_job_rows` (default 5000, the Monitor's limit), the
sender first drops records the Monitor skips anyway (finished states), then keeps, lower job ID
first within each class: every job that is not pending and holds devices (all of them), pending
jobs asking for devices, other jobs that are not pending, other pending jobs. The number left out
comes as `omitted` in the `jobs` section with the whole queue's running and pending totals
(`running_total`, `pending_total`), reaches the snapshot and the overview API (`sources.jobs.omitted`,
`running`, `pending`), the running and queued counts on the page and in the trend use those totals, and the overview and job list say "Too many jobs: showing M of N. Every job holding accelerators is listed." Every job
holding devices is present, so card attribution and idle tracking stay valid; only when those jobs
alone exceed the limit is the `jobs` section sent as failed. Before sending, the sender also checks
the Monitor's limits (8 MiB of JSON, 2 MiB compressed, the number of JSON values, an upper bound of
the 8 MiB snapshot) and leaves out more jobs in the same order rather than send an envelope the
Monitor would refuse. A section with
`ok = false` counts as a failed source; without records that part stays empty and failed; if it still carries the last good records the sender kept,
they are used. Without node, job and partition records the whole push is rejected and the previous
snapshot stays. In the digest, `index` is the Slurm device index of the
GRES named in `telemetry.gres`, so a job's `gres_detail` indices name its cards directly and no
UUID mapping is needed. A card claimed by two jobs is attributed to neither. In each cycle the digest
must be taken BEFORE the queue query: a card whose `sampled_at` is more than 5 seconds after the
`at` of the `jobs` section keeps its reading on the page but is attributed to no job, since it may
already belong to a job that queue does not show.

The request is `POST /ingest/slurm/{cluster_id}` with a JSON body, optionally gzip-compressed.
`X-Gpumon-Timestamp` carries Unix seconds and `X-Gpumon-Signature` the hex HMAC-SHA256, under the
shared secret, of `"{timestamp}\n{cluster_id}\n{hex SHA-256 of the body exactly as sent}"`. The sender's
`User-Agent` is `gpumon-slurm-push/1`, since some CDNs reject Python's default client name. The
Monitor checks the signature before it decompresses or parses anything. It rejects a timestamp more
than 120 seconds off (the two clocks must agree within ±120 seconds; skew and a wrong key both give
401), a `collected_at` not newer than the stored snapshot (409) or more than 150
seconds ahead, and a body over 2 MiB on the wire or 8 MiB decompressed (413). The hostlists of all
jobs together may expand to at most 65,536 node names (64 × 1024: enough for 5000 jobs on six nodes
each, or 32 jobs that each span 1024 nodes), and the card indices all jobs hold to at most 262,144
(1024 nodes × 256 cards, since a card belongs to one job at a time). Beyond either, the push is
rejected with 413 before any snapshot is built, and the log names which limit. Both limits apply to
pushes only; the source service reads its own controller and has none. Before parsing the JSON, the
Monitor counts the arrays, objects and commas outside strings and answers 413 when they exceed what
the largest legitimate envelope needs (derived from 1024 nodes, 5000 jobs, 128 partitions and the
digest cap). A digest may hold at most 16,384 cards in all; a larger one gets the whole push 422 (the
sender sends it as failed first). A raw hostlist, GRES, TRES or other string longer than 16,384
characters counts as unreadable and is not split. Success is 204.

Monitor-side settings (each cluster takes exactly one of `source_url`, `replay_file` and
`inbox = true`):

```toml
inbox_host = "127.0.0.1"   # loopback addresses only
inbox_port = 9897

[[clusters]]
id = "example-slurm"
name = "Slurm"
inbox = true
secret_env = "GPUMON_SLURM_PUSH_SECRET"   # variable holding the shared secret, at least 32 bytes
gres_names = ["gpu", "ppu"]
group_feature_prefix = ""
jobs_complete = false
card_memory = true
idle_uses_memory = true
interval_s = 120   # push interval in seconds; poll_interval_s when left out
```

`gres_names`, `group_feature_prefix` and `jobs_complete` mean what they mean in the source service
configuration and apply only to push clusters. With a push cluster configured, the long-running
collector starts listening by itself. `--once` pulls only `source_url` and `replay_file`
clusters and exits with an error when there are none. A push cluster without an accepted push for
`stale_after_s` is marked failed. Requests refused before their signature holds (401, 404, 411, 413
and the like) are not logged one by one at WARNING but summed up in one line per poll interval;
rejections after the signature are logged one by one. Set the cluster's `interval_s` to its push interval (30 to 900
seconds; 300 is fine); without it `poll_interval_s` applies. The idle timer treats a gap longer
than two intervals as a break, and `stale_after_s` must be at least twice the interval. Pushed card
samples may be older than the previous push (say pushes every 120 seconds with samples 130 seconds
old); a sample newer than the one last counted for that card is still a new observation.

Do not expose the port directly. The receiver reads requests on at most 4 connections at once and
answers any further connection with 503 and closes it; decompression, validation, parsing and the
database write handle one envelope at a time. A slow client therefore holds only one slot, but four
of them would still block real pushes, so the reverse proxy in front MUST:

- forward only `POST /ingest/slurm/*` to the loopback port, and no other path or method;
- buffer the whole request body before forwarding it, never stream it through;
- cap the request body at 2 MiB;
- apply read timeouts to the request headers and body;
- limit the request rate and concurrent connections per client address.

For example with nginx (the host name is a placeholder):

```nginx
# In the http block: per-address rate and connection limits for the push path.
limit_req_zone $binary_remote_addr zone=slurm_push:1m rate=10r/m;
limit_conn_zone $binary_remote_addr zone=slurm_push_conn:1m;

server {
    listen 443 ssl;
    server_name monitor.example.com;
    client_header_timeout 10s;

    location ~ ^/ingest/slurm/[A-Za-z0-9][A-Za-z0-9_.-]*$ {
        limit_except POST { deny all; }
        limit_req zone=slurm_push burst=5 nodelay;
        limit_conn slurm_push_conn 2;
        client_max_body_size 2m;
        client_body_buffer_size 2m;
        client_body_timeout 10s;
        proxy_request_buffering on;
        proxy_pass http://127.0.0.1:9897;
        proxy_send_timeout 10s;
        proxy_read_timeout 30s;
    }
}
```

## Production deployment

The systemd units and Compose file in the repository run the bare-metal services only. As with
PAI, the deployment installs the Monitor-side Slurm collector itself; the same process pulls
(`source_url`) and receives pushes (`inbox = true`). When deploying:

- Run `python -m gpumon.slurm.collector` under a dedicated service account without a login, with
  the same `GPUMON_ROOT` and `GPUMON_SLURM_CONFIG` as Web. `db_path` may be absolute; put it in a
  data directory of its own (for example a setgid `/var/lib/gpumon-slurm` owned by Web's group) so
  that, with UMask 0027, Web can read the database, WAL and SHM. Only one collector may run per
  database; a second one exits with an error.
  The collector keeps its write connection open while it runs, so the WAL and SHM files stay. When
  the last read-write connection closes (the collector exiting normally, or a `--once` run ending),
  SQLite removes them; read-only Web cannot recreate them, so the Slurm API answers 503 until the
  collector runs again.
- Give the shared secret (`secret_env`) or bearer token (`token_env`) to the collector only, for
  example through a root-only `EnvironmentFile`; Web does not need them.
- With push clusters only, the receiver listens on loopback and needs no outbound connection, so
  `IPAddressDeny=any` with `IPAddressAllow=localhost` can be added; pulled clusters need a route to
  the source service.
- Size the memory limit to the cluster: the idle process takes about 45 MiB, and an envelope near
  the parsing limits (1024 nodes, 5000 jobs) peaks at about 250 MiB. A cluster of a few dozen nodes
  stays far below that.
- Web decides at start whether to register the Slurm routes, so put `config/slurm.toml` in place
  before restarting Web; afterwards every request reads the current configuration, and settings
  such as doc links need no restart. When rolling back to a release without Slurm, stop the Slurm
  collector and keep its database and configuration.
- Route the push endpoint through the reverse proxy: Caddy in the
  [deployment guide](DEPLOYMENT.en.md#65-optional-slurm-push-endpoint), nginx in the previous section.

```ini
# /etc/systemd/system/gpumon-slurm-collector.service (an example; adjust the paths to your layout)
[Unit]
Description=GPU Monitor Slurm collector
After=network.target

[Service]
Type=simple
User=gpumon-slurm
Group=gpumon
WorkingDirectory=<ROOT>/current
Environment=GPUMON_ROOT=<ROOT>
Environment=GPUMON_SLURM_CONFIG=<ROOT>/config/slurm.toml
# GPUMON_SLURM_PUSH_SECRET=... or GPUMON_SLURM_SOURCE_TOKEN=...; root 0600
EnvironmentFile=/etc/gpumon-slurm/collector.env
ExecStart=<ROOT>/current/.venv/bin/python -m gpumon.slurm.collector
Restart=on-failure
RestartSec=30
UMask=0027
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/gpumon-slurm
MemoryMax=384M

[Install]
WantedBy=multi-user.target
```
