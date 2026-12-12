"""SQLite connection lifecycle, schema, topology and sample writes.

Store is the public facade. Query modules consume a short-lived connection
and explicit configuration, including the cadence used for legacy samples.
"""
from __future__ import annotations

import json
import sqlite3
import time
from collections.abc import Collection
from pathlib import Path

from ..config import db_path, load_inventory, load_settings
from ..models import ProbeResult
from . import snapshot, usage
from .metrics import WINDOWS
from .usage import USER_TOP_SORTS

SCHEMA_PATH = Path(__file__).with_name("schema.sql")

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


class _ClosingConnection(sqlite3.Connection):
    """完成事务上下文后关闭临时查询连接。"""

    def __exit__(self, exc_type, exc_value, traceback):
        try:
            return super().__exit__(exc_type, exc_value, traceback)
        finally:
            self.close()


def pick_table(window_seconds: int) -> tuple[str, int]:
    """按窗口选聚合表：≤24h 用 5 分钟桶，否则用 1 小时桶。返回 (表名, 桶宽秒)。"""
    if window_seconds <= 24 * 3600:
        return "rollup_gpu_5m", 300
    return "rollup_gpu_1h", 3600


def current_sample_max_age_s() -> int:
    """实时视图允许的最大样本年龄；至少容忍四轮采集或两分钟。"""
    return max(120, load_settings().collector.poll_interval_s * 4)


def _active_inventory_capacity() -> tuple[dict[str, int], dict[str, int]]:
    """返回 active 主机/集群的预期 GPU 数，inventory 是唯一事实来源。

    planned 尚未接入，retired 只保留历史；两者既不应把 coverage 分母撑大，
    其旧观测也不应继续混入当前统计口径。集群被标为非 active 时，其下主机即使
    没有逐台重复标记，也按同一状态处理。
    """
    inv = load_inventory()
    by_host: dict[str, int] = {}
    by_cluster: dict[str, int] = {}
    for cluster in inv.clusters:
        if cluster.status != "active":
            continue
        for host in cluster.hosts:
            if host.status != "active":
                continue
            expected = host.gpu_count or inv.defaults.gpu_count
            by_host[host.key] = expected
            by_cluster[cluster.key] = by_cluster.get(cluster.key, 0) + expected
    return by_host, by_cluster


