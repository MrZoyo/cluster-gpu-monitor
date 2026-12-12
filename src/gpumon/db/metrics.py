"""Historical metric windows and weighted aggregations."""

from __future__ import annotations

import sqlite3
from dataclasses import dataclass
from itertools import groupby

# 时间窗 → 秒
WINDOWS: dict[str, int] = {
    "12h": 12 * 3600,
    "24h": 24 * 3600,
    "48h": 48 * 3600,
    "72h": 72 * 3600,
    "1w": 7 * 24 * 3600,
    "2w": 14 * 24 * 3600,
    "1m": 30 * 24 * 3600,
}

# metric → (rollup 表的均值列, 最大值列或 None)
_METRIC_COLS: dict[str, tuple[str, str | None]] = {
    "util_gpu": ("util_gpu_avg", "util_gpu_max"),
    "util_mem": ("util_mem_avg", None),
    "mem_used": ("mem_used_avg", "mem_used_max"),
    "temp": ("temp_avg", "temp_max"),
    "power": ("power_avg", None),
}

# scope → (聚合分组键 SQL, 该键的标签列)
# 都基于 rollup_gpu_* join gpu_card→host→cluster
_SCOPE_GROUP: dict[str, str | None] = {
    "gpu": "g.id",
    "host": "h.id",
    "cluster": "c.id",
    "global": None,
}

# HTTP 层和存储层共用同一组白名单。路由会把非法输入转换成明确的 4xx，
# Store 仍保留独立校验，避免脚本或将来的非 HTTP 调用绕过边界。
METRICS = tuple(_METRIC_COLS)
SCOPES = tuple(_SCOPE_GROUP)


def pick_table(window_seconds: int) -> tuple[str, int]:
    """按窗口选聚合表：≤24h 用 5 分钟桶，否则用 1 小时桶。返回 (表名, 桶宽秒)。"""
    if window_seconds <= 24 * 3600:
        return "rollup_gpu_5m", 300
    return "rollup_gpu_1h", 3600


def _validate(window, scope, metric):
    if window not in WINDOWS:
        raise ValueError(f"未知窗口: {window}")
    if scope not in SCOPES:
        raise ValueError(f"未知 scope: {scope}")
    if metric not in METRICS:
        raise ValueError(f"未知指标: {metric}")


def _expressions(metric: str, interval: int) -> tuple[str, str, str]:
    # Old rollups have sample counts but no seconds. Even there a NULL
    # metric contributes neither to the mean nor to observation coverage.
    avg, peak = _METRIC_COLS[metric]
    weight = f"COALESCE(r.{metric}_weight_s,r.weight_s,r.n*{int(interval)})"
    return (f"SUM(r.{avg} * {weight})",
            f"SUM(CASE WHEN r.{avg} IS NOT NULL THEN {weight} END)",
            f"MAX(r.{peak})" if peak else "NULL")


def _tenths(value: float) -> float:
    # SQL sums and sums of partial windows can straddle the same decimal
    # half-tie by a few ULPs. Drop that noise before rounding to even.
    return round(round(value * 10, 8)) / 10


@dataclass(slots=True)
class _Total:
    numerator: float = 0
    seconds: float = 0
    peak: float | None = None

    def add(self, row):
        self.numerator += row["numerator"] or 0
        self.seconds += row["seconds"] or 0
        if row["peak"] is not None and (self.peak is None or row["peak"] > self.peak):
            self.peak = row["peak"]

    def item(self, seconds: int, n_gpus: int) -> dict:
        return {
            "avg": _tenths(self.numerator / self.seconds) if self.seconds else None,
            "max": self.peak,
            "coverage": round(min(1.0, self.seconds / (seconds * n_gpus)), 3),
            "n_gpus": n_gpus,
        }


def _entity(scope, row, hosts, clusters, capacity):
    if scope == "gpu":
        return row["gpu_id"], 1, {
            "gpu_id": row["gpu_id"], "gpu_index": row["gpu_index"],
            "host": row["host_key"], "cluster": row["cluster_key"],
        }
    if scope == "host":
        return row["host_id"], hosts[row["host_key"]], {
            "host_id": row["host_id"], "host": row["host_key"],
            "host_name": row["host_name"], "cluster": row["cluster_key"],
        }
    if scope == "cluster":
        return row["cluster_id"], clusters.get(row["cluster_key"], 0), {
            "cluster_id": row["cluster_id"], "cluster": row["cluster_key"],
            "cluster_name": row["cluster_name"],
        }
    return 0, capacity, {}


