"""Indexed lookups for the latest samples, smoothing and collector state."""
from __future__ import annotations

from dataclasses import dataclass
import sqlite3
import time

from ..health import host_health


@dataclass
class LiveSnapshot:
    as_of: int
    topology: list[dict]
    recent: dict[int, float]
    statuses: dict[str, dict]
    samples: dict | None = None
    sample_times: dict[int, int] | None = None


def get_topology(conn: sqlite3.Connection) -> list[dict]:
    clusters = conn.execute(
        "SELECT id,key,name,sort_order FROM cluster ORDER BY sort_order,id").fetchall()
    hosts = conn.execute(
        "SELECT id,cluster_id,key,ssh_alias,display_name,gpu_count,sort_order "
        "FROM host ORDER BY sort_order,id").fetchall()
    gpus = conn.execute(
        "SELECT id,host_id,gpu_index,uuid,name,mem_total_mib FROM gpu_card "
        "ORDER BY host_id,gpu_index").fetchall()
    gpus_by_host: dict[int, list] = {}
    for g in gpus:
        gpus_by_host.setdefault(g["host_id"], []).append(dict(g))
    hosts_by_cluster: dict[int, list] = {}
    for h in hosts:
        d = dict(h)
        d["gpus"] = gpus_by_host.get(h["id"], [])
        hosts_by_cluster.setdefault(h["cluster_id"], []).append(d)
    out = []
    for c in clusters:
        d = dict(c)
        d["hosts"] = hosts_by_cluster.get(c["id"], [])
        out.append(d)
    return out


def get_snapshot(conn: sqlite3.Connection) -> dict:
    """每卡最近一条 sample_gpu + 每机最近 sample_host + 每卡当前进程。

    实现要点 —— 别改回 `GROUP BY` 写法：事实表是 WITHOUT ROWID、主键
    `(gpu_id, ts)` / `(host_id, ts)`，所以「某实体的最后一条」用
    `WHERE id=? ORDER BY ts DESC LIMIT 1` 直接走主键**尾部 seek**，O(log N)。

    早期版本写成 `JOIN (SELECT id, MAX(ts) ... GROUP BY id)`，那是**全表扫 +
    临时 B-tree**，代价随库大小线性增长：610MB 库（sample_gpu 5.3M 行、
    sample_proc 3.9M 行）上单这一条要 18 秒，三条合计约 30 秒，而 /api/overview
    每次刷新都调本函数 → 网页整体 50s+ 打不开。实体只有几十个（卡 72、机 9），
    逐个 seek 总耗时约 35ms，比一次全表扫快三个数量级。
    """
    gpu_ids = [r[0] for r in conn.execute("SELECT id FROM gpu_card")]
    host_ids = [r[0] for r in conn.execute("SELECT id FROM host")]

    gpus: dict[int, dict] = {}
    for gid in gpu_ids:
        row = conn.execute(
            "SELECT gpu_id, ts, util_gpu, util_mem, mem_used_mib, temp_c, power_w "
            "FROM sample_gpu WHERE gpu_id=? ORDER BY ts DESC LIMIT 1", (gid,)
        ).fetchone()
        if row is not None:
            gpus[gid] = dict(row)

    hosts: dict[int, dict] = {}
    for hid in host_ids:
        row = conn.execute(
            "SELECT host_id, ts, ncpu, load1, load5, load15, cpu_util_pct, "
            "mem_total_mib, mem_avail_mib, mem_used_mib "
            "FROM sample_host WHERE host_id=? ORDER BY ts DESC LIMIT 1", (hid,)
        ).fetchone()
        if row is not None:
            hosts[hid] = dict(row)

    # 进程必须属于该卡最新 GPU 样本的同一轮。没有进程的轮次不会写 sample_proc；
    # 若独立取 sample_proc 的 MAX(ts)，任务退出后就会把上一轮进程永久当成当前进程。
    procs_by_gpu: dict[int, list] = {}
    for gid, gpu_sample in gpus.items():
        rows = conn.execute(
            "SELECT gpu_id, pid, username, comm, mem_used_mib FROM sample_proc "
            "WHERE gpu_id=? AND ts=?", (gid, gpu_sample["ts"])
        ).fetchall()
        if rows:
            procs_by_gpu[gid] = [dict(r) for r in rows]

    return {"gpus": gpus, "hosts": hosts, "procs": procs_by_gpu}