class Store:
    def __init__(self, path: str | Path | None = None, *, read_only: bool = False,
                 query_timeout_s: float | None = None):
        self.path = Path(path) if path else db_path()
        self.read_only = read_only
        self.query_timeout_s = query_timeout_s
        self._write_conn: sqlite3.Connection | None = None
        self._host_id: dict[str, int] = {}   # host.key -> host.id 缓存

    # ---- 连接 ---------------------------------------------------------------
    def _new_conn(self, *, close_on_exit: bool = False) -> sqlite3.Connection:
        factory = _ClosingConnection if close_on_exit else sqlite3.Connection
        if self.read_only:
            # mode=ro 是 SQLite 文件层面的强制只读；as_uri() 会安全转义路径里的
            # 空格、问号等 URI 特殊字符。只读进程不得顺手创建目录或空数据库。
            uri = f"{self.path.resolve().as_uri()}?mode=ro"
            conn = sqlite3.connect(uri, uri=True, timeout=15, factory=factory)
        else:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            conn = sqlite3.connect(self.path, timeout=15, factory=factory)
        conn.row_factory = sqlite3.Row
        if self.read_only:
            # 即使以后连接构造方式被误改，query_only 仍会拦住该连接上的 SQL 写入。
            conn.execute("PRAGMA query_only=ON")
        else:
            conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA foreign_keys=ON")
        conn.execute("PRAGMA busy_timeout=10000")
        # 查询是「每次开新连接」，私有 page cache 每次都是冷的。mmap 让读走 OS page
        # cache（进程间共享、可被内核回收），跨连接复用，比调大 cache_size 更省内存
        # ——部署机只有 ~900MB RAM，每连接私有缓存会乘以线程池大小。
        conn.execute("PRAGMA mmap_size=268435456")   # 256MB 上限，按需映射不预占
        if self.read_only and self.query_timeout_s is not None:
            deadline = time.monotonic() + self.query_timeout_s
            conn.set_progress_handler(
                lambda: int(time.monotonic() >= deadline),
                10_000,
            )
        return conn

    def write_conn(self) -> sqlite3.Connection:
        if self.read_only:
            raise RuntimeError("只读 Store 不允许获取写连接")
        if self._write_conn is None:
            self._write_conn = self._new_conn()
            self._write_conn.execute("PRAGMA synchronous=NORMAL")  # WAL 下足够安全且更快
        return self._write_conn

    def connect(self) -> sqlite3.Connection:
        """打开临时查询连接；``with`` 退出时提交/回滚并关闭。

        只有以 ``read_only=True`` 构造的 Store 才会由 SQLite 强制只读；采集器的
        普通 Store 仍允许在同一数据库上完成读写事务。直接调用方仍可手工关闭，
        但内部查询必须使用 ``with``，避免连接及其 mmap 等待垃圾回收。
        """
        return self._new_conn(close_on_exit=True)

    # ---- 建库与拓扑 ---------------------------------------------------------
    def init_schema(self) -> None:
        conn = self.write_conn()
        conn.executescript(SCHEMA_PATH.read_text(encoding="utf-8"))
        # Metadata-only additions: no historical scan, backfill or index rebuild.
        for table in ("rollup_gpu_5m", "rollup_gpu_1h"):
            columns = {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}
            for name in ("weight_s", *(f"{metric}_weight_s" for metric in _METRIC_COLS)):
                if name not in columns:
                    conn.execute(f"ALTER TABLE {table} ADD COLUMN {name} REAL")
        conn.commit()

    def sync_topology(self) -> None:
        """按 inventory 幂等 upsert cluster/host（按 key），不删历史。"""
        inv = load_inventory()
        conn = self.write_conn()
        with conn:
            for c in inv.clusters:
                conn.execute(
                    "INSERT INTO cluster(key,name,sort_order) VALUES(?,?,?) "
                    "ON CONFLICT(key) DO UPDATE SET name=excluded.name, sort_order=excluded.sort_order",
                    (c.key, c.name, c.sort_order),
                )
                cid = conn.execute("SELECT id FROM cluster WHERE key=?", (c.key,)).fetchone()[0]
                for i, h in enumerate(c.hosts):
                    gc = h.gpu_count or inv.defaults.gpu_count
                    conn.execute(
                        "INSERT INTO host(cluster_id,key,ssh_alias,display_name,gpu_count,meta_json,sort_order) "
                        "VALUES(?,?,?,?,?,?,?) "
                        "ON CONFLICT(key) DO UPDATE SET cluster_id=excluded.cluster_id, "
                        "ssh_alias=excluded.ssh_alias, display_name=excluded.display_name, "
                        "gpu_count=excluded.gpu_count, meta_json=excluded.meta_json, sort_order=excluded.sort_order",
                        (cid, h.key, h.ssh_alias, h.display_name, gc, json.dumps(h.meta, ensure_ascii=False), i),
                    )
        self._host_id.clear()

    def host_id(self, conn: sqlite3.Connection, host_key: str) -> int:
        if host_key not in self._host_id:
            row = conn.execute("SELECT id FROM host WHERE key=?", (host_key,)).fetchone()
            if row is None:
                raise KeyError(f"未知主机 key（请先 sync_topology）: {host_key}")
            self._host_id[host_key] = row[0]
        return self._host_id[host_key]

    def _upsert_gpu(self, conn, host_id: int, g) -> int:
        """按 uuid upsert 一张卡，返回 gpu_card.id。"""
        row = conn.execute(
            "INSERT INTO gpu_card(host_id,gpu_index,uuid,name,mem_total_mib) VALUES(?,?,?,?,?) "
            "ON CONFLICT(uuid) DO UPDATE SET host_id=excluded.host_id, gpu_index=excluded.gpu_index, "
            "name=excluded.name, mem_total_mib=excluded.mem_total_mib RETURNING id",
            (host_id, g.index, g.uuid, g.name, g.mem_total_mib),
        ).fetchone()
        return row[0]

    # ---- 写一轮采样 ---------------------------------------------------------
    def record_round(self, ts: int, results: list[ProbeResult]) -> None:
        conn = self.write_conn()
        with conn:  # 单事务
            for r in results:
                hid = self.host_id(conn, r.host_key)
                if r.host and (r.ok or r.host_reachable):
                    hs = r.host
                    conn.execute(
                        "INSERT OR IGNORE INTO sample_host(host_id,ts,ncpu,load1,load5,load15,cpu_util_pct,"
                        "mem_total_mib,mem_avail_mib,mem_used_mib) VALUES(?,?,?,?,?,?,?,?,?,?)",
                        (hid, r.host_sample_ts or ts, hs.ncpu, hs.load1, hs.load5, hs.load15,
                         hs.cpu_util_pct, hs.mem_total_mib, hs.mem_avail_mib, hs.mem_used_mib))
                if r.gpu_status is not None or r.gpu_poll_interval_s is not None:
                    attempted = r.gpu_status != "skipped"
                    conn.execute("""
                        INSERT INTO host_probe_state(host_id,last_heartbeat_ts,last_gpu_try_ts,
                            gpu_status,gpu_elapsed_s,apps_ok,gpu_poll_interval_s,next_gpu_try_ts,
                            fast_successes,vendor,metrics_ok,gpu_error) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
                        ON CONFLICT(host_id) DO UPDATE SET
                            last_heartbeat_ts=COALESCE(excluded.last_heartbeat_ts,host_probe_state.last_heartbeat_ts),
                            last_gpu_try_ts=COALESCE(excluded.last_gpu_try_ts,host_probe_state.last_gpu_try_ts),
                            gpu_status=COALESCE(excluded.gpu_status,host_probe_state.gpu_status),
                            gpu_elapsed_s=CASE WHEN excluded.last_gpu_try_ts IS NULL THEN host_probe_state.gpu_elapsed_s ELSE excluded.gpu_elapsed_s END,
                            apps_ok=COALESCE(excluded.apps_ok,host_probe_state.apps_ok),
                            metrics_ok=COALESCE(excluded.metrics_ok,host_probe_state.metrics_ok),
                            gpu_error=CASE WHEN excluded.last_gpu_try_ts IS NULL THEN host_probe_state.gpu_error ELSE excluded.gpu_error END,
                            gpu_poll_interval_s=excluded.gpu_poll_interval_s,
                            next_gpu_try_ts=excluded.next_gpu_try_ts,
                            fast_successes=excluded.fast_successes,
                            vendor=COALESCE(excluded.vendor,host_probe_state.vendor)
                    """, (hid, (r.host_sample_ts or ts) if r.host_reachable else None,
                          ts if attempted else None, (r.gpu_status or "unknown") if attempted else None,
                          r.gpu_elapsed_s, int(r.apps_ok) if attempted else None,
                          r.gpu_poll_interval_s, r.next_gpu_try_ts, r.fast_successes, r.vendor if r.gpus else None,
                          int(bool(r.gpus)) if attempted else None, r.error if attempted else None))
                if r.gpu_status == "skipped" and r.host_reachable:
                    conn.execute(
                        "INSERT INTO collector_status(host_id,last_try_ts) VALUES(?,?) "
                        "ON CONFLICT(host_id) DO UPDATE SET last_try_ts=excluded.last_try_ts, "
                        "last_error=(SELECT gpu_error FROM host_probe_state WHERE host_id=?)", (hid, ts, hid))
                    continue
                if not r.ok:
                    conn.execute(
                        "INSERT INTO collector_status(host_id,last_try_ts,consec_fail,last_error) "
                        "VALUES(?,?,1,?) ON CONFLICT(host_id) DO UPDATE SET "
                        "last_try_ts=excluded.last_try_ts, consec_fail=collector_status.consec_fail+1, "
                        "last_error=excluded.last_error",
                        (hid, ts, (r.error or "")[:500]),
                    )
                    continue

                uuid2id: dict[str, int] = {}
                for g in r.gpus:
                    uuid2id[g.uuid] = self._upsert_gpu(conn, hid, g)

                gpu_ts = r.gpu_sample_ts or ts
                if r.sample_interval_s is not None:
                    for gid in uuid2id.values():
                        previous = conn.execute(
                            "SELECT ts FROM sample_gpu WHERE gpu_id=? ORDER BY ts DESC LIMIT 1", (gid,)
                        ).fetchone()
                        weight = min(r.sample_interval_s, max(1, gpu_ts - previous[0])) if previous else r.sample_interval_s
                        conn.execute("INSERT OR IGNORE INTO sample_weight VALUES(?,?,?,?)",
                                     (gid, gpu_ts, weight, int(r.apps_ok)))
                conn.executemany(
                    "INSERT OR IGNORE INTO sample_gpu(gpu_id,ts,util_gpu,util_mem,mem_used_mib,temp_c,power_w) "
                    "VALUES(?,?,?,?,?,?,?)",
                    [(uuid2id[g.uuid], gpu_ts, g.util_gpu, g.util_mem, g.mem_used_mib, g.temp_c, g.power_w)
                     for g in r.gpus],
                )
                procs = [(uuid2id[p.gpu_uuid], gpu_ts, p.pid, p.username, p.comm, p.mem_used_mib)
                         for p in r.procs if p.gpu_uuid in uuid2id]
                if procs:
                    conn.executemany(
                        "INSERT OR IGNORE INTO sample_proc(gpu_id,ts,pid,username,comm,mem_used_mib) "
                        "VALUES(?,?,?,?,?,?)", procs)
                conn.execute(
                    "INSERT INTO collector_status(host_id,last_try_ts,last_ok_ts,gpus_seen,consec_fail,last_error) "
                    "VALUES(?,?,?,?,0,?) ON CONFLICT(host_id) DO UPDATE SET "
                    "last_try_ts=excluded.last_try_ts, last_ok_ts=excluded.last_ok_ts, "
                    "gpus_seen=excluded.gpus_seen, consec_fail=0, "
                    "last_error=excluded.last_error",
                    (hid, ts, gpu_ts, len(r.gpus), (r.error or r.warning or "")[:500] or None))

    # ---- 查询：拓扑 ---------------------------------------------------------
    def get_topology(self) -> list[dict]:
        with self.connect() as conn:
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

    def get_snapshot(self) -> dict:
        with self.connect() as conn:
            conn.execute("BEGIN")
            return snapshot.get_snapshot(conn)

    def get_gpu_sample_times(self) -> dict[int, int]:
        with self.connect() as conn:
            return snapshot.get_gpu_sample_times(conn)

    def get_util_recent(self, now: int | None = None, window_s: int = 600,
                        idle_eps: float = 5.0, idle_streak: int = 3) -> dict[int, float]:
        with self.connect() as conn:
            return snapshot.get_util_recent(conn, load_settings().collector.poll_interval_s,
                                            now, window_s, idle_eps, idle_streak)

    def get_collector_status(self, online_window_s: int | None = None, now: int | None = None) -> list[dict]:
        with self.connect() as conn:
            return snapshot.get_collector_status(conn, load_settings().collector.poll_interval_s,
                                                 online_window_s, now)

    # ---- 查询：时间窗加权平均 ----------------------------------------------
    def get_avg(self, window: str, scope: str, metric: str, now: int | None = None) -> list[dict]:
        """返回 scope 下每个实体在 window 内的加权平均/最大/coverage。"""
        if window not in WINDOWS:
            raise ValueError(f"未知窗口: {window}")
        if metric not in _METRIC_COLS:
            raise ValueError(f"未知指标: {metric}")
        if scope not in _SCOPE_GROUP:
            raise ValueError(f"未知 scope: {scope}")
        now = int(now or time.time())
        win = WINDOWS[window]
        since = now - win
        table, _ = pick_table(win)
        avg_col, max_col = _METRIC_COLS[metric]
        interval = load_settings().collector.poll_interval_s
        expected_per_gpu = win
        expected_by_host, expected_by_cluster = _active_inventory_capacity()
        active_host_keys = list(expected_by_host)
        if not active_host_keys:
            return []

        group = _SCOPE_GROUP[scope]
        max_expr = f"MAX(r.{max_col})" if max_col else "NULL"
        select_id = f"{group} AS gid," if group else ""
        group_by = f"GROUP BY {group}" if group else ""
        host_placeholders = ",".join("?" for _ in active_host_keys)
        sql = f"""
            SELECT {select_id}
                   SUM(r.{avg_col}*COALESCE(r.{metric}_weight_s,r.weight_s,r.n*{interval}))/NULLIF(SUM(CASE WHEN r.{avg_col} IS NOT NULL THEN COALESCE(r.{metric}_weight_s,r.weight_s,r.n*{interval}) END),0) AS avg,
                   {max_expr} AS mx,
                   SUM(COALESCE(r.{metric}_weight_s,r.weight_s,r.n*{interval})) AS sum_n,
                   h.key AS host_key, h.display_name AS host_name,
                   c.key AS cluster_key, c.name AS cluster_name, g.gpu_index AS gpu_index
            FROM {table} r
            JOIN gpu_card g ON g.id=r.gpu_id
            JOIN host h ON h.id=g.host_id
            JOIN cluster c ON c.id=h.cluster_id
            WHERE r.bucket_ts >= ? AND r.bucket_ts < ?
                  AND h.key IN ({host_placeholders})
            {group_by}
        """
        with self.connect() as conn:
            rows = conn.execute(sql, (since, now, *active_host_keys)).fetchall()
        out = []
        for r in rows:
            if scope == "gpu":
                n_gpus = 1
            elif scope == "host":
                n_gpus = expected_by_host.get(r["host_key"], 0)
            elif scope == "cluster":
                n_gpus = expected_by_cluster.get(r["cluster_key"], 0)
            else:
                n_gpus = sum(expected_by_host.values())
            if n_gpus <= 0:
                continue
            expected = n_gpus * expected_per_gpu
            cov = min(1.0, (r["sum_n"] or 0) / expected) if expected else 0.0
            item = {
                "avg": round(r["avg"], 1) if r["avg"] is not None else None,
                "max": r["mx"],
                "coverage": round(cov, 3),
                "n_gpus": n_gpus,
            }
            if scope == "gpu":
                item.update(gpu_id=r["gid"], gpu_index=r["gpu_index"],
                            host=r["host_key"], cluster=r["cluster_key"])
            elif scope == "host":
                item.update(host_id=r["gid"], host=r["host_key"],
                            host_name=r["host_name"], cluster=r["cluster_key"])
            elif scope == "cluster":
                item.update(cluster_id=r["gid"], cluster=r["cluster_key"], cluster_name=r["cluster_name"])
            out.append(item)
        return out

    def get_avg_multi(self, scope: str, metric: str, now: int | None = None) -> dict:
        """每实体一次性返回全部 7 个窗口的平均，供总览对比表。"""
        if scope not in _SCOPE_GROUP:
            raise ValueError(f"未知 scope: {scope}")
        if metric not in _METRIC_COLS:
            raise ValueError(f"未知指标: {metric}")
        now = int(now or time.time())
        result: dict[str, list[dict]] = {}
        for w in WINDOWS:
            result[w] = self.get_avg(w, scope, metric, now=now)
        return result

    # ---- 查询：时序 ---------------------------------------------------------
    def get_series(self, scope: str, entity_id: int | None, metric: str,
                   window: str, now: int | None = None) -> list[list]:
        """返回 [[bucket_ts, avg], ...]，断档桶不出现（前端 connectNulls=false 自然断开）。"""
        if window not in WINDOWS:
            raise ValueError(f"未知窗口: {window}")
        if metric not in _METRIC_COLS:
            raise ValueError(f"未知指标: {metric}")
        if scope not in _SCOPE_GROUP:
            raise ValueError(f"未知 scope: {scope}")
        if scope == "global":
            if entity_id is not None:
                raise ValueError("global scope 不接受 entity_id")
        elif not isinstance(entity_id, int) or isinstance(entity_id, bool) or entity_id < 1:
            raise ValueError(f"{scope} scope 需要正整数 entity_id")
        now = int(now or time.time())
        win = WINDOWS[window]
        since = now - win
        table, _ = pick_table(win)
        avg_col, _ = _METRIC_COLS[metric]
        interval = load_settings().collector.poll_interval_s
        filt, params = "", [since, now]
        if scope == "gpu":
            filt = "AND g.id=?"
            params.append(entity_id)
        elif scope == "host":
            filt = "AND h.id=?"
            params.append(entity_id)
        elif scope == "cluster":
            filt = "AND c.id=?"
            params.append(entity_id)
        sql = f"""
            SELECT r.bucket_ts AS b, SUM(r.{avg_col}*COALESCE(r.{metric}_weight_s,r.weight_s,r.n*{interval}))/NULLIF(SUM(CASE WHEN r.{avg_col} IS NOT NULL THEN COALESCE(r.{metric}_weight_s,r.weight_s,r.n*{interval}) END),0) AS v
            FROM {table} r
            JOIN gpu_card g ON g.id=r.gpu_id
            JOIN host h ON h.id=g.host_id
            JOIN cluster c ON c.id=h.cluster_id
            WHERE r.bucket_ts >= ? AND r.bucket_ts < ? {filt}
            GROUP BY r.bucket_ts ORDER BY r.bucket_ts
        """
        with self.connect() as conn:
            rows = conn.execute(sql, params).fetchall()
        return [[r["b"], round(r["v"], 1) if r["v"] is not None else None] for r in rows]

    def get_users_top(self, window: str, by: str = "gpu_hours", limit: int = 20,
                      cluster_key: str | None = None, now: int | None = None,
                      excluded_host_keys: Collection[str] | None = None) -> list[dict]:
        with self.connect() as conn:
            return usage.get_users_top(conn, load_settings().collector.poll_interval_s, window,
                                       by, limit, cluster_key, now, excluded_host_keys)

    def get_users_current(self, now: int | None = None, freshness_s: int | None = None,
                          excluded_host_keys: Collection[str] = ()) -> list[dict]:
        if freshness_s is None:
            freshness_s = current_sample_max_age_s()
        with self.connect() as conn:
            return usage.get_users_current(conn, load_settings().collector.poll_interval_s,
                                           int(now if now is not None else time.time()),
                                           freshness_s, excluded_host_keys)

    def get_users_ranking(self, window: str, now: int | None = None,
                          excluded_host_keys: Collection[str] | None = None, limit: int = 200) -> dict:
        with self.connect() as conn:
            return usage.get_users_ranking(conn, load_settings().collector.poll_interval_s,
                                           window, now, excluded_host_keys, limit)
