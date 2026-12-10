"""Fictional Slurm fixtures only. No controller, source service, SSH, or runtime database reads."""
from __future__ import annotations

import math
import random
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
HOUR, DAY = 3600, 86400
SEED = 20261210  # finished jobs are random but repeatable for the same export time
HISTORY_LIMIT = 1000  # what the finished-jobs page asks /history for


def _minute(ts: float) -> int:
    return int(ts) // 60 * 60


class _Ledger:
    """Closed allocations of one demo cluster, placed so that the cluster is never oversold.

    A job that does not fit is moved later a few times and dropped if it still does not fit or would
    end after the newest finished job (jobs still running at snapshot time are not history).
    """

    def __init__(self, capacity: int, partition: str, end: int):
        self.capacity, self.partition, self.end, self.jobs = capacity, partition, end, []

    def _load(self, begin: int, finish: int) -> int:
        return sum(job["allocated_gpus"] or 0 for job in self.jobs if job["started_at"] < finish and job["ended_at"] > begin)

    def add(self, rng, *, user, account, name, gpus, start, hours, state="COMPLETED", partition=None, pin_end=False):
        length = int(hours * HOUR)
        for _ in range(12):
            begin, finish = (_minute(self.end - length), self.end) if pin_end else (_minute(start), _minute(start + length))
            if finish > self.end:
                return
            if not gpus or self._load(begin, finish) + gpus <= self.capacity:
                self.jobs.append({"name": name, "user": user, "account": account, "partition": partition or self.partition,
                                  "qos": "normal", "state": state, "started_at": begin, "ended_at": finish, "allocated_gpus": gpus})
                return
            start += rng.uniform(0.5, 2.5) * HOUR

    def rows(self, first_id: int) -> list[dict]:
        """Newest first, like sacct through the store; IDs grow with the start time."""
        ordered = sorted(self.jobs, key=lambda job: (job["started_at"], job["user"]))
        ids = {id(job): str(first_id + n) for n, job in enumerate(ordered, start=1)}
        return [{"id": ids[id(job)], "allocation_id": f"demo-{ids[id(job)]}", **job, "elapsed_s": job["ended_at"] - job["started_at"]}
                for job in sorted(self.jobs, key=lambda job: (-job["ended_at"], -job["started_at"]))]


def _outcome(rng, weights=(("COMPLETED", 78), ("FAILED", 9), ("TIMEOUT", 5), ("CANCELLED", 8))) -> str:
    pick = rng.uniform(0, sum(weight for _, weight in weights))
    for state, weight in weights:
        pick -= weight
        if pick <= 0:
            return state
    return weights[0][0]


