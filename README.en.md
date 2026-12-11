# Cluster GPU Monitor

[简体中文](README.md) | English

<p align="center">
  <a href="https://github.com/MrZoyo/cluster-gpu-monitor/releases/tag/v0.7.1">
    <img src="docs/assets/badges/release.svg" alt="Current release: Cluster GPU Monitor v0.7.1">
  </a>
</p>

<p align="center">
  <a href="https://github.com/MrZoyo/cluster-gpu-monitor/actions/workflows/test.yml">
    <img src="docs/assets/badges/ci.svg" alt="GitHub Actions workflows">
  </a>
  <a href="https://www.python.org/">
    <img src="docs/assets/badges/python.svg" alt="Python 3.12 or newer">
  </a>
  <a href="LICENSE">
    <img src="docs/assets/badges/license.svg" alt="MIT License">
  </a>
</p>

Monitor NVIDIA and AMD GPU servers from one central host over SSH. Cluster GPU Monitor stores
long-term utilization, per-user GPU hours, and idle-but-occupied cards in SQLite. Target nodes
need no agent, scheduler, or root access.

Optionally monitor Alibaba Cloud PAI quotas, nodes, DSW/DLC workloads, and user usage, or a Slurm
cluster's nodes, job queue, and per-card heatmap. Each resource type keeps separate accounting. Both
modules are disabled by default, and installations without them retain the bare-metal UI and setup.
Slurm data comes either from a read-only source service on the cluster side that the Monitor pulls,
or from a standard-library script on a cluster host that pushes it; compute nodes run no resident
program either way.

