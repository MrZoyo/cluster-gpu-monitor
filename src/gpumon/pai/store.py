"""Independent SQLite snapshots and bounded source-time metrics. Web opens mode=ro."""
from __future__ import annotations

import json
import math
import sqlite3
import threading
import time
from pathlib import Path
from contextlib import contextmanager, nullcontext
from itertools import batched

# Host CPU/RAM metrics are pod-level; GPU metrics are per card. Column prefix per stored metric name.
UTIL_COLUMNS = {"compute": "compute", "memory": "gmem", "cpu": "cpu_util", "ram": "ram_util"}
USAGE_RETENTION_S = 32 * 86400
FIXED_SOURCES = ("round", "identity", "quotas", "nodes", "workloads", "users", "feature_memberships")


def _read_sources(conn, names):
    """Batch primary-key lookups below SQLite's host-parameter limit."""
    result = {}
    for keys in batched(sorted(set(names)), 500):
        params = ",".join("?" for _ in keys)
        for row in conn.execute(f"SELECT * FROM source WHERE name IN ({params})", keys):
            result[row["name"]] = {**dict(row), "payload": json.loads(row["payload"])}
    return result


def _window_cte(table, since, until, observed_until):
    # Hourly history cannot locate usage inside a boundary hour. Apportion only
    # boundary buckets by overlap, including fractional-offset timezones. The
    # ongoing hour already contains partial observations, so use its elapsed span.
    return f"""WITH weighted AS (SELECT *,
        1.0 * MAX(0.0, MIN(hour + 3600, ?, ?) - MAX(hour, ?)) /
        MAX(1e-9, MIN(hour + 3600, ?) - hour) AS weight
        FROM {table} WHERE hour >= ? AND hour < ? AND hour < ?) """, (
        until, observed_until, since, observed_until, int(since // 3600) * 3600, until, observed_until)


class PaiStore:
    def __init__(self, path, read_only=False):
        self.path = Path(path)
        self.read_only = read_only
        self._writer = None
        self._lock = threading.RLock()

    @contextmanager
    def connect(self):
        if not self.read_only:
            # The collector keeps one long-lived writer. Closing the last connection deletes
            # the WAL/SHM files, and a mode=ro reader that opens at that moment fails.
            with self._lock:
                if self._writer is None:
                    self.path.parent.mkdir(parents=True, exist_ok=True)
                    self._writer = sqlite3.connect(self.path, timeout=2, check_same_thread=False)
                    self._writer.row_factory = sqlite3.Row
                conn = self._writer
                deadline = time.monotonic() + 5
                conn.set_progress_handler(lambda: int(time.monotonic() > deadline), 10000)
                with conn:
                    yield conn
            return
        conn = sqlite3.connect(self.path.resolve().as_uri() + "?mode=ro", uri=True, timeout=2)
        conn.execute("PRAGMA query_only=ON")
        conn.row_factory = sqlite3.Row
        deadline = time.monotonic() + 2
        conn.set_progress_handler(lambda: int(time.monotonic() > deadline), 10000)
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def close(self):
        with self._lock:
            if self._writer is not None:
                self._writer.close()
                self._writer = None

    def initialize(self):
        with self.connect() as c:
            c.executescript("""
                PRAGMA journal_mode=WAL;
                CREATE TABLE IF NOT EXISTS source (
                    name TEXT PRIMARY KEY, payload TEXT NOT NULL DEFAULT 'null',
                    fetched_at REAL, attempted_at REAL NOT NULL, state TEXT NOT NULL,
                    total INTEGER, error TEXT);
                CREATE TABLE IF NOT EXISTS metric (
                    series_id TEXT NOT NULL, ts INTEGER NOT NULL, value REAL NOT NULL,
                    workload_id TEXT NOT NULL, pod TEXT NOT NULL, gpu TEXT NOT NULL,
                    metric TEXT NOT NULL, fetched_at REAL NOT NULL,
                    PRIMARY KEY(series_id, ts));
                CREATE INDEX IF NOT EXISTS metric_expiry ON metric(ts);
                CREATE INDEX IF NOT EXISTS metric_workload ON metric(workload_id, ts);
                CREATE TABLE IF NOT EXISTS metric_retention (
                    id INTEGER PRIMARY KEY CHECK(id=1), pruned_before REAL NOT NULL);
                -- Bounded history for rankings: one row per workload per UTC hour, kept 32 days.
                -- *_s are resource-seconds observed by the collector; *_sum/*_n are metric
                -- sums and sample counts recomputed from raw points, so averages stay weighted.
                CREATE TABLE IF NOT EXISTS usage_hour (
                    hour INTEGER NOT NULL, workload_id TEXT NOT NULL,
                    user_id TEXT, user_name TEXT, quota_id TEXT, workload_type TEXT,
                    run_s REAL NOT NULL DEFAULT 0, gpu_s REAL NOT NULL DEFAULT 0,
                    oversold_gpu_s REAL NOT NULL DEFAULT 0, cpu_s REAL NOT NULL DEFAULT 0,
                    mem_gib_s REAL NOT NULL DEFAULT 0,
                    compute_sum REAL NOT NULL DEFAULT 0, compute_n INTEGER NOT NULL DEFAULT 0,
                    gmem_sum REAL NOT NULL DEFAULT 0, gmem_n INTEGER NOT NULL DEFAULT 0,
                    cpu_util_sum REAL NOT NULL DEFAULT 0, cpu_util_n INTEGER NOT NULL DEFAULT 0,
                    ram_util_sum REAL NOT NULL DEFAULT 0, ram_util_n INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY(hour, workload_id));
                CREATE TABLE IF NOT EXISTS quota_hour (
                    hour INTEGER NOT NULL, quota_id TEXT NOT NULL, quota_name TEXT,
                    observed_s REAL NOT NULL, capacity_gpu_s REAL NOT NULL, used_gpu_s REAL NOT NULL,
                    PRIMARY KEY(hour, quota_id));
                CREATE TABLE IF NOT EXISTS cluster_hour (
                    hour INTEGER PRIMARY KEY, observed_s REAL NOT NULL,
                    capacity_gpu_s REAL NOT NULL, known_gpu_s REAL NOT NULL, physical_effective_gpu_s REAL NOT NULL,
                    task_valid_s REAL NOT NULL, task_capacity_gpu_s REAL NOT NULL,
                    task_occupied_gpu_s REAL NOT NULL, task_effective_gpu_s REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS cluster_cursor (
                    id INTEGER PRIMARY KEY CHECK(id=1), observed_at REAL NOT NULL, payload TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS quota_cursor (
                    quota_id TEXT PRIMARY KEY, quota_name TEXT, observed_at REAL NOT NULL,
                    capacity REAL NOT NULL, used REAL NOT NULL);
                -- Empty quota_id is the duration of complete topology observations.
                -- Other rows record presence, independent of capacity/usage validity.
                CREATE TABLE IF NOT EXISTS quota_presence_hour (
                    hour INTEGER NOT NULL, quota_id TEXT NOT NULL, present_s REAL NOT NULL,
                    PRIMARY KEY(hour, quota_id));
                CREATE TABLE IF NOT EXISTS quota_presence_cursor (
                    id INTEGER PRIMARY KEY CHECK(id=1), observed_at REAL NOT NULL, payload TEXT NOT NULL);
                -- Explicitly evidenced historical absence; never backfill usage/capacity.
                CREATE TABLE IF NOT EXISTS quota_absence_override (
                    hour INTEGER NOT NULL, quota_id TEXT NOT NULL, absent_s REAL NOT NULL,
                    reason TEXT NOT NULL, PRIMARY KEY(hour, quota_id));
                CREATE TABLE IF NOT EXISTS usage_paused (
                    workload_id TEXT PRIMARY KEY, observed_at REAL NOT NULL);
                CREATE TABLE IF NOT EXISTS usage_cursor (
                    workload_id TEXT PRIMARY KEY, observed_at REAL NOT NULL);
            """)

    def save(self, name, data, total=None, state="ok", now=None):
        now = time.time() if now is None else now
        with self.connect() as c:
            # The scheduler updates the round interval after collection. Readers
            # check that round separately. Any other input invalidates the summary.
            if name not in ("round", "_status"):
                c.execute("DELETE FROM source WHERE name='_status'")
            c.execute("""INSERT INTO source VALUES (?,?,?,?,?,?,NULL)
                ON CONFLICT(name) DO UPDATE SET payload=excluded.payload,
                fetched_at=excluded.fetched_at, attempted_at=excluded.attempted_at,
                state=excluded.state, total=excluded.total, error=NULL""",
                      (name, json.dumps(data, allow_nan=False), now, now, state, total))

    def failure(self, name, error, now=None):
        now = time.time() if now is None else now
        with self.connect() as c:
            c.execute("DELETE FROM source WHERE name='_status'")
            c.execute("""INSERT INTO source(name,attempted_at,state,error) VALUES (?,?,'error',?)
                ON CONFLICT(name) DO UPDATE SET attempted_at=excluded.attempted_at,
                state='error', error=excluded.error""", (name, now, error))

    def sources(self, names=None, *, conn=None):
        """Look up exact keys, or assemble the sources for the current overview."""
        with nullcontext(conn) if conn is not None else self.connect() as c:
            # Keep the manifest, topology and detail lookups on the same WAL snapshot.
            if not c.in_transaction:
                c.execute("BEGIN")
            if names is not None:
                return _read_sources(c, names)
            sources = _read_sources(c, FIXED_SOURCES)
            payload = lambda key, default: sources.get(key, {}).get("payload") or default
            active = payload("round", {}).get("active_sources")
            details = set(active or ())
            # A new topology can arrive before its round finishes. Keep retained Pod
            # and job details available; the view uses the manifest to judge freshness.
            for node in payload("nodes", []):
                details.update(("pods:" + node["NodeName"], "pods-borrowed:" + node["NodeName"]))
            for workload in payload("workloads", []):
                wid = workload["WorkloadId"]
                details.add("job:" + wid)
                if active is None:  # Older rounds have no manifest.
                    details.update(f"metric:{wid}:{metric}" for metric in UTIL_COLUMNS)
            sources.update(_read_sources(c, details.difference(FIXED_SOURCES)))
            return sources

    def put_metrics(self, rows, cutoff=None):
        with self.connect() as c:
            c.execute("DELETE FROM source WHERE name='_status'")
            c.executemany("""INSERT INTO metric VALUES (?,?,?,?,?,?,?,?)
                ON CONFLICT(series_id,ts) DO UPDATE SET value=excluded.value,
                fetched_at=excluded.fetched_at""", rows)
            if cutoff is not None:
                self._prune_metrics(c, cutoff)

    @staticmethod
    def _prune_metrics(c, cutoff):
        c.execute("DELETE FROM source WHERE name='_status'")
        c.execute("DELETE FROM metric WHERE ts < ?", (cutoff,))
        c.execute("""INSERT INTO metric_retention VALUES (1,?)
            ON CONFLICT(id) DO UPDATE SET pruned_before=MAX(pruned_before,excluded.pruned_before)""", (cutoff,))
        c.execute("""DELETE FROM source WHERE attempted_at < ?
            AND (name LIKE 'metric:%' OR name LIKE 'pods:%' OR name LIKE 'pods-borrowed:%' OR name LIKE 'job:%')""",
                  (cutoff,))

    def series(self, workload_id, now, hours=1):
        # At most 128 cards * 2 metrics * 60 points in the default one-hour view.
        with self.connect() as c:
            rows = c.execute("""SELECT * FROM metric WHERE workload_id=? AND ts>=?
                ORDER BY ts LIMIT 20001""", (workload_id, now - hours * 3600)).fetchall()
        truncated = len(rows) > 20000
        buckets = {}
        for r in rows[:20000]:
            bucket = (r["series_id"], r["ts"] // 120 * 120)
            if bucket not in buckets:
                buckets[bucket] = {"series_id": r["series_id"], "ts": bucket[1],
                    "pod": r["pod"], "gpu": r["gpu"], "metric": r["metric"],
                    "sum": 0, "count": 0, "max": r["value"], "latest": r["value"],
                    "sampled_at": r["ts"]}
            b = buckets[bucket]
            b["sum"] += r["value"]
            b["count"] += 1
            b["max"] = max(b["max"], r["value"])
            if r["ts"] >= b["sampled_at"]:
                b["latest"], b["sampled_at"] = r["value"], r["ts"]
        points = []
        for b in buckets.values():
            b["mean"] = b.pop("sum") / b["count"]
            b["coverage"] = min(1, b["count"] / 2)
            points.append(b)
        return {"points": points, "truncated": truncated, "bucket_s": 120,
                "source_period_s": 60, "attribution": "workload_pod_gpu_only"}

    def recent_means(self, now, window_s=600, *, conn=None):
        """Per-series mean and point count over the last window (matches bare-metal 10-min util_recent)."""
        with nullcontext(conn) if conn is not None else self.connect() as c:
            # GROUP BY can otherwise make SQLite scan the entire retained series index.
            # Bound reads by time before grouping, including when the page cache is cold.
            rows = c.execute("""SELECT series_id, AVG(value) mean, COUNT(*) n FROM metric INDEXED BY metric_expiry
                WHERE ts >= ? GROUP BY series_id LIMIT 10000""", (now - window_s,)).fetchall()
        return {r["series_id"]: (r["mean"], r["n"]) for r in rows}

    def latest_metrics(self, now, *, conn=None):
        with nullcontext(conn) if conn is not None else self.connect() as c:
            rows = c.execute("""SELECT m.* FROM metric m JOIN
                (SELECT series_id, MAX(ts) ts FROM metric INDEXED BY metric_expiry WHERE ts>=? GROUP BY series_id) x
                ON m.series_id=x.series_id AND m.ts=x.ts LIMIT 10000""", (now - 3600,)).fetchall()
        return [dict(r) for r in rows]

    # ---- usage history ----------------------------------------------------------
    def record_usage(self, workloads, now, max_gap, *, workload_snapshot=None):
        """Add observed running time since the previous round, split across UTC hours.

        Only observed intervals count: a gap longer than ``max_gap`` (collector down) adds at
        most ``max_gap``, and a newly seen workload counts back at most ``max_gap`` from its
        dequeue time. Resource-seconds use scheduled amounts, not utilization.
        """
        with self.connect() as c:
            if workload_snapshot is False:
                c.execute("INSERT OR REPLACE INTO usage_paused VALUES ('',?)", (now,))
            elif workload_snapshot is not None:
                c.executemany("INSERT OR REPLACE INTO usage_paused VALUES (?,?)",
                    [(w["WorkloadId"], now) for w in workload_snapshot
                     if w.get("WorkloadStatus") != "Running" or w.get("scheduled") is False])
            paused = dict(c.execute("SELECT workload_id, observed_at FROM usage_paused").fetchall())
            cursors = dict(c.execute("SELECT workload_id, observed_at FROM usage_cursor").fetchall())
            # The empty key records the last complete workload list, including an
            # empty list. A running cursor older than this missed at least one
            # confirmed observation. One timestamp avoids rewriting every absent ID.
            last_complete = cursors.get("", float("-inf"))
            for w in workloads:
                wid = w["WorkloadId"]
                dequeued = w.get("dequeued_at")
                start = cursors.get(wid, dequeued if dequeued is not None else now)
                start = max(start, now - max_gap, dequeued if dequeued is not None else start)
                barrier = max(paused.get(wid, float("-inf")), paused.get("", float("-inf")))
                if cursors.get(wid, float("-inf")) < last_complete:
                    barrier = max(barrier, last_complete)
                if barrier > float("-inf"):
                    start = max(start, dequeued if dequeued is not None and dequeued >= barrier else now)
                t = start
                while t < now:
                    hour = int(t // 3600 * 3600)
                    end = min(now, hour + 3600)
                    secs = end - t
                    c.execute("""INSERT INTO usage_hour(hour, workload_id, user_id, user_name, quota_id, workload_type,
                            run_s, gpu_s, oversold_gpu_s, cpu_s, mem_gib_s) VALUES (?,?,?,?,?,?,?,?,?,?,?)
                        ON CONFLICT(hour, workload_id) DO UPDATE SET user_id=excluded.user_id,
                            user_name=excluded.user_name, quota_id=excluded.quota_id,
                            workload_type=excluded.workload_type, run_s=run_s+excluded.run_s,
                            gpu_s=gpu_s+excluded.gpu_s, oversold_gpu_s=oversold_gpu_s+excluded.oversold_gpu_s,
                            cpu_s=cpu_s+excluded.cpu_s, mem_gib_s=mem_gib_s+excluded.mem_gib_s""",
                              (hour, wid, w.get("UserId"), w.get("UserName"), w.get("QuotaId"), w.get("WorkloadType"),
                               secs, (w.get("gpus") or 0) * secs, (w.get("gpus") or 0) * secs if w.get("oversold") else 0,
                               (w.get("cpu") or 0) * secs, (w.get("mem_gib") or 0) * secs))
                    t = end
                c.execute("""INSERT INTO usage_cursor VALUES (?,?)
                    ON CONFLICT(workload_id) DO UPDATE SET observed_at=excluded.observed_at""", (wid, now))
                c.execute("DELETE FROM usage_paused WHERE workload_id=?", (wid,))
            if workload_snapshot is not False:
                c.execute("DELETE FROM usage_paused WHERE workload_id=''")
                if workload_snapshot is not None:
                    c.execute("INSERT OR REPLACE INTO usage_cursor VALUES ('',?)", (now,))
            c.execute("DELETE FROM usage_paused WHERE observed_at < ?", (now - 7 * 86400,))
            c.execute("DELETE FROM usage_cursor WHERE observed_at < ?", (now - 7 * 86400,))
            c.execute("DELETE FROM usage_hour WHERE hour < ?", (now - USAGE_RETENTION_S,))

    def refresh_utilization(self, now, hours=3, *, cutoff=None):
        """Recompute only hours whose raw points have never been partially expired."""
        since = (int(now) // 3600 - hours + 1) * 3600
        with self.connect() as c:
            # Keep the high-water mark across restarts and retention increases. Once the
            # start of an hour has expired, its remaining samples cannot replace its total.
            previous = c.execute("SELECT pruned_before FROM metric_retention WHERE id=1").fetchone()
            if previous:
                since = max(since, math.ceil(previous[0] / 3600) * 3600)
            rows = c.execute("""SELECT workload_id, metric, ts / 3600 * 3600 AS hour, SUM(value) s, COUNT(*) n
                FROM metric WHERE ts >= ? GROUP BY workload_id, metric, hour LIMIT 20000""", (since,)).fetchall()
            for r in rows:
                col = UTIL_COLUMNS.get(r["metric"])
                if col:
                    # Pre-upgrade databases have no pruning marker yet. Upserts can
                    # revise values, but retained point counts must never shrink.
                    c.execute(f"""UPDATE usage_hour SET {col}_sum=?, {col}_n=?
                        WHERE hour=? AND workload_id=? AND {col}_n<=?""",
                              (r["s"], r["n"], r["hour"], r["workload_id"], r["n"]))
            # Run once after all metric batches, including during idle rounds. Finalize
            # an expiring hour before dropping its first sample.
            if cutoff is not None:
                self._prune_metrics(c, cutoff)

    def record_quota_usage(self, quotas, now, max_gap, *, snapshot_complete=False):
        """Integrate the previous observed quota values; never backfill before first sight.

        Missing/failed sources clear cursors. Long gaps count only the first max_gap
        seconds after the previous observation, so outages are not counted as zero usage.
        """
        valid = {}
        for q in quotas:
            cap, used = q.get("gpu_capacity"), q.get("gpu_used")
            if all(isinstance(v, (int, float)) and not isinstance(v, bool) and
                   math.isfinite(v) and v >= 0 for v in (cap, used)):
                valid[q["quota_id"]] = q
        with self.connect() as c:
            self._record_quota_presence(c, quotas, now, max_gap, snapshot_complete)
            previous = {r["quota_id"]: dict(r) for r in c.execute("SELECT * FROM quota_cursor")}
            for qid, q in valid.items():
                old = previous.get(qid)
                if old and now <= old["observed_at"]:
                    continue
                if old:
                    t = old["observed_at"]
                    stop = min(now, t + max_gap)
                    while t < stop:
                        hour = int(t // 3600 * 3600)
                        end = min(stop, hour + 3600)
                        secs = end - t
                        c.execute("""INSERT INTO quota_hour VALUES (?,?,?,?,?,?)
                            ON CONFLICT(hour,quota_id) DO UPDATE SET quota_name=excluded.quota_name,
                                observed_s=observed_s+excluded.observed_s,
                                capacity_gpu_s=capacity_gpu_s+excluded.capacity_gpu_s,
                                used_gpu_s=used_gpu_s+excluded.used_gpu_s""",
                            (hour, qid, old["quota_name"], secs, old["capacity"] * secs, old["used"] * secs))
                        t = end
                c.execute("INSERT OR REPLACE INTO quota_cursor VALUES (?,?,?,?,?)",
                          (qid, q.get("quota_name"), now, q["gpu_capacity"], q["gpu_used"]))
            for qid in previous.keys() - valid.keys():
                c.execute("DELETE FROM quota_cursor WHERE quota_id=?", (qid,))
            c.execute("DELETE FROM quota_hour WHERE hour < ?", (now - USAGE_RETENTION_S,))

    @staticmethod
    def _record_quota_presence(c, quotas, now, max_gap, complete):
        """Only a complete successful snapshot establishes that an ID is absent."""
        old = c.execute("SELECT observed_at,payload FROM quota_presence_cursor WHERE id=1").fetchone()
        if old and now <= old["observed_at"]:
            return
        if not complete:
            c.execute("DELETE FROM quota_presence_cursor WHERE id=1")
        else:
            ids = sorted({q["quota_id"] for q in quotas})
            if any(not isinstance(qid, str) or not qid for qid in ids) or len(ids) > 32:
                raise ValueError("invalid quota presence snapshot")
            if old:
                t = old["observed_at"]
                stop = min(now, t + max_gap)
                previous_ids = ["", *json.loads(old["payload"])]
                while t < stop:
                    hour = int(t // 3600 * 3600)
                    end = min(stop, hour + 3600)
                    c.executemany("""INSERT INTO quota_presence_hour VALUES (?,?,?)
                        ON CONFLICT(hour,quota_id) DO UPDATE SET present_s=present_s+excluded.present_s""",
                        [(hour, qid, end - t) for qid in previous_ids])
                    t = end
            c.execute("INSERT OR REPLACE INTO quota_presence_cursor VALUES (1,?,?)", (now, json.dumps(ids)))
        for table in ("quota_presence_hour", "quota_absence_override"):
            c.execute(f"DELETE FROM {table} WHERE hour < ?", (now - USAGE_RETENTION_S,))

    def quota_coverage(self, since, until, *, observed_until=None):
        """Exclude known absence, retaining failures and unobserved history as unknown.

        A newly discovered quota was absent in earlier complete snapshots even if
        its ID was not yet known. Old databases retain the conservative full window.
        """
        observed_until = until if observed_until is None else observed_until
        result = {"known_s": 0, "present_s": {}, "historical_absent_s": {}}
        with self.connect() as c:
            for table, column, target in (("quota_presence_hour", "present_s", "present_s"),
                                           ("quota_absence_override", "absent_s", "historical_absent_s")):
                if not c.execute("SELECT 1 FROM sqlite_master WHERE name=?", (table,)).fetchone():
                    continue
                cte, params = _window_cte(table, since, until, observed_until)
                rows = c.execute(cte + f"""SELECT quota_id, SUM({column} * weight) seconds
                    FROM weighted WHERE weight > 0 GROUP BY quota_id LIMIT 1000""", params).fetchall()
                result[target] = {r["quota_id"]: r["seconds"] for r in rows}
            result["known_s"] = result["present_s"].pop("", 0)
        return result

    def record_cluster_usage(self, summary, now, max_gap):
        """Time-integrate bounded observations; no retrospective capacity or donor inference."""
        cap = summary.get("physical_gpus")
        valid = summary.get("cluster_snapshot_fresh") and cap is not None and cap > 0
        with self.connect() as c:
            old = c.execute("SELECT observed_at,payload FROM cluster_cursor WHERE id=1").fetchone()
            if not valid:
                c.execute("DELETE FROM cluster_cursor WHERE id=1")
                return
            if old and now <= old["observed_at"]:
                return
            task = summary.get("pool_task_effective_gpus")
            values = [1, cap, summary.get("cluster_known_gpus", 0), summary.get("cluster_effective_gpus", 0),
                      int(task is not None), cap if task is not None else 0,
                      summary.get("pool_scheduled_gpus", 0) if task is not None else 0, task or 0]
            if old:
                t = old["observed_at"]
                stop = min(now, t + max_gap)
                previous = json.loads(old["payload"])
                while t < stop:
                    hour = int(t // 3600 * 3600)
                    end = min(stop, hour + 3600)
                    c.execute("""INSERT INTO cluster_hour VALUES (?,?,?,?,?,?,?,?,?)
                        ON CONFLICT(hour) DO UPDATE SET observed_s=observed_s+excluded.observed_s,
                            capacity_gpu_s=capacity_gpu_s+excluded.capacity_gpu_s,
                            known_gpu_s=known_gpu_s+excluded.known_gpu_s,
                            physical_effective_gpu_s=physical_effective_gpu_s+excluded.physical_effective_gpu_s,
                            task_valid_s=task_valid_s+excluded.task_valid_s,
                            task_capacity_gpu_s=task_capacity_gpu_s+excluded.task_capacity_gpu_s,
                            task_occupied_gpu_s=task_occupied_gpu_s+excluded.task_occupied_gpu_s,
                            task_effective_gpu_s=task_effective_gpu_s+excluded.task_effective_gpu_s""",
                        (hour, *(v * (end-t) for v in previous)))
                    t = end
            c.execute("INSERT OR REPLACE INTO cluster_cursor VALUES (1,?,?)", (now, json.dumps(values)))
            c.execute("DELETE FROM cluster_hour WHERE hour < ?", (now - USAGE_RETENTION_S,))

    def cluster_ranking(self, since, until, *, observed_until=None):
        names = ("observed_s", "capacity_gpu_s", "known_gpu_s", "physical_effective_gpu_s", "task_valid_s",
                 "task_capacity_gpu_s", "task_occupied_gpu_s", "task_effective_gpu_s")
        result = {name: 0 for name in names} | {"first_hour": None}
        with self.connect() as c:
            if c.execute("SELECT 1 FROM sqlite_master WHERE name='cluster_hour'").fetchone():
                cte, params = _window_cte("cluster_hour", since, until, until if observed_until is None else observed_until)
                row = c.execute(cte + "SELECT MIN(hour) first_hour," + ",".join(
                    f"SUM({name} * weight) {name}" for name in names) + " FROM weighted WHERE weight > 0", params).fetchone()
                result = {name: row[name] or 0 for name in names} | {"first_hour": row["first_hour"]}
        r = result
        ratio = lambda numerator, denominator: numerator / denominator * 100 if denominator else None
        return {"first_hour": r["first_hour"], "scope": "monitored_workspace_workloads_over_physical_pool",
                "observed_hours": r["observed_s"] / 3600,
                "capacity_gpu_hours": r["capacity_gpu_s"] / 3600,
                "known_gpu_hours": r["known_gpu_s"] / 3600,
                "physical_metric_coverage_pct": ratio(r["known_gpu_s"], r["capacity_gpu_s"]),
                "physical_utilization_pct": ratio(r["physical_effective_gpu_s"], r["capacity_gpu_s"])
                    if abs(r["known_gpu_s"] - r["capacity_gpu_s"]) < 1e-6 else None,
                "known_part_utilization_pct": ratio(r["physical_effective_gpu_s"], r["known_gpu_s"]),
                "task_utilization_estimate_pct": ratio(r["task_effective_gpu_s"], r["task_capacity_gpu_s"]),
                "task_occupancy_pct": ratio(r["task_occupied_gpu_s"], r["task_capacity_gpu_s"]),
                "task_estimate_hours": r["task_valid_s"] / 3600,
                "task_estimate_coverage_pct": ratio(r["task_valid_s"], until-since),
                "task_capacity_gpu_hours": r["task_capacity_gpu_s"] / 3600,
                "task_occupied_gpu_hours": r["task_occupied_gpu_s"] / 3600,
                "task_effective_gpu_hours": r["task_effective_gpu_s"] / 3600}

    def quota_ranking(self, since, until, *, observed_until=None):
        observed_until = until if observed_until is None else observed_until
        with self.connect() as c:
            # Older databases can still be read during a rolling deployment.
            if not c.execute("SELECT 1 FROM sqlite_master WHERE name='quota_hour'").fetchone():
                return []
            cte, params = _window_cte("quota_hour", since, until, observed_until)
            rows = c.execute(cte + """SELECT quota_id, MAX(quota_name) quota_name, MIN(hour) first_hour,
                SUM(observed_s * weight) observed_s, SUM(capacity_gpu_s * weight) capacity_gpu_s, SUM(used_gpu_s * weight) used_gpu_s
                FROM weighted WHERE weight > 0 GROUP BY quota_id LIMIT 1000""", params).fetchall()
        return [dict(r) for r in rows]

    def ranking(self, now, window_s, *, since=None, group_by="user", observed_until=None):
        observed_until = now if observed_until is None else observed_until
        since = now - window_s if since is None else since
        grouping = "user_id, quota_id" if group_by == "user" else "quota_id"
        with self.connect() as c:
            cte, params = _window_cte("usage_hour", since, now, observed_until)
            rows = c.execute(cte + f"""SELECT user_id, MAX(user_name) AS user_name, quota_id,
                    SUM(gpu_s * weight) gpu_s, SUM(oversold_gpu_s * weight) oversold_gpu_s, SUM(cpu_s * weight) cpu_s, SUM(mem_gib_s * weight) mem_gib_s,
                    SUM(CASE WHEN compute_n > 0 THEN MIN(gpu_s, compute_n * 60.0) * weight * compute_sum / compute_n / 100 END) effective_gpu_s,
                    SUM(CASE WHEN compute_n > 0 THEN MIN(gpu_s, compute_n * 60.0) * weight END) measured_gpu_s,
                    SUM(compute_sum * weight) compute_sum, SUM(compute_n * weight) compute_n, SUM(gmem_sum * weight) gmem_sum, SUM(gmem_n * weight) gmem_n,
                    SUM(cpu_util_sum * weight) cpu_util_sum, SUM(cpu_util_n * weight) cpu_util_n,
                    SUM(ram_util_sum * weight) ram_util_sum, SUM(ram_util_n * weight) ram_util_n,
                    COUNT(DISTINCT workload_id) workloads
                FROM weighted WHERE weight > 0 GROUP BY {grouping} LIMIT 5001""", params).fetchall()
            first = c.execute("SELECT MIN(hour) FROM usage_hour").fetchone()[0]
        return {"since": since, "first_hour": first, "rows": [dict(r) for r in rows[:5000]],
                "truncated": len(rows) > 5000}