def _ppu_week(rng, ledger: _Ledger, end: int, latest: bool) -> None:
    """One week of a small busy cluster: long runs, a nightly evaluation, two parameter sweeps, short debugging."""
    add, t0 = ledger.add, end - 7 * DAY
    # demo-bob: 16-card runs across days; one starts before the week (cut at the timeline's left edge), one times out.
    add(rng, user="demo-bob", account="demo-train", name="演示 · 策略预训练 v3", gpus=16, start=t0 - 9 * HOUR, hours=21)
    for day, hours, state in ((1.1, 18, "COMPLETED"), (2.3, 20, "TIMEOUT"), (3.6, 14, "COMPLETED"), (5.0, 16, "COMPLETED")):
        add(rng, user="demo-bob", account="demo-train", name="演示 · 策略训练", gpus=16, start=t0 + day * DAY, hours=hours, state=state)
    if latest:
        add(rng, user="demo-bob", account="demo-train", name="演示 · 策略训练", gpus=16, start=0, hours=14, pin_end=True)
    # demo-dave: the same 8-card evaluation every night (same name on different days is not one batch).
    for day in range(7):
        add(rng, user="demo-dave", account="demo-train", name="演示 · 夜间评测", gpus=8, start=t0 + day * DAY + rng.uniform(13, 15) * HOUR,
            hours=rng.uniform(2.5, 4), state="FAILED" if day == 4 else "COMPLETED")
    add(rng, user="demo-dave", account="demo-train", name="演示 · 奖励模型训练", gpus=8, start=t0 + 2.6 * DAY, hours=11)
    for day in (0.4, 1.5, 2.2, 3.9, 4.6, 5.7):
        add(rng, user="demo-alice", account="demo-vision", name=rng.choice(["演示 · 检测模型微调", "演示 · 分割基线", "演示 · 检测模型微调"]),
            gpus=4, start=t0 + day * DAY, hours=rng.uniform(3, 9), state=_outcome(rng))
    # demo-carol: twelve 2-card sweep runs on one day, two at a time; one fails.
    for n in range(12):
        add(rng, user="demo-carol", account="demo-vision", name=f"演示 · 学习率扫描 #{n + 1:02d}", gpus=2,
            start=t0 + 5.25 * DAY + n // 2 * 1.05 * HOUR + n % 2 * 0.3 * HOUR, hours=rng.uniform(0.7, 1.0),
            state="FAILED" if n == 7 else "COMPLETED")
    add(rng, user="demo-carol", account="demo-vision", name="演示 · 数据增强对比", gpus=2, start=t0 + 1.8 * DAY, hours=5, state="CANCELLED")
    add(rng, user="demo-carol", account="demo-vision", name="演示 · 数据增强对比", gpus=2, start=t0 + 2.05 * DAY, hours=6)
    for day, hours, state in ((0.9, 6, "FAILED"), (1.2, 10, "COMPLETED"), (4.1, 12, "COMPLETED")):
        add(rng, user="demo-erin", account="demo-vision", name="演示 · 多模态对齐", gpus=8, start=t0 + day * DAY, hours=hours, state=state)
    for day, state in ((0.7, "COMPLETED"), (2.9, "CANCELLED"), (3.3, "COMPLETED"), (6.0, "COMPLETED")):
        add(rng, user="demo-frank", account="demo-speech", name="演示 · 语音识别训练", gpus=4, start=t0 + day * DAY, hours=rng.uniform(5, 9), state=state)
    for day in (1.4, 1.45, 3.1, 4.8, 4.85):
        add(rng, user="demo-grace", account="demo-speech", name="演示 · 声学模型调试", gpus=2, start=t0 + day * DAY, hours=rng.uniform(0.4, 1.6),
            state=_outcome(rng, (("COMPLETED", 50), ("CANCELLED", 40), ("FAILED", 10))))
    for day in (2.4, 5.5):  # CPU-only preprocessing: in the list, no card-hours
        add(rng, user="demo-grace", account="demo-speech", name="演示 · 数据预处理", gpus=0, start=t0 + day * DAY, hours=3, partition="cpu")
    # demo-heidi: six 1-card benchmarks back to back; one times out.
    for n in range(6):
        add(rng, user="demo-heidi", account="demo-infra", name=f"演示 · 通信基准 #{n + 1}", gpus=1, start=t0 + 3.45 * DAY + n * 0.55 * HOUR,
            hours=0.45, state="TIMEOUT" if n == 4 else "COMPLETED")
    add(rng, user="demo-ivan", account="demo-train", name="演示 · 蒸馏实验", gpus=8, start=t0 + 4.4 * DAY, hours=7, state="TIMEOUT")
    add(rng, user="demo-ivan", account="demo-train", name="演示 · 蒸馏实验", gpus=8, start=t0 + 6.1 * DAY, hours=6)
    add(rng, user="demo-judy", account="demo-vision", name="演示 · 小样本评测", gpus=1, start=t0 + 1.0 * DAY, hours=2)
    add(rng, user="demo-judy", account="demo-vision", name="演示 · 小样本评测", gpus=1, start=t0 + 5.9 * DAY, hours=1.5, state="CANCELLED")
    add(rng, user="demo-ken", account="demo-infra", name="演示 · 驱动回归", gpus=1, start=t0 + 6.7 * DAY, hours=0.6)


def _ppu_history(rng, end: int) -> list[dict]:
    """Two weeks, so that this week's and last week's rankings both have data; well under the /history limit."""
    ledger = _Ledger(64, "ppu", end)
    _ppu_week(rng, ledger, end - 7 * DAY, latest=False)
    _ppu_week(rng, ledger, end, latest=True)
    return ledger.rows(700)