[Live demo](https://mrzoyo.github.io/cluster-gpu-monitor/) ·
[Documentation](docs/README.en.md) ·
[Configuration](docs/CONFIGURATION.en.md) ·
[Native deployment](docs/DEPLOYMENT.en.md) ·
[Docker Compose](docs/DOCKER.en.md)

v0.7.1 fixes the Slurm finished-jobs timeline, adds "Cluster utilization" to the Slurm overview header and separates crowded columns in the PAI tables; it changes pages only. v0.7.0 brought a new look (figures set in IBM Plex Mono) and optional Slurm monitoring: the Monitor pulls snapshots from a source service on the cluster side or receives data pushed from a cluster host.
See the [v0.7.1 release notes](docs/RELEASE_0.7.1.md#english), the [v0.7.0 release notes](docs/RELEASE_0.7.0.md#english) and the [Slurm guide](docs/SLURM.en.md).

## Why use it

Agentless dashboards show current processes but usually discard history. Prometheus / DCGM
stacks retain history but install components on every node. HPC accounting systems usually
depend on a scheduler. Cluster GPU Monitor fills the gap: **agentless collection, long-term
history, and username attribution in one small service.**

| Approach | Agentless | Long-term history | User attribution | Scheduler required |
| --- | :---: | :---: | :---: | :---: |
| Multi-host live dashboard | yes | no | yes | no |
| DCGM + Prometheus | no | yes | limited | no |
| HPC job accounting | no | yes | yes | yes |
| **Cluster GPU Monitor** | **yes** | **yes** | **yes** | **no** |

It fits teams with a handful to a few dozen self-managed GPU servers, no shared scheduler, and
a need for historical capacity data. Use a full telemetry and scheduling stack for thousand-node
fleets, second-level alerts, quotas, or billing.

## Highlights

- **Long-term utilization:** rolling averages from 12 hours to 1 month, with overview, cluster,
  host, and single-GPU drill-down.
- **Per-user GPU hours:** aggregate operating-system usernames across machines and break usage
  down by capacity domain, cluster, and host.
- **Idle-but-occupied detection:** flag GPUs that hold VRAM while recent utilization stays below 5%.
- **Multi-cluster topology:** model capacity domain → cluster → host, with localized badges and
  notes, planned capacity, and soft retirement.
- **NVIDIA and AMD:** auto-detect `nvidia-smi`, `amd-smi`, or `rocm-smi`; set `vendor` in the
  inventory for known hosts to skip the extra per-round detection.
- **Optional PAI monitoring:** read cloud APIs into a separate SQLite snapshot for quotas, GPUs, workload charts, and weekly feature/user audits of occupied GPU time, compute efficiency and borrowing within owned capacity (configurable weekly rollover); disabled by default.
- **Optional Slurm monitoring:** the Monitor pulls snapshots from a read-only service on the cluster side or receives signed pushes from a cluster host; pages show the node heatmap, jobs and queue (CPU-only jobs in the same list), the allocation trend, idle notices, finished jobs and a card-hour ranking. Compute nodes run no resident program; disabled by default.
- **Page recovery guidance:** loading failures and incompatible responses show the force-reload shortcut for the operating system.
- **Small self-hosted stack:** SQLite, FastAPI, vanilla JavaScript, and bundled ECharts; no frontend
  build step.

The recent-utilization summary API is enabled by default for scripts and agents. Set
`[web] enable_gpu_summary = false` to disable it. See the [API guide](docs/API.en.md)
for fields, anonymous access, and client examples.

## Quick start

The central host needs Python 3.12+, [uv](https://docs.astral.sh/uv/), and the system `ssh`
client. Target nodes need `bash`, `ps`, coreutils, and the vendor SMI tool.

```bash
git clone https://github.com/MrZoyo/cluster-gpu-monitor.git
cd cluster-gpu-monitor
uv sync

cp config/inventory.example.yaml config/inventory.yaml
cp config/settings.example.toml config/settings.toml
$EDITOR config/inventory.yaml

SSH_ALIAS=my-a-1                  # replace with one ssh_alias from the inventory
ssh "$SSH_ALIAS" true             # confirm non-interactive login
uv run gpumon config-check        # validate topology, expected GPUs, and runtime settings
uv run gpumon initdb
uv run gpumon collect --once      # test one collection round
uv run gpumon web                 # http://127.0.0.1:8848/
```

Every `ssh_alias` in `inventory.yaml` must match an entry in the central host's
`~/.ssh/config`. Keep bastions, ports, keys, and host-key policy in SSH configuration;
the collector calls the system `ssh` client and preserves those settings.

To view the dashboard from another machine, create a tunnel:

```bash
ssh -N -L 8848:127.0.0.1:8848 <monitor-host>
```

Then open `http://127.0.0.1:8848/`. See the [native deployment guide](docs/DEPLOYMENT.en.md) for
systemd, backups, and HTTPS, or the [Docker Compose guide](docs/DOCKER.en.md) for containers.

## Enable PAI (optional)

Follow the [PAI guide](docs/PAI.en.md) to configure a separate CLI identity, `config/pai.toml`,
and collector process. Web reads snapshots without cloud credentials. Ordinary installations
need no PAI configuration and expose neither PAI navigation nor `/api/pai/*` routes.
The PAI data in the [live demo](https://mrzoyo.github.io/cluster-gpu-monitor/) is entirely fictional.

## Enable Slurm (optional)

Data arrives one of two ways; pick the one the cluster's network allows. See the
[Slurm guide](docs/SLURM.en.md) for details:

- **Pull:** run the read-only source service on the cluster side; the Monitor-side collector fetches
  its snapshot on a timer. Use it when the Monitor can reach into the cluster.
- **Push:** a cluster host runs the single-file script in [contrib/slurm-push](contrib/slurm-push/README.md)
  (Python 3.6 or later, standard library only), which signs trimmed Slurm output and POSTs it to the
  Monitor on a timer. The Monitor-side collector receives it on a loopback port behind a reverse proxy
  that forwards only `POST /ingest/slurm/*`. Use it when the cluster can only connect outward and
  cannot run the source service.

Both need `config/slurm.toml` and a long-running Monitor-side collector. Web reads the local
snapshot and never queries Slurm on a page refresh. Ordinary installations need no Slurm
configuration and expose neither Slurm navigation nor `/api/slurm/*` routes.

## Two deployment paths

| Path | Best for | Guide |
| --- | --- | --- |
| Python + systemd | Small hosts, full systemd hardening, and atomic release rollback | [Native deployment](docs/DEPLOYMENT.en.md) |
| Docker Compose | Quick installation, environment isolation, and existing container operations | [Docker Compose deployment](docs/DOCKER.en.md) |

Both paths use the same inventory, settings, and SQLite data model. Containers still collect
remote GPUs over SSH and need no NVIDIA Container Toolkit. Stop the old collector before switching
paths; two collectors must never write the same database.

## How it works

```text
GPU nodes (no agent installed)
    ↑  ssh <alias> bash -s
Collector: GPU / processes / CPU / RAM / load
    ↓
SQLite: raw samples → 5-minute rollups → 1-hour rollups
    ↓
FastAPI /api/* → vanilla HTML + JavaScript + bundled ECharts
```

- The remote script runs from stdin; only a private query lock is retained, never scripts or telemetry.
- Host heartbeats remain independent of GPU queries; slow queries trigger per-host cooldown. See [adaptive probing](docs/ADAPTIVE_PROBING.en.md).
- Raw samples support username attribution; two rollup tiers keep long-window queries small.
- GPU cards separate recent activity from the selected window's average, which avoids treating
  training-step oscillation as meaningful capacity change.
- The Web process can use a separate account with read-only SQLite access and no SSH key access.

See [Architecture and trade-offs](docs/ARCHITECTURE.en.md) for query windows, data lifecycle,
metric semantics, and security boundaries.

## Minimal configuration

```yaml
version: 1

clusters:
  - key: training
    name: "Training cluster"
    hosts:
      - key: node-1
        ssh_alias: gpu-node-1
        display_name: "GPU Node 1"
        gpu_count: 8
```

`key` anchors history and should remain stable after deployment. When addresses, ports, or
bastions change, update `ssh_alias` and `~/.ssh/config` instead. See the
[configuration reference](docs/CONFIGURATION.en.md) for every field, badges, AMD, retention,
concurrency, and query limits.

## Production and security

`gpumon web` has **no built-in authentication** and listens on `127.0.0.1` by default. Put it
behind an authenticating HTTPS reverse proxy before sharing it with a team. The repository
includes native systemd/Caddy deployment and Docker Compose deployment.

For production:

- Isolate collector / backup permissions from Web; Web needs no SSH key or database write access.
- Keep real `inventory.yaml`, `settings.toml`, password hashes, DNS tokens, and private keys on the
  deployment host.
- Use immutable releases or images with separate configuration and data directories, plus a
  previous version for rollback.
- Use the built-in online SQLite backup instead of copying a live WAL database.

Choose the [native deployment guide](docs/DEPLOYMENT.en.md) or
[Docker Compose guide](docs/DOCKER.en.md) for installation, HTTPS, operations, troubleshooting,
and rollback.

## Documentation

| Goal | English | 简体中文 |
| --- | --- | --- |
| Choose a guide | [Documentation index](docs/README.en.md) | [文档目录](docs/README.md) |
| Use PAI monitoring | [PAI guide](docs/PAI.en.md) | [PAI 指南](docs/PAI.md) |
| Use Slurm monitoring | [Slurm guide](docs/SLURM.en.md) | [Slurm 指南](docs/SLURM.md) |
| Read about this release | [Release notes](docs/RELEASE_0.7.1.md#english) | [v0.7.1 发布说明](docs/RELEASE_0.7.1.md) |
| Configure hosts and runtime | [Configuration reference](docs/CONFIGURATION.en.md) | [配置参考](docs/CONFIGURATION.md) |
| Understand collection and metrics | [Architecture and trade-offs](docs/ARCHITECTURE.en.md) | [架构与设计取舍](docs/ARCHITECTURE.md) |
| Generate or publish demo data | [Demo guide](docs/DEMO.en.md) | [Demo 指南](docs/DEMO.md) |
| Native deployment, operations, and troubleshooting | [Deployment guide](docs/DEPLOYMENT.en.md) | [部署指南](docs/DEPLOYMENT.md) |
| Docker Compose deployment | [Docker guide](docs/DOCKER.en.md) | [Docker 指南](docs/DOCKER.md) |

## Limits

- Bare-metal attribution uses operating-system usernames; PAI uses RAM owners/submitters.
  Identities and usage are not merged, and observed GPU hours are not billing records.
- The NVIDIA path runs in production. The AMD parser has synthetic fixtures but still needs
  validation on real AMD hardware.
- The Slurm module targets Slurm 26.05 and reads per-card metrics from NVIDIA and PPU cards. Node,
  partition and accounting parsing has been checked against output from one real Slurm 26.05
  cluster, and push mode (with a PPU per-card digest) runs on one real Slurm 26.05 cluster. The
  pull-mode source service, its card telemetry over SSH and the NVIDIA adapter are tested against
  constructed samples only. Jobs are
  attributed by Slurm username and are not merged with bare-metal or PAI usage.
- SQLite suits small and medium self-managed fleets, not thousand-node high-frequency telemetry.
- The project has no built-in login, authorization system, or alerting engine. Network controls and
  the reverse proxy provide access control.

## Development

```bash
uv sync --extra dev
uv run pytest -q
python3 scripts/check_added_secrets.py --self-test
python3 scripts/check_added_secrets.py --staged
```

Backend code lives in `src/gpumon/`; the frontend lives in `web/`. When filing an issue or patch,
include the GPU vendor, SMI version, reproduction command, and sanitized output. Never submit real
topology, usernames, credentials, or databases.

## License

[MIT](LICENSE)
