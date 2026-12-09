"""Fictional Slurm fixtures only. No controller, source service, SSH, or runtime database reads."""
from __future__ import annotations

import math
import tempfile
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from gpumon.slurm.accounting import usage_ranking
from gpumon.slurm.api import accounting_state
from gpumon.slurm.config import ClusterSettings, SlurmSettings
from gpumon.slurm.model import Snapshot
from gpumon.slurm.store import ACCOUNTING_RETENTION_S, MAX_RANKING_ROWS, SlurmStore
from gpumon.slurm.view import overview

STEP = 120
JOB_MIB_PER_CPU = 4 * 1024   # host memory a demo job asks for with each CPU
NODE_MIB_PER_CPU = 8 * 1024  # host memory a demo node has for each CPU
TREND_HOURS = 6  # the overview chart asks for six hours
CARD_HOURS = 1   # per-card charts ask for one

# Jobs: id, name, user, account, minutes since start (None = still queued), {node: card indices},
# CPUs, mean compute %, share of card memory in use, queue reason.
# demo-ppu has hardware groups and every optional feature. demo-nvidia is a plain cluster without
# groups, accounting or idle notices, so both shapes of the page stay covered.
CLUSTERS = [
    {
        "settings": {"id": "demo-ppu", "name": "演示 PPU 集群", "group_label": {"zh": "机柜", "en": "Rack"},
                     "history_enabled": True, "ranking_enabled": True, "idle_enabled": True},
        "partition": "ppu", "model": "Demo PPU 96G", "memory_mib": 96 * 1024, "cards": 8, "cpus": 128,
        "nodes": [(f"demo-ppu-{n:02d}", "rack-a" if n <= 4 else "rack-b") for n in range(1, 9)],
        "cpu_node": "demo-cpu-01", "drained": "demo-ppu-08", "missing": ("demo-ppu-04", 7),
        "jobs": [
            ("1001", "演示 · 策略训练", "demo-bob", "demo-train", 300, {"demo-ppu-01": range(8), "demo-ppu-02": range(8)}, 64, 82, 0.8, None),
            ("1002", "演示 · 视觉微调", "demo-alice", "demo-vision", 120, {"demo-ppu-03": range(4)}, 32, 56, 0.6, None),
            ("1003", "演示 · 交互调试（未使用）", "demo-carol", "demo-vision", 50, {"demo-ppu-03": range(4, 6)}, 8, 0, 0, None),
            ("1004", "演示 · 模型评估", "demo-dave", "demo-train", 30, {"demo-ppu-04": range(8)}, 32, 38, 0.5, None),
            ("1005", "演示 · 等待资源", "demo-bob", "demo-train", None, {"": range(32)}, 128, 0, 0, "Resources"),
            ("1006", "演示 · 等待优先级", "demo-erin", "demo-vision", None, {"": range(8)}, 32, 0, 0, "Priority"),
            ("1007", "演示 · 数据预处理", "demo-erin", "demo-vision", 90, {"demo-cpu-01": range(0)}, 48, 0, 0, None),
        ],
        # Closed allocations: id, user, account, hours before now when it ended, hours it ran, cards, state.
        "finished": [
            ("0981", "demo-bob", "demo-train", 2, 9, 16, "COMPLETED"), ("0975", "demo-alice", "demo-vision", 5, 4, 4, "COMPLETED"),
            ("0968", "demo-carol", "demo-vision", 20, 2, 2, "CANCELLED"), ("0960", "demo-dave", "demo-train", 30, 12, 8, "COMPLETED"),
            ("0951", "demo-bob", "demo-train", 52, 20, 16, "TIMEOUT"), ("0940", "demo-erin", "demo-vision", 80, 6, 8, "FAILED"),
            ("0933", "demo-alice", "demo-vision", 130, 10, 4, "COMPLETED"), ("0921", "demo-dave", "demo-train", 170, 15, 8, "COMPLETED"),
        ],
    },
    {
        "settings": {"id": "demo-nvidia", "name": "演示 NVIDIA 集群"},
        "partition": "gpu", "model": "Demo GPU 48G", "memory_mib": 48 * 1024, "cards": 4, "cpus": 64,
        "nodes": [(f"demo-gpu-{n:02d}", None) for n in range(1, 4)],
        "jobs": [
            ("2001", "演示 · 语音模型训练", "demo-frank", "demo-speech", 200, {"demo-gpu-01": range(4)}, 32, 74, 0.7, None),
            ("2002", "演示 · 推理压测", "demo-grace", "demo-speech", 40, {"demo-gpu-02": range(2)}, 16, 45, 0.4, None),
            ("2003", "演示 · 等待资源", "demo-frank", "demo-speech", None, {"": range(8)}, 64, 0, 0, "Resources"),
        ],
        "finished": [],
    },
]