BIG_USERS = [  # user, account, usual card counts, job names, relative frequency
    ("demo-bob", "demo-train", (32, 64), ["演示 · 策略训练", "演示 · 策略预训练 v3"], 6),
    ("demo-dave", "demo-train", (16, 32), ["演示 · 夜间评测", "演示 · 奖励模型训练"], 9),
    ("demo-alice", "demo-vision", (8, 16), ["演示 · 检测模型微调", "演示 · 分割基线"], 12),
    ("demo-erin", "demo-vision", (16, 32), ["演示 · 多模态对齐"], 6),
    ("demo-frank", "demo-speech", (8, 16), ["演示 · 语音识别训练"], 9),
    ("demo-ivan", "demo-train", (16, 32), ["演示 · 蒸馏实验"], 5),
    ("demo-grace", "demo-speech", (2, 4), ["演示 · 声学模型调试"], 14),
    ("demo-mallory", "demo-vision", (8, 8), ["演示 · 视频理解"], 5),
    ("demo-niaj", "demo-train", (4, 8), ["演示 · 长文本微调"], 7),
    ("demo-olivia", "demo-infra", (1, 2), ["演示 · 存储压测"], 8),
    ("demo-peggy", "demo-vision", (4, 4), ["演示 · 图像生成"], 6),
    ("demo-rupert", "demo-speech", (2, 4), ["演示 · 语音合成"], 5),
    ("demo-sybil", "demo-train", (8, 8), ["演示 · 代码模型评测"], 4),
    ("demo-trent", "demo-infra", (1, 1), ["演示 · 驱动回归"], 6),
    ("demo-judy", "demo-vision", (1, 2), ["演示 · 小样本评测"], 4),
    ("demo-ken", "demo-infra", (1, 1), ["演示 · 网络检查"], 3),
    ("demo-heidi", "demo-infra", (1, 1), ["演示 · 通信基准"], 3),
    ("demo-victor", "demo-speech", (2, 2), ["演示 · 降噪实验"], 2),
]


