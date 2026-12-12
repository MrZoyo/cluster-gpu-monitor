from __future__ import annotations

import logging
import sqlite3
import time
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query, Response

from ..api.deps import mask_username
from ..api.query_control import bounded_query
from ..config import load_settings
from .accounting import usage_ranking
from .config import SlurmSettings, load_slurm_settings
from .store import ACCOUNTING_RETENTION_S, MAX_RANKING_ROWS, SlurmStore
from .view import overview

router = APIRouter(prefix="/api/slurm", tags=["slurm"])
log = logging.getLogger(__name__)


def enabled() -> bool:
    try:
        return load_slurm_settings().enabled
    except (ValueError, OSError):
        log.warning("Invalid Slurm config; Slurm API stays disabled")
        return False


def settings() -> SlurmSettings:
    try:
        cfg = load_slurm_settings()
    except (ValueError, OSError):
        raise HTTPException(503, "Slurm configuration unavailable") from None
    if not cfg.enabled:
        raise HTTPException(404, "Slurm disabled")
    return cfg


def cluster_settings(cluster_id: str):
    cfg = settings()
    for cluster in cfg.clusters:
        if cluster.id == cluster_id:
            return cfg, cluster
    raise HTTPException(404, "Unknown Slurm cluster")


def monitor_store(cfg: SlurmSettings) -> SlurmStore:
    return SlurmStore(cfg.db_path, query_timeout_s=load_settings().web.query_timeout_s)


def accounting_state(store: SlurmStore, cluster_id: str, now: int, max_age: int) -> str:
    snapshot, failed, _ = store.latest(cluster_id)
    if snapshot is None:
        return "error" if failed else "waiting"
    source = snapshot.sources.get("accounting")
    if source is None or source.state == "disabled":
        return "disabled"
    if source.state == "error":
        return "error"
    if source.at is None or not -30 <= now - source.at <= max_age:
        return "stale"
    return "partial" if failed else source.state


@router.get("/status")
def slurm_status(response: Response):
    response.headers["Cache-Control"] = "no-store"
    cfg = settings()
    return {"enabled": True, "poll_interval_s": cfg.poll_interval_s,
            "clusters": [{"id": cluster.id, "name": cluster.name} for cluster in cfg.clusters]}


@router.get("/{cluster_id}/overview")
@bounded_query
def slurm_overview(cluster_id: str, response: Response):
    response.headers["Cache-Control"] = "no-store"
    cfg, cluster = cluster_settings(cluster_id)
    try:
        snapshot, failed, idle = monitor_store(cfg).latest(cluster.id)
        result = overview(cluster, snapshot, failed, idle, int(time.time()), cfg.stale_after_s)
        for job in result.get("jobs", []):
            job["user"] = mask_username(job["user"])
        return result
    except (sqlite3.Error, OSError, ValueError):
        raise HTTPException(503, "Slurm snapshot unavailable") from None


@router.get("/{cluster_id}/series")
@bounded_query
def slurm_series(cluster_id: str, response: Response,
                 hours: int = Query(default=1, ge=1, le=24),
                 node: str | None = Query(default=None, min_length=1, max_length=160),
                 index: int | None = Query(default=None, ge=0, le=1023),
                 job: str | None = Query(default=None, min_length=1, max_length=160)):
    response.headers["Cache-Control"] = "no-store"
    cfg, cluster = cluster_settings(cluster_id)
    if index is not None and node is None:
        raise HTTPException(422, "A card index requires a node")
    interval = cluster.interval_s or cfg.poll_interval_s
    try:
        store = monitor_store(cfg)
        job_start = None
        if job is not None:
            snapshot, _, _ = store.latest(cluster.id)
            record = next((record for record in snapshot.jobs if record.id == job), None) if snapshot else None
            if record is None or record.started_at is None:
                return {"points": [], "truncated": False, "interval_s": interval}
            job_start = record.started_at
        since = int(time.time()) - min(hours, cfg.retention_hours) * 3600
        return {**store.series(cluster.id, since, node=node, index=index, job=job, job_start=job_start),
                "interval_s": interval}
    except (sqlite3.Error, OSError, ValueError):
        raise HTTPException(503, "Slurm series unavailable") from None


@router.get("/{cluster_id}/history")
@bounded_query
def slurm_history(cluster_id: str, response: Response,
                  limit: int = Query(default=200, ge=1, le=1000)):
    response.headers["Cache-Control"] = "no-store"
    cfg, cluster = cluster_settings(cluster_id)
    if not cluster.history_enabled:
        raise HTTPException(404, "Slurm history disabled")
    try:
        now = int(time.time())
        store = monitor_store(cfg)
        state = accounting_state(store, cluster.id, now, cfg.stale_after_s)
        rows = store.finished(cluster.id, now - ACCOUNTING_RETENTION_S, limit + 1,
                              until=now, terminal_only=True)
        jobs = []
        for item, conflict in rows[:limit]:
            if not conflict:
                item["user"] = mask_username(item["user"])
                jobs.append(item)
        # Same zone as the ranking windows; the page groups finished jobs by day in it.
        return {"jobs": jobs, "truncated": len(rows) > limit, "state": state,
                "timezone": cfg.ranking_timezone}
    except (sqlite3.Error, OSError, ValueError):
        raise HTTPException(503, "Slurm history unavailable") from None


@router.get("/{cluster_id}/ranking")
@bounded_query
def slurm_ranking(cluster_id: str, response: Response, window: str = Query(default="week", pattern=r"^(week|last_week)$")):
    response.headers["Cache-Control"] = "no-store"
    cfg, cluster = cluster_settings(cluster_id)
    if not cluster.ranking_enabled:
        raise HTTPException(404, "Slurm ranking disabled")
    now = datetime.now(ZoneInfo(cfg.ranking_timezone))
    monday = (now - timedelta(days=now.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
    since = monday - timedelta(days=7) if window == "last_week" else monday
    until = monday if window == "last_week" else now
    try:
        store = monitor_store(cfg)
        state = accounting_state(store, cluster.id, int(now.timestamp()), cfg.stale_after_s)
        rows = store.finished(cluster.id, int(since.timestamp()), MAX_RANKING_ROWS + 1, until=int(now.timestamp()))
        if len(rows) > MAX_RANKING_ROWS:
            raise HTTPException(503, "Slurm accounting range exceeded")
        result = usage_ranking([row for row, conflict in rows if not conflict],
                               since=int(since.timestamp()), until=int(until.timestamp()))
        for row in result["users"]:
            row["name"] = mask_username(row["name"])
        result["conflicts"] = sum(conflict for _, conflict in rows)
        result.update(window=window, timezone=cfg.ranking_timezone, completed_only=True, state=state)
        return result
    except (sqlite3.Error, OSError, ValueError):
        raise HTTPException(503, "Slurm ranking unavailable") from None
