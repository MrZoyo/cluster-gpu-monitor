# Slurm Monitoring

[简体中文](SLURM.md) | English | [Documentation](README.en.md) | [Project home](../README.en.md)

The optional Slurm module is disabled by default. Once enabled, each page reads the snapshot of
one cluster. With several clusters configured, switch between them at the top of the Slurm page.
The overview shows a per-card heatmap by hardware group; each node block also carries the share of
its CPUs and memory that is allocated. Below it, a job panel draws running and queued jobs as
blocks of squares, one square per card, and pointing at a job marks its nodes and cards. A card
that is not allocated is drawn hollow, a card a queued job asked for is dashed, and cards of a job
with an idle notice carry a ring. Above 24 nodes the heatmap switches to small squares without
digits; the readings stay in the tooltips. Nodes and
jobs drill down to detail pages. The job list includes CPU-only jobs by default and filters by partition, state, and resource type.

Without `config/slurm.toml`, or with `enabled = false`, the site keeps its existing pages. No
`/api/slurm/*` route is registered and the page has no Slurm entry. Restart Web after changing
the enabled state.

Node, partition and accounting parsing has been checked against output from one real Slurm 26.05
cluster. Per-card attribution of running jobs and card telemetry are tested against constructed
samples only, and the module has not yet been verified end to end on a real cluster.

## Data flow

A source service on the cluster side polls the Slurm CLI on a timer and can also read per-card
metrics from compute nodes. Its HTTP API, `GET /v1/snapshot`, returns the most recently built
versioned snapshot. A separate process on the Monitor side pulls that snapshot into `slurm.db`.
Web reads Monitor's local database, which serves page refreshes and concurrent users.

Each cluster runs one source process, and it only reads data. Compute nodes run no resident
program; the source service reads card metrics over SSH.

| Data | Source and semantics |
| --- | --- |
| Nodes and allocation | `scontrol` JSON, covering accelerators, CPUs and memory (`real_memory`, `alloc_memory`). Capacity is deduplicated by execution node. Allocated and unallocated cards are shown separately from node states such as DRAIN and DOWN. |
| Jobs and queue | `squeue` JSON. Shows the Slurm state, reason, account, partition, QoS, and the CPU, memory and accelerator amounts; memory comes from `mem` in the TRES strings. Pending arrays keep Slurm's condensed record. |
| Per-card metrics | The source service runs a read-only SSH query on each configured node. It uses `nvidia-smi` or `ppu-smi`, depending on the node's vendor, to read compute utilization and memory. Cells without a fresh sample show as unknown. |
| Jobs and physical cards | Configure an explicit mapping from Slurm GRES slot to card UUID for each host. It is matched against the devices read in the same round. NVIDIA nodes map the `gpu` GRES and PPU nodes map `ppu`. Card index, username, and a job's card count are not enough to establish the link. |
| History charts | Local snapshots are kept for 24 hours. Charts can be queried by node, card, or job. A collection gap breaks the line. |
| Finished jobs and ranking | Optional windowed `sacct` query. The ranking sums the card hours of finished allocations inside the window, by user and account. Suspended, duplicate, and requeued records are handled by allocation ID. Periods that cannot be split safely are shown as omitted. |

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
   need Bash, GNU coreutils, and util-linux `flock`, which bound the probe time and keep driver
   queries from piling up.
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

`idle_enabled` is off by default. Once on, only complete and fresh per-card observations advance
the idle timer. For now the module is conservative: any non-zero compute utilization or memory use
on any card counts as use. A job enters the never-used 30/60-minute branch only if its first valid
zero-use sample arrives within two poll intervals of the job start. A job that has been observed
in use enters the 60/120-minute branch. A missing sample or an attribution conflict interrupts the
continuous count. Both levels are shown on the page only.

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
