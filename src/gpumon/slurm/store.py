from __future__ import annotations

import json
import sqlite3
import threading
import time
from contextlib import closing, contextmanager
from pathlib import Path

from .accounting import TERMINAL_STATES
from .config import ClusterSettings, SlurmSettings
from .idle import update_idle
from .model import Snapshot, Source
from .view import has_state, placements, sample_for_job, source_age, summarize

ACCOUNTING_RETENTION_S = 32 * 86400
MAX_SERIES_ROWS = 20_000
MAX_RANKING_ROWS = 50_000

SCHEMA = """
CREATE TABLE IF NOT EXISTS snapshots (
    cluster TEXT PRIMARY KEY, ts INTEGER NOT NULL, payload TEXT NOT NULL,
    idle TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS fetch_status (
    cluster TEXT PRIMARY KEY, failed INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS trend (
    cluster TEXT NOT NULL, ts INTEGER NOT NULL, total_gpus INTEGER, allocated_gpus INTEGER,
    total_cpus INTEGER, allocated_cpus INTEGER, running INTEGER, pending INTEGER,
    PRIMARY KEY (cluster, ts)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS card_metrics (
    cluster TEXT NOT NULL, node TEXT NOT NULL, card_index INTEGER NOT NULL, ts INTEGER NOT NULL,
    job TEXT, job_start INTEGER, compute_pct REAL, memory_used_mib REAL, memory_total_mib REAL,
    PRIMARY KEY (cluster, node, card_index, ts)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS slurm_metrics_node ON card_metrics(cluster, node, ts);
CREATE INDEX IF NOT EXISTS slurm_metrics_job_node ON card_metrics(cluster, job, job_start, node, ts) WHERE job IS NOT NULL;
CREATE INDEX IF NOT EXISTS slurm_metrics_job ON card_metrics(cluster, job, job_start, ts) WHERE job IS NOT NULL;
CREATE INDEX IF NOT EXISTS slurm_metrics_age ON card_metrics(cluster, ts);
CREATE TABLE IF NOT EXISTS finished (
    cluster TEXT NOT NULL, allocation_id TEXT NOT NULL, ended_at INTEGER NOT NULL,
    payload TEXT NOT NULL, terminal INTEGER NOT NULL, conflict INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (cluster, allocation_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS slurm_finished_end ON finished(cluster, ended_at);
CREATE INDEX IF NOT EXISTS slurm_finished_terminal ON finished(cluster, ended_at) WHERE terminal=1 AND conflict=0;
CREATE TABLE IF NOT EXISTS accounting_ranges (
    cluster TEXT NOT NULL, truncated INTEGER NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
    PRIMARY KEY (cluster, truncated, last_at)
) WITHOUT ROWID;
"""


