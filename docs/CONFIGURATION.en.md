# Configuration Reference

[简体中文](CONFIGURATION.md) | English | [Documentation](README.en.md) | [Project home](../README.en.md)

This is the field reference. Start with the [README quick start](../README.en.md#quick-start).
See [Architecture and trade-offs](ARCHITECTURE.en.md) for metric semantics and the
[deployment guide](DEPLOYMENT.en.md) for production installation.

Bare-metal monitoring uses the following two private configuration files (`.gitignore` excludes both):

| File | What it controls | What to do after changing |
| --- | --- | --- |
| `inventory.yaml` | Which machines, how to group them, how to display | `systemctl restart gpumon-collector` (add `gpumon-web` for retired machines) |
| `settings.toml` | Poll interval, retention days, port, privacy | Restart corresponding service (poll params→collector, port→web) |

Optional PAI monitoring uses a separate `config/pai.toml`, not fields in `settings.toml`. See [PAI configuration](PAI.en.md#configuration) for fields and defaults. `gpumon config-check` validates bare-metal settings; the PAI collector validates its own configuration on startup.

Optional Slurm also uses a file of its own, `config/slurm.toml`; see [slurm.toml](#slurmtoml-optional-slurm) below.

Start by copying from examples:

```bash
cp config/inventory.example.yaml config/inventory.yaml
cp config/settings.example.toml config/settings.toml
uv run gpumon config-check          # Always run this after any changes
```

`config-check` prints the final effective capacity groups, palette assignments, badges for each cluster, and expected GPU count for each host. **Misconfigurations show up at this step**, no need to wait for the web UI.

---

## inventory.yaml

### Three-tier Topology

The hierarchy is fixed at three levels. Just fill in this structure and web UI, stats tables, rankings, and coloring all adapt automatically:

```
capacity_group               ← Coarsest grouping, e.g. "Self-owned" / "Rented" / "Partner X"
  └─ cluster                 ← A batch of machines, usually same datacenter / procurement / bastion
       └─ host               ← One physical machine
            └─ GPU           ← Auto-discovered on first collection, no manual entry
```

GPUs don't need to be declared in config — the collector writes card UUID, model, and VRAM into the database on first connection. You only need to specify `gpu_count` as the **expected value** for "missing GPU" detection.

### Minimal Working Config

```yaml
version: 1

clusters:
  - key: my-cluster
    name: "My Cluster"
    hosts:
      - { key: node-1, ssh_alias: node-1, display_name: "Node 1" }
```

No `capacity_groups`, no `capacity_group` specified? Still works — falls back to a neutral catch-all domain (default name "Ungrouped", customizable via `defaults`).

### Top-level Fields

```yaml
version: 1                    # Config format version, always 1

defaults:
  gpu_count: 8                # Fallback when host doesn't specify gpu_count
  poll_interval_s: 30         # Compatibility field; actual interval from settings.toml
  fallback_group_key: default     # Where clusters without capacity_group go
  fallback_group_name: "Ungrouped"    # Display name for that fallback domain
```

### Localized Custom Text

The following fields accept either a plain string or a `locale → translation` map:

| Location | Fields |
| --- | --- |
| Badge library and inline badges | `text`, `tooltip` |
| Capacity group | `description` |
| Cluster and host | `note` |

Locale keys should match those used by `web/js/i18n.js`; this project includes `zh` and `en` by
default. Region-specific keys such as `zh-CN` also work. Existing plain strings remain compatible
and display unchanged in every UI language.

```yaml
badge_library:
  - key: self-built
    text:
      zh: "自建"                 # First entry and fallback when the current locale is absent
      en: "Self-built"
    tooltip:
      zh: "本地自行装机"
      en: "Built locally"
```

The frontend first looks for the exact locale, then the same base language (`zh-CN` → `zh`), and
finally the first translation in YAML order. Each field falls back independently, so `text` may
have two translations while `tooltip` has only one. Maps and translation values cannot be empty.

### capacity_groups (Capacity Domains)

```yaml
capacity_groups:
  - key: own                  # Stable identifier, clusters reference this
    name: "Self-owned Capacity"  # Display name, change freely
    sort_order: 1             # Ordering, smaller first
    palette: lime             # Optional: specify color family
    description: "Self-purchased and managed"   # Optional; string or locale map
    badges: [self-built]      # Optional: domain-level badges, see badges section below
```

**palette can be omitted.** When omitted, bands are assigned by rotating through `sort_order`, guaranteeing each domain gets a distinct recognizable color family. Eight built-in bands:

| Band | Hue | Band | Hue |
| --- | --- | --- | --- |
| `lime` | yellow-green → green → cyan-blue | `rose` | rose → magenta |
| `violet` | magenta → violet | `teal` | jade → cyan |
| `azure` | cyan → sapphire | `indigo` | indigo → ultramarine |
| `amber` | amber → orange-brown | `slate` | neutral gray-blue |

More than 8 domains? No problem: the frontend generates new hues via golden angle, never degrades to uniform gray.

Within a band, there are two levels of distinction: **different clusters in the same domain spread along the hue axis, different hosts in the same cluster vary in lightness**. At a glance you can tell "these machines belong to one cluster."

> Utilization red/orange/yellow/green/gray are **semantic colors** with fixed meaning, separate from capacity domain family colors — two independent systems, no interference.

### clusters

```yaml
clusters:
  - key: cluster-a            # Stable identifier, history linked by it, don't change after going live
    name: "Cluster A"         # Display name, change anytime
    sort_order: 1
    capacity_group: own       # References domain key above; empty = fallback domain
    status: active            # active (default) / planned / retired
    note: "Cluster note shown on overview and cluster pages; string or locale map"
    badges: [...]             # See next section
    hosts: [...]
```

### badges (Custom Badges)

Small pill badges to mark any attribute you want to emphasize. **Both capacity domains and clusters can have them**, syntax identical (hosts don't support badges).

Recommended practice: Define badges in top-level `badge_library`, reference by key elsewhere. This way badges like "Self-built" that appear in multiple places are defined once, changing text/tooltip updates all references.

```yaml
badge_library:
  - key: self-built
    text: "Self-built"                 # Required; string or locale map
    mark: "◆"                          # Optional: prefix symbol
    tone: cyan                         # Optional: cyan/gold/green/violet/neutral
    tooltip: "On-prem installation, self-service account signup"    # Optional; string or locale map
  - key: infiniband
    text: "InfiniBand"
    tone: green

capacity_groups:
  - key: own
    name: "Self-owned Capacity"
    badges: [self-built]               # Domain uses badge

clusters:
  - key: cluster-a
    name: "Cluster A"
    badges: [self-built, infiniband]   # Cluster references same two badges
```

Badges used in only one place don't need the library, can be inlined; both styles can mix, order follows declaration order:

```yaml
    badges:
      - self-built                                    # Library reference
      - { text: "ROCm", tone: gold, tooltip: "Requires ROCm-enabled framework" }   # Inline
```

- A domain/cluster can have any number, **>3 automatically collapse to `+N`**, hover to expand full list.
- `tone` only accepts these five preset names, not arbitrary CSS colors — deliberately prevents badge colors from clashing with utilization semantic colors / domain family colors.
- Referencing a non-existent key errors at startup with available options listed, won't silently drop badges.

> **Upgrading from pre-v0.3.0 config**: `configured_by: "Ops Team"` has been removed. It used to auto-generate a `◆ Ops Team configured` badge. Replace with: define one badge in library, reference it in cluster `badges`; keeping the old field will error at startup with migration instructions (not silently ignored, otherwise that badge vanishes without trace).

### hosts (Servers)

```yaml
    hosts:
      - key: node-1                    # Stable identifier, history linked by it, don't change after going live
        ssh_alias: my-node-1           # Alias in ~/.ssh/config
        display_name: "Node 1"         # Display name, change anytime
        gpu_count: 8                   # Expected GPU count, defaults to defaults.gpu_count
        status: active                 # active (default) / planned / retired
        vendor: amd                    # Optional; set a known vendor to skip per-round detection
        note: "Hover note for a planned host; string or locale map"
        meta:
          gpu_model: "AMD Instinct MI300X"   # Model shown on planned placeholder cards
```

**Required fields**: `key`, `ssh_alias`, `display_name`. Others have defaults.

The division of labor between `key` and `ssh_alias` is critical:

- **`key` is the history anchor**, all samples in database hang on it, **never change**.
- **`ssh_alias` is how to connect**, can change anytime. Migrating deployment host, adding bastions, changing IPs: only modify ssh config and this field, keep `key` unchanged → **history curves stay continuous**.

**Cross-network / internal machines**: Use `ProxyJump` in deployment host's `~/.ssh/config` to declare bastion, `inventory.yaml` only writes the internal machine's alias. When collector runs `ssh <alias>`, ssh automatically goes through bastion.

```sshconfig
# ~/.ssh/config (on deployment host, for collector user)
Host my-bastion
  HostName 1.2.3.4
  User root

Host my-node-1
  HostName 10.0.1.100         # Internal address
  User ubuntu
  ProxyJump my-bastion        # ← Actual bastion declaration here
```

Then `inventory.yaml` just writes `ssh_alias: my-node-1`, no extra fields needed.

**When to write `meta.gpu_model`**: Only needed for `status: planned` placeholder — because the machine is unreachable and uncollectable, placeholder cards need to show "8× NVIDIA H100" so they read from `meta`. For normally online machines, model comes from collection (`nvidia-smi -L` / `rocm-smi --showproductname`), stored in database, so even if `meta` is empty and machine goes offline, web UI still shows model — as long as it was collected at least once while alive.

### Three status Values

| Value | Collector | Web UI | Database | When to use |
| --- | --- | --- | --- | --- |
| `active` | Normal probing | Normal display | Normal writes | Default |
| `planned` | No probing | Show placeholder cards (gray `--`) | None | Machine not yet arrived / no access yet, reserve the spot |
| `retired` | Stop probing | Entire host hidden | **History fully preserved** | Machine decommissioned/returned |

**Don't delete retired machines from inventory.** Deleting the config entry while database history rows remain causes web UI to show perpetually offline ghost cards. Mark `retired` is the correct way: collector stops connecting, web UI removes it from everywhere (overview / cluster page / host page / health lights / user rankings), but history data stays intact for future auditing.

After marking `retired`, restart **both** services: `gpumon-collector` (stop probing) and `gpumon-web` (clear inventory cache).

### vendor and AMD

When `vendor` is empty, the remote probe tries `nvidia-smi` → `amd-smi` → `rocm-smi` in order and uses the first tool that succeeds. The first successful detection is cached persistently. An uncached NVIDIA host therefore runs one extra `nvidia-smi -L`; an AMD host may also try the tools listed before its working tool.

For a known, stable GPU vendor, set `nvidia` or `amd` explicitly to reduce SMI calls on the target host. Leave it empty only when the vendor is unknown, the hardware may change, or one inventory must adapt to different hosts:

```yaml
      - { key: nvidia-1, ssh_alias: nvidia-1, display_name: "NVIDIA-1", vendor: nvidia }
      - { key: amd-1, ssh_alias: amd-1, display_name: "AMD-1", vendor: amd }
```

Setting the vendor also avoids false detection when a host has tools from multiple vendors installed, or when drivers exist but no card is currently usable.

> AMD support is implemented per `rocm-smi` / `amd-smi` official output format and unit-tested with synthetic samples, **not yet validated on real AMD hardware**. When connecting first AMD machine, recommend running `./scripts/probe_one.sh <alias>` to check raw output, confirm `##VENDOR` / `##AMDSMI_*` sections have content.

---

## settings.toml

```toml
[collector]
poll_interval_s = 30        # Normal host-heartbeat and GPU polling interval
ssh_connect_timeout_s = 15   # SSH connection timeout
ssh_total_timeout_s = 20    # SSH timeout baseline; also reserves GPU phase and cleanup budgets
max_concurrency = 8         # How many simultaneous SSH connections. Increase for many machines, mind bastion capacity
cpu_sample_gap_s = 1        # Interval between two /proc/stat reads on remote, for CPU utilization
ssh_output_limit_bytes = 4194304 # Per-host output budget (max 16 MiB); excess terminates SSH
gpu_slow_s = 15            # Slow GPU phase triggers cooldown
gpu_timeout_s = 20         # GPU phase timeout, plus up to 2s for cleanup
gpu_backoff_s = 60         # Minimum GPU interval for affected hosts
gpu_recover_s = 10          # Recovery requires faster responses
gpu_recover_count = 2      # Consecutive fast successes required

[retention]
raw_days = 35               # Raw sample retention days (minimum 31)
rollup_5m_days = 30         # 5-minute aggregation retention days
rollup_1h_days = 400        # 1-hour aggregation retention days

[db]
path = "data/gpumon.db"     # Relative to project root

[web]
host = "127.0.0.1"          # Keep 127.0.0.1 behind reverse proxy; change to 0.0.0.0 for direct access
port = 8848
enable_docs = false          # Disable /docs, /redoc, and /openapi.json in production
enable_gpu_summary = true   # Recent GPU summary API; restart Web after changing
max_query_concurrency = 4    # Maximum concurrent expensive queries
query_queue_timeout_s = 1    # Queue wait before returning 503
query_timeout_s = 12         # Per-connection SQLite execution deadline
enable_query_stats = false   # Optional API timing diagnostics
stats_cache_ttl_s = 15       # Short historical-statistics cache; 0 disables it
ranking_user_limit = 200     # Maximum users returned by the ranking

[privacy]
mask_users = false          # true shows users as a***e

[backup]
enabled = true              # Enable scheduled backup when an external scheduler passes --scheduled
keep_count = 3              # Keep N most recent backups
```

### Web Query Boundaries

By default, Web runs at most four expensive statistics queries concurrently. A request waits
up to one second for a slot, and each read-only SQLite connection gets a 12-second execution
deadline. Exceeding either boundary returns HTTP 503 with `Retry-After` instead of accumulating
threads and memory. Historical averages, series, and rankings are reused through a 15-second
cache. Rankings return at most 200 users and explicitly report truncation in both JSON and UI.
Keep these defaults on small hosts; benchmark a database copy before raising them.

`enable_docs=false` disables only FastAPI's interactive documentation and OpenAPI JSON, not the
dashboard API. Set it to `true` explicitly in development when API exploration is needed.

`enable_gpu_summary=true` enables the recent GPU summary by default. Set it to `false`
and restart Web to return 404 without cached data. Missing fields in legacy configurations
default to enabled. See the [summary API guide](API.en.md).

### Backup Configuration

The application has no internal scheduler. Native deployment uses a systemd timer at 04:00 daily;
Docker Compose deployment invokes its one-shot backup service from one host scheduler.

- `enabled`: Whether scheduled backups are enabled. When `false`, the external scheduler can still
  fire, but `gpumon backup --scheduled` exits successfully without creating a backup. Manual
  `gpumon backup` commands are unaffected.
- `keep_count`: Keep N most recent backup files. Default 3, i.e. can restore to 3 days ago max.

Each backup is written through the SQLite backup API to a temporary file. It must pass
`quick_check`, is set to mode `0600`, and is fsynced before an atomic rename. Old backups
are pruned only after the new file is published successfully.

Before writing, the backup checks that the disk can hold a whole copy: the database plus its WAL,
plus 20% and at least 256 MiB of extra headroom. If it cannot, the command fails with `ENOSPC`
without creating a backup file (the backup directory may already have been created) and without
pruning old backups. This is a point-in-time check that does not reserve space; deployments on
very small disks may need to free space first.

Each backup makes a best effort to remove its own temporary files. After a scheduled or manual
`gpumon backup`, orphaned SQLite sidecar files (`-wal` / `-shm` / `-journal`) left by earlier runs
are removed, but only those unchanged for more than a day whose main file no longer exists.
This tidying never deletes a database main file, including temporary copies (`.…db.tmp`) left by
an interrupted backup; when such a copy has not changed for more than a day the command lists it
(plain files carrying this feature's own names only) for an operator to check and remove by hand. Completed backups are still rotated only by
`keep_count`. Other directories passed explicitly by maintenance scripts are not tidied.

**To change the native deployment backup time**, edit the systemd timer. There is deliberately no
separate settings value that could drift from the real schedule:

```bash
# Edit timer (OnCalendar line)
sudo systemctl edit --full gpumon-backup.timer

# Example: change to 8 AM daily
# OnCalendar=*-*-* 08:00:00

# Reload and restart timer
sudo systemctl daemon-reload
sudo systemctl restart gpumon-backup.timer
```

Manual backup: `uv run gpumon backup` (backup once immediately, clean old backups per `keep_count`).
See the [Docker Compose guide](DOCKER.en.md#7-backups-and-scheduling) for containerized manual and
scheduled commands.

### How to Set Retention Days (There's a Gotcha)

Three tables each manage a time range, queries auto-pick table by window:

- **≤24h windows** use 5-minute aggregation table
- **>24h windows** use 1-hour aggregation table (never touches raw table, so long windows are fast too)
- **User rankings scan raw `sample_proc` table**

The last point is the gotcha: **`raw_days` must be ≥ the longest time window plus margin**.
The validated minimum is now 31 days and the default is 35, leaving five days beyond the
30-day window. Legacy values such as 7, 14, or 30 are rejected by `config-check` and at
service startup instead of silently serving an incomplete one-month leaderboard. Before
upgrading, set the real `settings.toml` to at least 31; keeping 35 is recommended.

`rollup_1h_days` similarly must exceed longest window, default 400 days leaves ample margin.

### Concurrency and Bastions

`max_concurrency` is the number of simultaneous SSH connections. Want to increase for many machines, but note: if all machines go through same bastion, bastion's `MaxSessions` / `MaxStartups` becomes the bottleneck first, manifesting as random timeouts on some machines. Safe approach: increment gradually (8 → 16), watch `/api/collector/status` for new timeouts.

Validation also requires `max_concurrency * ssh_output_limit_bytes <= 64 MiB` so concurrent
SSH output cannot grow without bound. Parsing retains at most 4,096 process samples per host
and 65,536 per round. On abnormal overflow, GPU/host metrics are kept while that host's process
details are omitted and a warning is stored in collector status.

## slurm.toml (optional Slurm)

Optional Slurm uses a separate `config/slurm.toml` (or the file named by `GPUMON_SLURM_CONFIG`),
copied from [slurm.example.toml](../config/slurm.example.toml). Without the file, or with
`enabled = false`, no Slurm route is registered. The Monitor-side collector validates it on
startup; data flow, push mode and idle tracking are described in the [Slurm guide](SLURM.en.md).

| Top-level key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Restart Web after changing it |
| `db_path` | `data/slurm.db` | Relative paths resolve from `GPUMON_ROOT` |
| `poll_interval_s` | `120` | Pull interval, 30–900 seconds; also the snapshot interval of clusters without `interval_s` |
| `request_timeout_s` | `8` | Pull request timeout, 1–30 seconds |
| `stale_after_s` | `480` | Age after which a snapshot is stale, 60–3600 seconds; at least twice `poll_interval_s` and every `interval_s` |
| `retention_hours` | `24` | How long snapshots are kept, 1–72 hours |
| `ranking_timezone` | `Asia/Shanghai` | Time zone for the weeks and days of the ranking and finished jobs |
| `inbox_host` / `inbox_port` | `127.0.0.1` / `9897` | Push receiver address, loopback only; listens only when a cluster sets `inbox = true` |

Each `[[clusters]]` entry (at most 16):

| Key | Default | Meaning |
| --- | --- | --- |
| `id`, `name` | required | `id` matches the source service or push sender |
| `group_label` | "Hardware group" | Page name for node groups; takes a [localized map](#localized-custom-text) |
| `source_url` + `token_env` / `replay_file` / `inbox = true` + `secret_env` | exactly one | Pull from a source service / read a replay file / receive pushes; the secret behind `secret_env` needs at least 32 bytes |
| `gres_names`, `group_feature_prefix`, `jobs_complete` | `["gpu", "ppu"]`, `""`, `false` | Used when the Monitor normalizes a push cluster; a pulled cluster takes them from its source service |
| `card_memory` | `true` | Set `false` when card telemetry has no memory; the page then shows none |
| `idle_uses_memory` | `true` | Set `false` to judge idle by compute utilization alone |
| `interval_s` | unset | This cluster's snapshot interval (such as its push interval), 30–900 seconds |
| `history_enabled`, `ranking_enabled` | `false` | Finished jobs and ranking; need accounting data |
| `idle_enabled` | `false` | Idle tracking; needs `jobs_complete = true` |
| `[clusters.docs]` / `docs = false` | placeholder page | The four doc links at the page bottom; see [cluster doc links](SLURM.en.md#cluster-doc-links) |

The cluster-side source service has its own
[slurm-source.example.toml](../config/slurm-source.example.toml); the push sender is configured as
described in [contrib/slurm-push](../contrib/slurm-push/README.md).

---

## After Changes

| What changed | What to do |
| --- | --- |
| Add machines / clusters / change display names / change badges | `systemctl restart gpumon-collector` |
| Mark `retired` | `systemctl restart gpumon-collector gpumon-web` |
| Change collection params (interval / timeouts / concurrency) | `systemctl restart gpumon-collector` |
| Change port / listen address / privacy switch | `systemctl restart gpumon-web` |
| Change retention days | Next auto-cleanup takes effect, or `uv run gpumon rollup-once` |
| Only changed files under `web/` | Nothing needed, refresh browser |

Verify changes took effect:

```bash
uv run gpumon config-check                      # Config level
curl -s 127.0.0.1:8848/api/collector/status     # Each host online / GPU count / recent errors
curl -s 127.0.0.1:8848/api/health               # How long ago was last sample
```

See [adaptive probing](ADAPTIVE_PROBING.en.md) for behavior, dependencies, sampling weights and upgrade steps.

## Query performance and diagnostics

For `gpumon web`, set `enable_query_stats = true` in `[web]` and restart Web to register
`GET /api/query-stats`. It is off by default. Keep the route behind authentication and outside
any anonymous summary exception. Remove the setting before returning to an older strict parser.

- `routes` reports count, mean and nearest-rank P95 latency in milliseconds and 5xx counts over
  the last 256 requests per route template. Measurements include queuing, query execution and
  serialization. Static files and the diagnostics endpoint are excluded.
- `caches` reports process-lifetime hits, misses and coalesced requests per bare-metal history
  query type, plus current entries and pending loads. The hit rate includes all three outcomes
  in its denominator. Disabled caches bypass these counters. Identical concurrent reads within
  one time bucket share a result. Only the reader occupies a query slot. Failures are never cached.
  A shared result that takes longer than `query_timeout_s` to arrive returns 503 to the waiting caller.
- Counters are process-local and reset at restart. Reports contain no raw URLs, query parameters,
  usernames, job identifiers or SQL.

On a development machine, run `uv run python scripts/benchmark_queries.py --cards 64 --repeats 20`.
It creates synthetic rollups in a temporary directory, verifies all seven window results and
compares independent reads with a batch, and times a one-month global mean. Choose 8, 64, 128 or 512 cards. The timings measure
local queries only and do not predict production concurrency.