def ram(cpus: int) -> int:
    return cpus * JOB_MIB_PER_CPU


def _snapshot(spec: dict, ts: int, now: int) -> Snapshot:
    owners, cpus, jobs = {}, {}, []
    for job_id, name, user, account, minutes, places, job_cpus, util, memory, reason in spec["jobs"]:
        started = None if minutes is None else now - minutes * 60
        submitted = now - TREND_HOURS * 3600 if started is None else started - 600
        if ts < submitted:
            continue
        running = started is not None and ts >= started
        cards = sum(len(indices) for indices in places.values())
        nodes = [node for node in places if node] if running else []
        for node in nodes:
            cpus[node] = cpus.get(node, 0) + job_cpus // len(nodes)
            for index in places[node]:
                owners[node, index] = (util, memory)
        jobs.append({
            "id": job_id, "name": name, "user": user, "account": account, "qos": "normal",
            "partition": "cpu" if spec.get("cpu_node") in places else spec["partition"],
            "state": "RUNNING" if running else "PENDING", "reason": None if running else reason or "Priority",
            "requested_gpus": cards, "allocated_gpus": cards if running else None,
            "requested_cpus": job_cpus, "allocated_cpus": job_cpus if running else None,
            "requested_memory_mib": ram(job_cpus), "allocated_memory_mib": ram(job_cpus) if running else None,
            "nodes": nodes, "submitted_at": submitted, "started_at": started if running else None,
            "assigned_cards": [{"node": node, "index": index} for node in nodes for index in places[node]],
        })
    nodes = []
    for name, group in spec["nodes"]:
        cards = []
        for index in range(spec["cards"]):
            util, memory = owners.get((name, index), (0, 0))
            wave = 9 * math.sin(ts / 700 + index * 1.3 + len(name)) if util else 0
            missing = (name, index) == spec.get("missing")
            # 同一作业的各卡显存略有差别，曲线不会完全重合。
            share = min(1, memory * (0.9 + (index * 7 + len(name)) % 6 * 0.03) + 0.01 * math.sin(ts / 2400 + index)) if memory else 0
            cards.append({"index": index, "model": spec["model"], "sampled_at": ts, "memory_total_mib": spec["memory_mib"],
                          "compute_pct": None if missing else round(max(0, min(100, util + wave)), 1),
                          "memory_used_mib": None if missing else round(spec["memory_mib"] * share)})
        allocated = sum((name, index) in owners for index in range(spec["cards"]))
        drained = name == spec.get("drained")
        nodes.append({"name": name, "group": group, "partitions": [spec["partition"]],
                      "state": "IDLE+DRAIN" if drained else "ALLOCATED" if allocated == spec["cards"] else "MIXED" if allocated else "IDLE",
                      "reason": "演示：计划维护" if drained else None, "total_gpus": spec["cards"], "allocated_gpus": allocated,
                      "total_cpus": spec["cpus"], "allocated_cpus": cpus.get(name, 0),
                      "total_memory_mib": spec["cpus"] * NODE_MIB_PER_CPU, "allocated_memory_mib": ram(cpus.get(name, 0)),
                      "cards": cards})
    partitions = [{"name": spec["partition"], "state": "UP", "nodes": [name for name, _ in spec["nodes"]]}]
    if cpu_node := spec.get("cpu_node"):
        used = cpus.get(cpu_node, 0)
        nodes.append({"name": cpu_node, "state": "MIXED" if used else "IDLE", "partitions": ["cpu"],
                      "total_gpus": 0, "allocated_gpus": 0, "total_cpus": 64, "allocated_cpus": used,
                      "total_memory_mib": 64 * NODE_MIB_PER_CPU, "allocated_memory_mib": ram(used), "cards": []})
        partitions.append({"name": "cpu", "state": "UP", "nodes": [cpu_node]})
    finished = [{
        "id": job_id, "allocation_id": f"demo-{job_id}", "name": f"演示 · 历史作业 {job_id}", "user": user, "account": account,
        "partition": spec["partition"], "qos": "normal", "state": state, "started_at": now - (ended + hours) * 3600,
        "ended_at": now - ended * 3600, "elapsed_s": hours * 3600, "allocated_gpus": cards,
    } for job_id, user, account, ended, hours, cards, state in spec["finished"] if now - ended * 3600 <= ts]
    sources = ["nodes", "jobs", "partitions", "telemetry", *(["accounting"] if spec["finished"] else [])]
    return Snapshot.model_validate({
        "version": 1, "cluster_id": spec["settings"]["id"], "collected_at": ts, "jobs_complete": True,
        "sources": {key: {"state": "ok", "at": ts} for key in sources},
        "nodes": nodes, "jobs": jobs, "partitions": partitions, "finished": finished,
    })