class SlurmStore:
    """Snapshots in one SQLite database: the collector writes, the Web reads with mode=ro.

    Every write goes through one connection that stays open for the life of the store, shared
    by the collector's threads under a lock. Closing the last connection deletes the -wal and
    -shm files, and a mode=ro reader that cannot create them then fails. Readers never open it.
    """

    def __init__(self, path: Path, *, query_timeout_s: float = 2):
        self.path = path
        self.query_timeout_s = query_timeout_s
        self._writer: sqlite3.Connection | None = None
        self._lock = threading.RLock()

    @contextmanager
    def reader(self):
        with closing(sqlite3.connect(self.path.resolve().as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA query_only=ON")
            deadline = time.monotonic() + self.query_timeout_s
            db.set_progress_handler(lambda: time.monotonic() > deadline, 1_000)
            db.execute("BEGIN")
            yield db

    def _connection(self) -> sqlite3.Connection:
        # Called with self._lock held.
        if self._writer is None:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self._writer = sqlite3.connect(self.path, timeout=3, check_same_thread=False)
        return self._writer

    @contextmanager
    def writer(self):
        with self._lock:
            db = self._connection()
            with db:
                db.execute("BEGIN IMMEDIATE")
                yield db

    def init(self):
        with self._lock:
            db = self._connection()
            with db:
                db.execute("PRAGMA journal_mode=WAL")
                db.executescript(SCHEMA)

    def close(self):
        """Close the writer; as the last connection, this removes the -wal and -shm files."""
        with self._lock:
            if self._writer is not None:
                self._writer.close()
                self._writer = None

    def mark_failure(self, cluster: str):
        with self.writer() as db:
            db.execute("INSERT OR REPLACE INTO fetch_status VALUES (?, 1)", (cluster,))

    def ingest(self, snapshot: Snapshot, cluster: ClusterSettings, settings: SlurmSettings) -> bool:
        """Store a snapshot newer than the last one; return False when it is not newer."""
        ts = snapshot.collected_at
        with self.writer() as db:
            prev = db.execute("SELECT ts, idle FROM snapshots WHERE cluster=?", (cluster.id,)).fetchone()
            if prev and ts <= prev[0]:
                if ts == prev[0]:
                    db.execute("INSERT OR REPLACE INTO fetch_status VALUES (?, 0)", (cluster.id,))
                return False
            placements_now = (
                placements(snapshot) if source_age(snapshot, "jobs", ts, settings.stale_after_s) else {}
            )
            metrics, cards = _metrics(snapshot, placements_now, settings.stale_after_s)
            idle = {}
            if cluster.idle_enabled:
                previous = json.loads(prev[1]) if prev else {}
                idle = _idle(snapshot, placements_now, cards, previous, prev[0] if prev else 0, settings, cluster)
            data = snapshot.model_dump_json(exclude={"finished"})
            db.execute("INSERT OR REPLACE INTO snapshots VALUES (?, ?, ?, ?)",
                       (cluster.id, ts, data, json.dumps(idle, separators=(",", ":"))))
            db.execute("INSERT OR REPLACE INTO fetch_status VALUES (?, 0)", (cluster.id,))
            trend = summarize(snapshot, ts, settings.stale_after_s)
            db.execute("INSERT INTO trend VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                       (cluster.id, ts, trend["total_gpus"], trend["allocated_gpus"],
                        trend["total_cpus"], trend["allocated_cpus"], trend["running"], trend["pending"]))
            db.executemany("INSERT OR IGNORE INTO card_metrics VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)", metrics)
            if (cluster.history_enabled or cluster.ranking_enabled) and source_age(
                    snapshot, "accounting", ts, settings.stale_after_s):
                db.executemany("""
                    INSERT INTO finished(cluster, allocation_id, ended_at, payload, terminal) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(cluster, allocation_id) DO UPDATE SET
                        conflict = (finished.conflict OR finished.payload <> excluded.payload)
                    """, ((cluster.id, job.allocation_id, job.ended_at, job.model_dump_json(), job.state in TERMINAL_STATES)
                          for job in snapshot.finished if ts - ACCOUNTING_RETENTION_S <= job.ended_at <= ts + 30))
                _record_window(db, cluster.id, snapshot.sources["accounting"])
            cutoff = ts - settings.retention_hours * 3600
            db.execute("DELETE FROM trend WHERE cluster=? AND ts<?", (cluster.id, cutoff))
            db.execute("DELETE FROM card_metrics WHERE cluster=? AND ts<?", (cluster.id, cutoff))
            db.execute("DELETE FROM finished WHERE cluster=? AND ended_at<?",
                       (cluster.id, ts - ACCOUNTING_RETENTION_S))
            for truncated in (0, 1):
                db.execute("DELETE FROM accounting_ranges WHERE cluster=? AND truncated=? AND last_at<?",
                           (cluster.id, truncated, ts - ACCOUNTING_RETENTION_S))
        return True

    def latest(self, cluster: str) -> tuple[Snapshot | None, bool, dict]:
        if not self.path.is_file():
            return None, False, {}
        with self.reader() as db:
            return self._latest(db, cluster)

    @staticmethod
    def _latest(db, cluster):
        status = db.execute("SELECT failed FROM fetch_status WHERE cluster=?", (cluster,)).fetchone()
        row = db.execute("SELECT payload, idle FROM snapshots WHERE cluster=?", (cluster,)).fetchone()
        return (Snapshot.model_validate_json(row["payload"]) if row else None,
                bool(status and status["failed"]), json.loads(row["idle"]) if row else {})

    def series(self, cluster: str, since: int, *, node: str | None = None,
               index: int | None = None, job: str | None = None, job_start: int | None = None) -> dict:
        if not self.path.is_file():
            return {"points": [], "truncated": False}
        with self.reader() as db:
            if node is None and job is None:
                rows = db.execute("SELECT ts, total_gpus, allocated_gpus, total_cpus, allocated_cpus, "
                                  "running, pending FROM trend WHERE cluster=? AND ts>=? ORDER BY ts",
                                  (cluster, since)).fetchall()
            else:
                where = ["cluster=?", "ts>=?"]
                args = [cluster, since]
                for field, value in (("job", job), ("job_start", job_start), ("node", node), ("card_index", index)):
                    if value is not None:
                        where.append(f"{field}=?")
                        args.append(value)
                rows = db.execute(
                    "SELECT ts, node, card_index AS 'index', compute_pct, memory_used_mib, memory_total_mib "
                    "FROM card_metrics WHERE " + " AND ".join(where)
                    + " ORDER BY ts DESC, node, card_index LIMIT ?", (*args, MAX_SERIES_ROWS + 1)
                ).fetchall()
                rows = list(reversed(rows))
        return {"points": [dict(row) for row in rows[-MAX_SERIES_ROWS:]], "truncated": len(rows) > MAX_SERIES_ROWS}

    def finished(self, cluster: str, since: int, limit: int, *, until: int,
                 terminal_only: bool = False) -> list:
        if not self.path.is_file():
            return []
        with self.reader() as db:
            where = "cluster=? AND ended_at>? AND ended_at<=?"
            if terminal_only:
                where += " AND terminal=1 AND conflict=0"
            rows = db.execute("SELECT payload, conflict FROM finished WHERE " + where
                              + " ORDER BY ended_at DESC, allocation_id LIMIT ?",
                              (cluster, since, until, limit)).fetchall()
        return [(json.loads(row["payload"]), bool(row["conflict"])) for row in rows]

    def ranking_data(self, cluster: str, since: int, until: int, now: int, *, current: bool):
        """Read source health, coverage and allocations at the same SQLite snapshot."""
        if not self.path.is_file():
            return None, False, _coverage(None, cluster, None, since, until, current), []
        with self.reader() as db:
            snapshot, failed, _ = self._latest(db, cluster)
            source = snapshot.sources.get("accounting") if snapshot else None
            coverage = _coverage(db, cluster, source, since, until, current)
            # Use the existing end-time index, then check the allocation's start in the
            # stored payload before applying the cap. A job that ended this week may
            # have started last week. A new job this week cannot affect last week's rank.
            rows = db.execute("""
                SELECT payload, conflict FROM finished
                WHERE cluster=? AND ended_at>? AND ended_at<=?
                  AND json_extract(payload, '$.started_at')<?
                LIMIT ?
                """, (cluster, since, now, until, MAX_RANKING_ROWS + 1)).fetchall()
        return snapshot, failed, coverage, [(json.loads(row["payload"]), bool(row["conflict"])) for row in rows]


def _record_window(db, cluster: str, source: Source):
    """Merge touching sacct windows by quality. Replayed sections do not add coverage."""
    if source.state != "ok" or source.lookback_hours is None or source.at is None:
        return
    first, last = source.at - source.lookback_hours * 3600, source.at
    truncated = int(bool(source.omitted and source.card_rows_omitted != 0))
    # Each disjoint interval spans at least one hour, at most 32 days are retained.
    overlap = "cluster=? AND truncated=? AND last_at>=? AND first_at<=?"
    args = (cluster, truncated, first, last)
    left, right = db.execute("SELECT min(first_at), max(last_at) FROM accounting_ranges WHERE " + overlap,
                             args).fetchone()
    if left is not None:
        db.execute("DELETE FROM accounting_ranges WHERE " + overlap, args)
        first, last = min(first, left), max(last, right)
    db.execute("INSERT INTO accounting_ranges VALUES (?, ?, ?, ?)", (cluster, truncated, first, last))


def _coverage(db, cluster: str, source: Source | None, since: int, until: int, current: bool) -> dict:
    # A running week's coverage is assessed through the latest sacct query. A closed
    # week must reach its actual end, even if the latest query predates that boundary.
    through = until
    if current and source and source.at is not None:
        through = min(until, source.at)
    result = {"state": "unknown", "through": None, "truncated": False}
    if not db or not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='accounting_ranges'").fetchone():
        return result  # A read-only Web may be ahead of the writer during an upgrade.
    if through <= since:
        return result
    # Touching clean intervals are merged, so a single one must cover a full window.
    clean = db.execute("""
        SELECT first_at, last_at FROM accounting_ranges
        WHERE cluster=? AND truncated=0 AND last_at>? AND first_at<?
        ORDER BY last_at LIMIT 1
        """, (cluster, since, through)).fetchone()
    if clean and clean["first_at"] <= since and clean["last_at"] >= through:
        return {"state": "complete", "through": through, "truncated": False}
    # A previous cut can have been repaired even if an unrelated gap remains.
    # Consider only the portion of each cut inside the selected week.
    cut = db.execute("""
        SELECT 1 FROM accounting_ranges AS cut
        WHERE cluster=? AND truncated=1 AND last_at>? AND first_at<?
          AND NOT EXISTS (
              SELECT 1 FROM accounting_ranges AS clean
              WHERE clean.cluster=cut.cluster AND clean.truncated=0
                AND clean.last_at>=min(cut.last_at, ?) AND clean.first_at<=max(cut.first_at, ?)
          )
        LIMIT 1
        """, (cluster, since, through, through, since)).fetchone()
    if not clean and not cut:
        return result
    return {"state": "partial", "through": through, "truncated": bool(cut)}


def _metrics(snapshot, placements_now, max_age):
    rows = []
    cards = {}
    for node in snapshot.nodes:
        for card in node.cards:
            ts = card.sampled_at
            if ts is None or not -30 <= snapshot.collected_at - ts <= max_age:
                continue
            values = (card.compute_pct, card.memory_used_mib, card.memory_total_mib)
            if all(value is None for value in values):
                continue
            cards[node.name, card.index] = card
            job = placements_now.get((node.name, card.index))
            if job and not sample_for_job(job, ts):
                job = None
            rows.append((snapshot.cluster_id, node.name, card.index, ts, job.id if job else None,
                         job.started_at if job else None, *values))
    return rows, cards


def _samples(status: dict) -> dict:
    # The sample time last used per card, keyed "node/index"; node names never contain a slash.
    # State written before these were kept has no such key, and keeps none until a new observation.
    return {"_samples": status["_samples"]} if "_samples" in status else {}


def _idle(snapshot, placements_now, cards, previous, prev_ts, settings, cluster):
    jobs = snapshot.sources.get("jobs")
    all_jobs = snapshot.jobs_complete and jobs is not None and jobs.state == "ok"
    interval = cluster.interval_s or settings.poll_interval_s
    # A pulled snapshot holds only cards read for it; pushed samples may predate the previous envelope.
    floor = 0 if cluster.inbox else prev_ts
    # A missing queue response is an observation gap, not evidence that an allocation ended.
    result = {} if all_jobs else {
        job_id: {**update_idle(status, started_at=status["_started_at"], ts=snapshot.collected_at,
                               observed=None, max_gap_s=2 * interval), "_seen_at": status["_seen_at"],
                 **_samples(status)}
        for job_id, status in previous.items()
        if snapshot.collected_at - status["_seen_at"] <= settings.stale_after_s
    }
    for job in snapshot.jobs:
        if not has_state(job, "RUNNING") or not job.allocated_gpus:
            continue
        mapped = [(f"{card.node}/{card.index}", cards.get((card.node, card.index))) for card in job.assigned_cards
                  if (owner := placements_now.get((card.node, card.index))) and owner.id == job.id]
        before = previous.get(job.id)
        used, job_floor, legacy = {}, floor, False
        if before is not None and before["_started_at"] == job.started_at:
            # Without per-card times, the old rule decides: only samples newer than the last snapshot.
            legacy = "_samples" not in before
            used, job_floor = ({}, prev_ts) if legacy else (before["_samples"], floor)
        # Without memory figures, or when told to, a card counts as used by its compute utilization alone.
        memory = cluster.idle_uses_memory
        observed = None
        if all_jobs and len(mapped) == job.allocated_gpus and len(mapped) == len(job.assigned_cards) and all(
                card is not None and card.sampled_at > max(job_floor, used.get(key, 0))
                # Idle time accrues by snapshot time, so evidence older than the gap would overstate it.
                and snapshot.collected_at - card.sampled_at <= 2 * interval
                and sample_for_job(job, card.sampled_at)
                and card.compute_pct is not None and (card.memory_used_mib is not None or not memory)
                for key, card in mapped):
            observed = any(card.compute_pct > 0 or (memory and card.memory_used_mib > 0) for _, card in mapped)
            used = {key: card.sampled_at for key, card in mapped}
        # A pushed observation dates from its oldest sample, which may be well before the envelope.
        evidence_at = min(used.values()) if cluster.inbox and observed is not None and used else None
        result[job.id] = update_idle(previous.get(job.id), started_at=job.started_at, ts=snapshot.collected_at,
                                     observed=observed, max_gap_s=2 * interval, evidence_at=evidence_at)
        result[job.id]["_seen_at"] = snapshot.collected_at
        if observed is not None or not legacy:
            result[job.id]["_samples"] = used
    return result
