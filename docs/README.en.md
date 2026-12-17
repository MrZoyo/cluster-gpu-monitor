# Documentation Index

[简体中文](README.md) | English | [Project home](../README.en.md)

The project README explains whether Cluster GPU Monitor fits your environment and gives the
shortest runnable path. This index routes each task to a focused guide instead of one oversized
manual.

## Where to start

[v0.9.1 release notes](RELEASE_0.9.1.md#english) explain how to dismiss reload notices and retry failed views.

[v0.9.0 release notes](RELEASE_0.9.0.md#english) cover Slurm idle-time usage, automatic requeue and upgrade order.

[v0.8.1 release notes](RELEASE_0.8.1.md#english) explain GPU allocation, task or job compute and pool compute.

[v0.8.0 release notes](RELEASE_0.8.0.md#english) cover metric definitions, refresh isolation, query performance and upgrade steps. See also [v0.7.1](RELEASE_0.7.1.md#english) and [v0.7.0](RELEASE_0.7.0.md#english).

| Goal | Start here | What it covers |
| --- | --- | --- |
| Run the project for the first time | [README quick start](../README.en.md#quick-start) | Dependencies, configuration, one collection round, and the Web UI |
| Enable optional PAI monitoring | [PAI guide](PAI.en.md) | Disabled by default, separate configuration, read-only collection and deployment boundaries |
| Enable optional Slurm monitoring | [Slurm guide](SLURM.en.md) | Pull or push from the cluster side, local snapshots, per-card telemetry, idle tracking, and optional accounting |
| Add hosts or tune runtime settings | [Configuration reference](CONFIGURATION.en.md) | Inventory, settings, states, badges, retention, and concurrency |
| Distinguish slow GPU queries from unreachable hosts | [Adaptive probing](ADAPTIVE_PROBING.en.md) | Heartbeats, cooldown, recovery, weights and upgrades |
| Understand the data model | [Architecture and trade-offs](ARCHITECTURE.en.md) | SSH collection, SQLite, rollups, liveness, GPU hours, and security boundaries |
| Generate fictional data or a static site | [Demo guide](DEMO.en.md) | Local demos, GitHub Pages export, and destructive-operation guards |
| Deploy with Python + systemd | [Native deployment guide](DEPLOYMENT.en.md) | Release layout, systemd, Caddy, backups, migration, and troubleshooting |
| Update frontend without restarting Web | [Frontend releases](frontend-releases.en.md) | Prerequisites, pinned assets, atomic activation and rollback |
| Deploy with containers | [Docker Compose guide](DOCKER.en.md) | Non-root image, trust boundaries, SSH mounts, backups, and upgrades |
| Query recent GPU utilization from scripts or agents | [Summary API](API.en.md) | Fields, rate limits, caching, and optional anonymous access |

## Suggested paths

### Try it locally

1. Follow the [README quick start](../README.en.md#quick-start) to create both configuration files.
2. Run `ssh <alias> true` to confirm non-interactive access from the central host.
3. Run `gpumon config-check` and `gpumon collect --once`.
4. Use the [configuration reference](CONFIGURATION.en.md) for field-level questions.

No GPU node is required for evaluation. The [demo guide](DEMO.en.md) creates entirely fictional
data.

### Prepare a production deployment

1. Read the security boundaries in [Architecture and trade-offs](ARCHITECTURE.en.md), especially
   that the Web application has no built-in authentication.
2. Choose either [Python + systemd](DEPLOYMENT.en.md) or [Docker Compose](DOCKER.en.md).
3. Follow that guide for SSH, persistent data, backups, and an authenticating HTTPS entry point.
4. Complete its security checklist and health checks before opening access.

## Documentation boundaries

- `README.md` is the landing page; it does not duplicate the full configuration or runbook.
- `CONFIGURATION.en.md` covers bare-metal configuration; `PAI.en.md` covers optional PAI settings and semantics.
- `ARCHITECTURE.en.md` describes current behavior and deliberate trade-offs, not a roadmap.
- `DEPLOYMENT.en.md` keeps Python + systemd production procedures.
- `DOCKER.en.md` keeps Docker Compose build, runtime, and maintenance procedures.
- `DEMO.en.md` is for fictional data only; real databases should never enter static export.

If documentation and code disagree, treat the current code and example configuration as
authoritative, then open an issue or patch with reproduction steps.