def _ranking(store: SlurmStore, cluster: ClusterSettings, cfg: SlurmSettings, now: int, window: str) -> dict:
    local = datetime.fromtimestamp(now, ZoneInfo(cfg.ranking_timezone))
    monday = (local - timedelta(days=local.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
    since = monday - timedelta(days=7) if window == "last_week" else monday
    until = monday if window == "last_week" else local
    rows = store.finished(cluster.id, int(since.timestamp()), MAX_RANKING_ROWS + 1, until=now)
    result = usage_ranking([row for row, conflict in rows if not conflict],
                           since=int(since.timestamp()), until=int(until.timestamp()))
    result["conflicts"] = sum(conflict for _, conflict in rows)
    result.update(window=window, timezone=cfg.ranking_timezone, completed_only=True,
                  state=accounting_state(store, cluster.id, now, cfg.stale_after_s))
    return result


def fixtures(now: int) -> dict:
    """Return the JSON each Slurm endpoint would serve, keyed by the static demo's file names."""
    now = int(now) // STEP * STEP
    out = {}
    with tempfile.TemporaryDirectory(prefix="gpumon-slurm-demo-") as tmp:
        # The source is never read: snapshots below go straight into a throwaway store.
        cfg = SlurmSettings(enabled=True, db_path=Path(tmp) / "synthetic.db", poll_interval_s=STEP, clusters=[
            ClusterSettings(replay_file=Path(tmp) / "unused.json", **spec["settings"]) for spec in CLUSTERS])
        store = SlurmStore(cfg.db_path)
        store.init()
        out["slurm_status.json"] = {"enabled": True, "poll_interval_s": cfg.poll_interval_s,
                                    "clusters": [{"id": cluster.id, "name": cluster.name} for cluster in cfg.clusters]}
        for spec, cluster in zip(CLUSTERS, cfg.clusters):
            for ts in range(now - TREND_HOURS * 3600, now + 1, STEP):
                store.ingest(_snapshot(spec, ts, now), cluster, cfg)
            snapshot, failed, idle = store.latest(cluster.id)
            view = overview(cluster, snapshot, failed, idle, now, cfg.stale_after_s)
            shape = {"truncated": False, "interval_s": cfg.poll_interval_s}
            since = now - CARD_HOURS * 3600
            out[f"slurm_overview.{cluster.id}.json"] = view
            out[f"slurm_series.{cluster.id}.json"] = {**store.series(cluster.id, now - TREND_HOURS * 3600), **shape}
            # Per-card curves are bundled per node; the static shim picks the node and card it was asked for.
            out[f"slurm_cards.{cluster.id}.json"] = {**shape, "points": {
                node["name"]: store.series(cluster.id, since, node=node["name"])["points"]
                for node in view["nodes"] if node["cards"]}}
            for job in view["jobs"]:
                if job["assigned_cards"]:
                    out[f"slurm_job.{cluster.id}.{job['id']}.json"] = {**shape, "points": {
                        node: store.series(cluster.id, since, node=node, job=job["id"], job_start=job["started_at"])["points"]
                        for node in job["nodes"]}}
            if cluster.history_enabled:
                rows = store.finished(cluster.id, now - ACCOUNTING_RETENTION_S, 201, until=now, terminal_only=True)
                out[f"slurm_history.{cluster.id}.json"] = {
                    "jobs": [row for row, _ in rows[:200]], "truncated": len(rows) > 200,
                    "state": accounting_state(store, cluster.id, now, cfg.stale_after_s)}
            if cluster.ranking_enabled:
                for window in ("week", "last_week"):
                    out[f"slurm_ranking.{cluster.id}.{window}.json"] = _ranking(store, cluster, cfg, now, window)
    return out