def _bands(conn, table, windows, now, metric, interval, hosts, *, global_only):
    """Split nested windows into disjoint age ranges. Each bucket is read once."""
    cutoffs = [now - WINDOWS[w] for w in windows]
    band = "0"
    # A single global read needs just one scalar aggregate. Grouping by
    # GPU here would sort every bucket of a month to discard those groups.
    keys = [] if global_only else ["g.id"]
    labels = "" if global_only else """
        g.id AS gpu_id, g.gpu_index, h.id AS host_id, h.key AS host_key,
        h.display_name AS host_name, c.id AS cluster_id, c.key AS cluster_key,
        c.name AS cluster_name,"""
    if len(cutoffs) > 1:
        keys.append("band")
        clauses = " ".join(f"WHEN r.bucket_ts >= ? THEN {i}" for i in range(len(cutoffs) - 1))
        band = f"CASE {clauses} ELSE {len(cutoffs) - 1} END"
    numerator, seconds, peak = _expressions(metric, interval)
    sql = f"""
        SELECT {labels} {band} AS band,
               {numerator} AS numerator, {seconds} AS seconds, {peak} AS peak
        FROM {table} r
        JOIN gpu_card g ON g.id=r.gpu_id
        JOIN host h ON h.id=g.host_id
        JOIN cluster c ON c.id=h.cluster_id
        WHERE r.bucket_ts >= ? AND r.bucket_ts < ? AND h.key IN ({','.join('?' for _ in hosts)})
    """
    if keys:
        sql += " GROUP BY " + ", ".join(keys)
    return conn.execute(sql, (*cutoffs, now, *hosts))


def averages(conn: sqlite3.Connection, windows: list[str], scopes: list[str], metric: str,
             now: int, interval: int, capacity: tuple[dict, dict]) -> dict:
    """Combine unrounded sums by entity. Global always reports active capacity."""
    for window in windows:
        for scope in scopes:
            _validate(window, scope, metric)
    hosts, clusters = capacity
    result = {scope: {window: [] for window in windows} for scope in scopes}
    if not hosts:
        return result

    # Both tables must come from the same commit, even if a rollup finishes mid-request.
    capacity_total = sum(hosts.values())
    conn.execute("BEGIN")
    for (table, _), group in groupby(sorted(windows, key=WINDOWS.get), lambda w: pick_table(WINDOWS[w])):
        batch = list(group)
        totals = {s: {window: {} for window in batch} for s in scopes}
        # Before batching, a global SELECT without GROUP BY yielded one row
        # on empty input. Preserve null mean, zero coverage and known capacity.
        if "global" in totals:
            for window in batch:
                totals["global"][window][0] = (_Total(), capacity_total, {})
        for row in _bands(conn, table, batch, now, metric, interval, hosts, global_only=scopes == ["global"]):
            # A row in the 12..24h band belongs only to 24h. A row in
            # 0..12h contributes to both windows. No zero-filled entities.
            for scope in scopes:
                entity, count, labels = _entity(scope, row, hosts, clusters, capacity_total)
                if not count:
                    continue
                for window in batch[row["band"]:]:
                    entities = totals[scope][window]
                    if entity not in entities:
                        entities[entity] = (_Total(), count, labels)
                    entities[entity][0].add(row)
        for scope in scopes:
            for window, entities in totals[scope].items():
                for key in sorted(entities):
                    total, count, labels = entities[key]
                    result[scope][window].append(total.item(WINDOWS[window], count) | labels)
    return result


def series(conn: sqlite3.Connection, scope: str, entity_id: int | None, metric: str,
           window: str, now: int, interval: int, hosts: dict) -> list[list]:
    _validate(window, scope, metric)
    if scope == "global":
        if entity_id is not None:
            raise ValueError("global scope 不接受 entity_id")
    elif not isinstance(entity_id, int) or isinstance(entity_id, bool) or entity_id < 1:
        raise ValueError(f"{scope} scope 需要正整数 entity_id")
    if not hosts:
        return []
    table, _ = pick_table(WINDOWS[window])
    numerator, seconds, _ = _expressions(metric, interval)
    params = [now - WINDOWS[window], now, *hosts]
    where = ""
    if scope != "global":
        where = f"AND {_SCOPE_GROUP[scope]}=?"
        params.append(entity_id)
    rows = conn.execute(f"""
        SELECT r.bucket_ts, {numerator}/NULLIF({seconds},0) AS value
        FROM {table} r
        JOIN gpu_card g ON g.id=r.gpu_id
        JOIN host h ON h.id=g.host_id
        JOIN cluster c ON c.id=h.cluster_id
        WHERE r.bucket_ts >= ? AND r.bucket_ts < ? AND h.key IN ({','.join('?' for _ in hosts)}) {where}
        GROUP BY r.bucket_ts ORDER BY r.bucket_ts
    """, params)
    return [[ts, _tenths(value) if value is not None else None] for ts, value in rows]
