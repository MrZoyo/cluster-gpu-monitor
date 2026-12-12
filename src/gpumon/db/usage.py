"""User attribution from positive process memory, deduplicated per GPU sample."""
from __future__ import annotations

import sqlite3
import time
from collections.abc import Collection

from ..health import current_gpu_sample, host_health
from .snapshot import get_snapshot
from .metrics import WINDOWS

USER_TOP_SORTS = ("gpu_hours", "mem_gb_peak")


def get_users_top(conn: sqlite3.Connection, interval: int, window: str, by: str = "gpu_hours", limit: int = 20,
                  cluster_key: str | None = None, now: int | None = None,
                  excluded_host_keys: Collection[str] | None = None) -> list[dict]:
    if window not in WINDOWS:
        raise ValueError(f"未知窗口: {window}")
    if by not in USER_TOP_SORTS:
        raise ValueError(f"未知排序字段: {by}")
    if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 100:
        raise ValueError("limit 必须是 1..100 的整数")
    now = int(now or time.time())
    win = WINDOWS[window]
    since = now - win
    # 同一用户可能在同一卡同一轮出现多个 PID；GPU·小时按用户/卡/轮次去重。
    # 不同用户共享同一卡时仍各计完整时长，是否分摊属于独立的产品口径。
    order = "gpu_hours DESC" if by == "gpu_hours" else "mem_gb_peak DESC"
    excluded = sorted(set(excluded_host_keys or ()))
    join = filt = ""
    params: list = [since, now]
    if cluster_key or excluded:
        join = ("JOIN gpu_card g ON g.id=p.gpu_id JOIN host h ON h.id=g.host_id "
                "JOIN cluster c ON c.id=h.cluster_id")
    filters = []
    if cluster_key:    # 按集群过滤（集群视图用）
        filters.append("c.key = ?")
        params.append(cluster_key)
    if excluded:
        filters.append(f"h.key NOT IN ({','.join('?' for _ in excluded)})")
        params.extend(excluded)
    if filters:
        filt = "AND " + " AND ".join(filters)
    params.extend([interval, limit])
    sql = f"""
        WITH occupied AS (
            SELECT p.username AS username, p.gpu_id AS gpu_id, p.ts AS ts,
                   MAX(p.mem_used_mib) AS mem_used_mib
            FROM sample_proc p {join}
            WHERE p.ts >= ? AND p.ts < ? AND p.username IS NOT NULL
                  AND p.mem_used_mib > 0 {filt}
            GROUP BY p.username, p.gpu_id, p.ts
        )
        SELECT username,
               SUM(COALESCE((SELECT w.seconds FROM sample_weight w WHERE w.gpu_id=occupied.gpu_id AND w.ts=occupied.ts), ?)) / 3600.0 AS gpu_hours,
               COUNT(DISTINCT gpu_id) AS distinct_gpus,
               MAX(mem_used_mib)/1024.0 AS mem_gb_peak
        FROM occupied
        GROUP BY username ORDER BY {order} LIMIT ?
    """
    rows = conn.execute(sql, params).fetchall()
    return [{"username": r["username"], "gpu_hours": round(r["gpu_hours"], 1),
             "distinct_gpus": r["distinct_gpus"], "mem_gb_peak": round(r["mem_gb_peak"] or 0, 1)}
            for r in rows]


def get_users_current(conn: sqlite3.Connection, interval: int, now: int, freshness_s: int,
                      excluded_host_keys: Collection[str] = ()) -> list[dict]:
    # Pin GPU, process and probe metadata to one committed WAL snapshot.
    conn.execute("BEGIN")
    snap = get_snapshot(conn)
    rows = conn.execute("""
        SELECT g.id,h.key,p.metrics_ok,p.apps_ok,p.last_heartbeat_ts,s.last_try_ts,s.last_ok_ts,
               p.host_id IS NOT NULL AS adaptive
        FROM gpu_card g JOIN host h ON h.id=g.host_id
        LEFT JOIN host_probe_state p ON p.host_id=g.host_id
        LEFT JOIN collector_status s ON s.host_id=g.host_id
    """).fetchall()
    excluded = set(excluded_host_keys)
    available = set()
    for row in rows:
        status = dict(row)
        if status["key"] in excluded or status["apps_ok"] == 0:
            continue
        # Older stores may have samples but no probe-state row.
        online = not status["adaptive"] or host_health(status, now, interval)[0]
        sample = snap["gpus"].get(status["id"])
        if sample and current_gpu_sample(status, sample["ts"], online, now, freshness_s):
            available.add(status["id"])
    agg: dict[str, dict] = {}
    for gpu_id, procs in snap["procs"].items():
        if gpu_id not in available:
            continue
        for p in procs:
            if (p["mem_used_mib"] or 0) <= 0:
                continue
            u = p["username"] or "?"
            a = agg.setdefault(u, {"username": u, "gpus": set(), "mem_mib": 0})
            a["gpus"].add(gpu_id)
            a["mem_mib"] += p["mem_used_mib"] or 0
    out = [{"username": a["username"], "distinct_gpus": len(a["gpus"]),
            "mem_gb": round(a["mem_mib"] / 1024.0, 1)} for a in agg.values()]
    out.sort(key=lambda x: x["mem_gb"], reverse=True)
    return out