def get_gpu_sample_times(conn: sqlite3.Connection) -> dict[int, int]:
    """Latest GPU timestamps through indexed seeks; no process or host samples."""
    gpu_ids = [r[0] for r in conn.execute("SELECT id FROM gpu_card")]
    times = {}
    for gid in gpu_ids:
        row = conn.execute(
            "SELECT ts FROM sample_gpu WHERE gpu_id=? ORDER BY ts DESC LIMIT 1",
            (gid,),
        ).fetchone()
        if row is not None:
            times[gid] = row[0]
    return times


# ---- 查询：近期利用率（卡片大字/底色用） -------------------------------
def get_util_recent(conn: sqlite3.Connection, interval: int, now: int | None = None, window_s: int = 600,
                    idle_eps: float = 5.0, idle_streak: int = 3) -> dict[int, float]:
    """每卡「近期利用率」：最近 window_s 秒 util_gpu 的均值。

    用于卡片大字/底色，抹平训练步之间 0/100 的瞬时抖动。附一条「置零」规则：
    最近 idle_streak 个样本全部 ≤ idle_eps 时直接归 0——否则任务刚停时 10 分钟
    均值仍挂着高位（下降沿迟滞），会误显示"卡还在用"。

    直接读原始 sample_gpu（永远最新鲜，不依赖 rollup）。返回 {gpu_id: 近期值}；
    窗口内无样本的卡不出现，调用方按缺省=None 处理。离线主机的置空由调用方负责
    （这里只按样本算，不看在线状态）。
    """
    now = int(now or time.time())
    since = now - window_s
    rows = conn.execute(
        "SELECT s.gpu_id, s.util_gpu, COALESCE(w.seconds,?) AS weight FROM sample_gpu s "
        "LEFT JOIN sample_weight w ON w.gpu_id=s.gpu_id AND w.ts=s.ts "
        "WHERE s.ts >= ? AND s.ts < ? ORDER BY s.gpu_id, s.ts",
        (interval, since, now),
    ).fetchall()
    by_gpu: dict[int, list[tuple[int, float]]] = {}
    for r in rows:
        if r["util_gpu"] is None:   # nvidia-smi 偶尔 N/A，跳过不参与均值/置零判定
            continue
        by_gpu.setdefault(r["gpu_id"], []).append((r["util_gpu"], r["weight"]))
    out: dict[int, float] = {}
    for gid, utils in by_gpu.items():
        tail = utils[-idle_streak:]   # 已按 ts 升序，尾部即最近几次
        if len(tail) >= idle_streak and all(u <= idle_eps for u, _ in tail):
            out[gid] = 0.0
        else:
            out[gid] = round(sum(u*w for u, w in utils) / sum(w for _, w in utils), 1)
    return out


def get_collector_status(conn: sqlite3.Connection, interval: int, online_window_s: int | None = None, now: int | None = None) -> list[dict]:
    now = int(now or time.time())
    rows = conn.execute("""
        SELECT h.key, h.display_name, h.gpu_count,
               s.last_try_ts, s.last_ok_ts, s.gpus_seen, s.consec_fail, s.last_error,
               p.last_heartbeat_ts,p.last_gpu_try_ts,p.gpu_status,p.gpu_elapsed_s,
               p.apps_ok,p.metrics_ok,p.gpu_poll_interval_s,p.next_gpu_try_ts,p.fast_successes,p.vendor
        FROM host h LEFT JOIN collector_status s ON s.host_id=h.id
        LEFT JOIN host_probe_state p ON p.host_id=h.id
        ORDER BY h.sort_order, h.id
    """).fetchall()
    out = []
    for r in rows:
        last_ok = r["last_ok_ts"]
        online, health = host_health(dict(r), now, interval,
                                     window_s=online_window_s)
        out.append({
            "key": r["key"], "display_name": r["display_name"],
            "gpus_expected": r["gpu_count"], "gpus_seen": r["gpus_seen"],
            "last_ok_ts": last_ok, "last_try_ts": r["last_try_ts"],
            "consec_fail": r["consec_fail"] or 0, "last_error": r["last_error"],
            "online": online,
            "health": health,
            **{k: r[k] for k in ("last_heartbeat_ts", "last_gpu_try_ts", "gpu_status",
                "gpu_elapsed_s", "apps_ok", "metrics_ok", "gpu_poll_interval_s", "next_gpu_try_ts",
                "fast_successes", "vendor")},
        })
    return out