def _big_history(rng, end: int) -> list[dict]:
    """A large busy cluster: two weeks of finished jobs from a dozen users, enough to fill the timeline and the day groups."""
    ledger = _Ledger(512, "big", end)
    for n in range(10):
        ledger.add(rng, user="demo-grace", account="demo-speech", name=f"演示 · 声学参数扫描 #{n + 1:02d}", gpus=2,
                   start=end - 1.6 * DAY + n * 0.4 * HOUR, hours=rng.uniform(0.8, 1.4), state="FAILED" if n == 6 else "COMPLETED")
    for n in range(8):
        ledger.add(rng, user="demo-olivia", account="demo-infra", name=f"演示 · 存储压测 #{n + 1}", gpus=1,
                   start=end - 3.3 * DAY + n * 0.5 * HOUR, hours=0.4, state="CANCELLED" if n == 5 else "COMPLETED")
    ledger.add(rng, user="demo-bob", account="demo-train", name="演示 · 策略训练", gpus=32, start=0, hours=9, pin_end=True)
    # Two allocations without a card count: listed, but the ranking reports them as not counted.
    for n in range(2):
        ledger.add(rng, user="demo-niaj", account="demo-train", name="演示 · 长文本微调", gpus=None, start=end - (0.3 + n * 0.2) * DAY, hours=2)
    for n in range(4):
        ledger.add(rng, user="demo-niaj", account="demo-train", name="演示 · 数据清洗", gpus=0, start=end - (1 + n) * DAY, hours=2.5, partition="cpu")
    weights = [user[4] for user in BIG_USERS]
    while len(ledger.jobs) < 600:
        user, account, (low, high), names, _ = rng.choices(BIG_USERS, weights)[0]
        gpus = rng.choice(sorted({low, high, (low + high) // 2}))
        hours = rng.uniform(0.5, 4) if gpus <= 4 else rng.uniform(3, 16) if gpus <= 16 else rng.uniform(6, 22)
        ledger.add(rng, user=user, account=account, name=rng.choice(names), gpus=gpus,
                   start=end - rng.uniform(0, 13.5) * DAY - hours * HOUR * 0.5, hours=hours, state=_outcome(rng))
    return ledger.rows(2000)


def _big_jobs() -> list[tuple]:
    """Running and queued jobs of the 64-node cluster: whole-rack trainings down to single-card checks."""
    node = lambda n: f"demo-big-{n:02d}"  # noqa: E731
    users = ["demo-alice", "demo-bob", "demo-carol", "demo-dave", "demo-erin", "demo-frank", "demo-grace", "demo-heidi"]
    jobs = []

    def add(name, minutes, places, cpus, util, memory, reason=None):
        serial = 3001 + len(jobs)
        jobs.append((str(serial), f"演示 · {name}", users[serial % len(users)], "demo-train" if serial % 2 else "demo-vision",
                     minutes, places, cpus, util, memory, reason))

    add("大规模预训练", 340, {node(n): range(8) for n in range(1, 9)}, 512, 93, 0.85)
    add("多机微调", 210, {node(n): range(8) for n in range(9, 13)}, 256, 78, 0.7)
    add("世界模型训练", 150, {node(n): range(8) for n in (13, 14)}, 128, 88, 0.8)
    for i, n in enumerate(range(15, 21)):
        add(f"策略训练 {i + 1}", 60 + 25 * i, {node(n): range(8)}, 64, 55 + 7 * i, 0.5 + 0.05 * i)
    for i, (n, start) in enumerate([(21, 0), (21, 4), (22, 0), (22, 4)]):
        add(f"视觉微调 {i + 1}", 45 + 30 * i, {node(n): range(start, start + 4)}, 32, 35 + 12 * i, 0.4 + 0.1 * i)
    for i in range(4):
        add(f"模型评估 {i + 1}", 20 + 15 * i, {node(23): range(2 * i, 2 * i + 2)}, 16, 25 + 15 * i, 0.3 + 0.1 * i)
    for i in range(4):
        add(f"推理验证 {i + 1}", 15 + 10 * i, {node(24): range(i, i + 1)}, 8, 40 + 10 * i, 0.5)
    add("交互调试（未使用）", 95, {node(25): range(8)}, 32, 0, 0)
    add("笔记本（未使用）", 70, {node(26): range(2)}, 8, 0, 0)
    add("数据预处理", 120, {"demo-bigcpu-01": range(0)}, 32, 0, 0)
    add("日志归档", 40, {"demo-bigcpu-01": range(0)}, 16, 0, 0)
    add("等待资源的大作业", None, {"": range(64)}, 512, 0, 0, "Resources")
    add("等待资源", None, {"": range(32)}, 256, 0, 0, "Resources")
    add("等待优先级", None, {"": range(8)}, 64, 0, 0, "Priority")
    add("等待优先级", None, {"": range(8)}, 64, 0, 0, "Priority")
    add("等待依赖作业", None, {"": range(4)}, 32, 0, 0, "Dependency")
    add("等待优先级", None, {"": range(2)}, 16, 0, 0, "Priority")
    add("等待优先级", None, {"": range(1)}, 8, 0, 0, "Priority")
    add("纯 CPU 排队", None, {"": range(0)}, 16, 0, 0, "Priority")
    return jobs


# Jobs: id, name, user, account, minutes since start (None = still queued), {node: card indices},
# CPUs, mean compute %, share of card memory in use, queue reason.
# demo-ppu has hardware groups and every optional feature. demo-nvidia is a plain cluster without
# groups, accounting, idle notices or documentation links, so both shapes of the page stay covered.
# demo-big has 64 nodes in eight racks: the compact heatmap and two weeks of finished jobs.
# It is shaped like a push-mode cluster: its card telemetry has no memory figures (idle is judged by
# compute utilization alone), and the sender left out low-priority queued jobs past its row limit,
# sending the queue's true running and pending totals instead.
# Documentation links come from the cluster settings' defaults (the bundled placeholder page).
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
        "history": _ppu_history,
    },
    {
        "settings": {"id": "demo-nvidia", "name": "演示 NVIDIA 集群", "docs": False},
        "partition": "gpu", "model": "Demo GPU 48G", "memory_mib": 48 * 1024, "cards": 4, "cpus": 64,
        "nodes": [(f"demo-gpu-{n:02d}", None) for n in range(1, 4)],
        "jobs": [
            ("2001", "演示 · 语音模型训练", "demo-frank", "demo-speech", 200, {"demo-gpu-01": range(4)}, 32, 74, 0.7, None),
            ("2002", "演示 · 推理压测", "demo-grace", "demo-speech", 40, {"demo-gpu-02": range(2)}, 16, 45, 0.4, None),
            ("2003", "演示 · 等待资源", "demo-frank", "demo-speech", None, {"": range(8)}, 64, 0, 0, "Resources"),
        ],
    },
    {
        "settings": {"id": "demo-big", "name": "演示大集群（64 节点）", "group_label": {"zh": "机柜", "en": "Rack"},
                     "history_enabled": True, "ranking_enabled": True, "idle_enabled": True,
                     "card_memory": False, "idle_uses_memory": False},
        "partition": "big", "model": "Demo PPU 96G", "memory_mib": None, "cards": 8, "cpus": 256,
        "omitted_pending": 146,  # queued CPU-only array tasks the sender did not list
        "nodes": [(f"demo-big-{n:02d}", f"rack-{'abcdefgh'[(n - 1) // 8]}") for n in range(1, 65)],
        "cpu_node": "demo-bigcpu-01", "drained": "demo-big-64", "missing": ("demo-big-40", 7),
        "jobs": _big_jobs(), "history": _big_history,
    },
]


def ram(cpus: int) -> int:
    return cpus * JOB_MIB_PER_CPU


def _snapshot(spec: dict, ts: int, now: int, finished: list[dict]) -> Snapshot:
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
            # A cluster without card memory (memory_mib None) reports compute utilization only.
            used = None if missing or spec["memory_mib"] is None else round(spec["memory_mib"] * share)
            cards.append({"index": index, "model": spec["model"], "sampled_at": ts, "memory_total_mib": spec["memory_mib"],
                          "compute_pct": None if missing else round(max(0, min(100, util + wave)), 1),
                          "memory_used_mib": used})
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
    # The first snapshot reports every allocation that had closed by then, later ones only what closed since.
    first = ts == now - TREND_HOURS * 3600
    recent = [job for job in finished if job["ended_at"] <= ts and (first or job["ended_at"] > ts - STEP)]
    sources = {key: {"state": "ok", "at": ts}
               for key in ["nodes", "jobs", "partitions", "telemetry", *(["accounting"] if "history" in spec else [])]}
    if omitted := spec.get("omitted_pending"):
        # As a push sender does past max_job_rows: the rows left out, and the whole queue's totals.
        sources["jobs"].update(omitted=omitted, running=sum(job["state"] == "RUNNING" for job in jobs),
                               pending=sum(job["state"] == "PENDING" for job in jobs) + omitted)
    return Snapshot.model_validate({
        "version": 1, "cluster_id": spec["settings"]["id"], "collected_at": ts, "jobs_complete": True,
        "sources": sources,
        "nodes": nodes, "jobs": jobs, "partitions": partitions, "finished": recent,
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
            # The newest closed allocation ended a few minutes before the snapshot.
            finished = spec["history"](random.Random(SEED), _minute(now - 14 * 60)) if "history" in spec else []
            for ts in range(now - TREND_HOURS * 3600, now + 1, STEP):
                store.ingest(_snapshot(spec, ts, now, finished), cluster, cfg)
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
                rows = store.finished(cluster.id, now - ACCOUNTING_RETENTION_S, HISTORY_LIMIT + 1, until=now, terminal_only=True)
                # Same shape as the API: the reporting timezone comes from the ranking setting.
                out[f"slurm_history.{cluster.id}.json"] = {
                    "jobs": [row for row, _ in rows[:HISTORY_LIMIT]], "truncated": len(rows) > HISTORY_LIMIT,
                    "state": accounting_state(store, cluster.id, now, cfg.stale_after_s), "timezone": cfg.ranking_timezone}
            if cluster.ranking_enabled:
                for window in ("week", "last_week"):
                    out[f"slurm_ranking.{cluster.id}.{window}.json"] = _ranking(store, cluster, cfg, now, window)
        store.close()
    return out