def get_users_ranking(conn: sqlite3.Connection, interval: int, window: str, now: int | None = None,
                      excluded_host_keys: Collection[str] | None = None,
                      limit: int = 200) -> dict:
    """用户占用排行：同 username 跨机器聚合，并按机器(设备)拆分 gpu_hours，
    供前端堆叠条形图（不同颜色=不同设备）。"""
    if window not in WINDOWS:
        raise ValueError(f"未知窗口: {window}")
    if not isinstance(limit, int) or isinstance(limit, bool) or not 1 <= limit <= 1000:
        raise ValueError("limit 必须是 1..1000 的整数")
    now = int(now or time.time())
    win = WINDOWS[window]
    since = now - win
    excluded = sorted(set(excluded_host_keys or ()))
    excluded_sql = ""
    excluded_params: list[str] = []
    if excluded:
        excluded_sql = f"AND h.key NOT IN ({','.join('?' for _ in excluded)})"
        excluded_params = excluded
    sql = f"""
        WITH occupied AS (
            SELECT p.username AS username, p.gpu_id AS gpu_id, p.ts AS ts,
                   h.id AS host_id, h.key AS host_key
            FROM sample_proc p
            JOIN gpu_card g ON g.id=p.gpu_id
            JOIN host h ON h.id=g.host_id
            WHERE p.ts >= ? AND p.ts < ? AND p.username IS NOT NULL
                  AND p.mem_used_mib > 0
                  {excluded_sql}
            GROUP BY p.username, p.gpu_id, p.ts, h.id, h.key
        ), by_user_host AS (
            SELECT username, host_id, host_key,
                   SUM(COALESCE((SELECT w.seconds FROM sample_weight w WHERE w.gpu_id=occupied.gpu_id AND w.ts=occupied.ts), ?)) / 3600.0 AS gpu_hours
            FROM occupied
            GROUP BY username, host_id, host_key
        ), user_totals AS (
            SELECT username, SUM(gpu_hours) AS total
            FROM by_user_host
            GROUP BY username
        ), selected_users AS (
            SELECT username, total, COUNT(*) OVER() AS total_users
            FROM user_totals
            ORDER BY total DESC, username
            LIMIT ?
        )
        SELECT b.username, b.host_key, b.gpu_hours,
               s.total, s.total_users
        FROM selected_users s
        JOIN by_user_host b ON b.username=s.username
        ORDER BY s.total DESC, s.username, b.host_key
    """
    rows = conn.execute(
        sql,
        (since, now, *excluded_params, interval, limit),
    ).fetchall()
    machine_filter = ""
    machine_params: list[str] = []
    if excluded:
        machine_filter = f"WHERE h.key NOT IN ({','.join('?' for _ in excluded)})"
        machine_params = excluded
    machines = [{"key": r["key"], "name": r["display_name"], "cluster_key": r["cluster_key"]}
                for r in conn.execute(
                    f"""SELECT h.key, h.display_name, c.key as cluster_key
                       FROM host h LEFT JOIN cluster c ON c.id = h.cluster_id
                       {machine_filter}
                       ORDER BY h.sort_order, h.id""", machine_params)]
    users: dict[str, dict] = {}
    for r in rows:
        u = users.setdefault(r["username"],
                             {"username": r["username"], "total": 0.0, "by_machine": {}})
        u["by_machine"][r["host_key"]] = round(r["gpu_hours"], 1)
        u["total"] += r["gpu_hours"]
    out = sorted(users.values(), key=lambda x: x["total"], reverse=True)
    for u in out:
        u["total"] = round(u["total"], 1)
    total_users = rows[0]["total_users"] if rows else 0
    return {
        "window": window,
        "machines": machines,
        "users": out,
        "total_users": total_users,
        "returned_users": len(out),
        "truncated": total_users > len(out),
        "limit": limit,
    }
