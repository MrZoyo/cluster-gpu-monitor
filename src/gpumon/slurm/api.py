from __future__ import annotations

import logging
import sqlite3
import time
from datetime import datetime, timedelta
from functools import partial
from zoneinfo import ZoneInfo

from fastapi import APIRouter, HTTPException, Query, Response

from ..api.deps import mask_username
from ..api.query_control import bounded_query
from ..config import load_settings
from .accounting import usage_ranking
from .config import SlurmSettings, load_slurm_settings
from .store import ACCOUNTING_RETENTION_S, MAX_RANKING_ROWS, SlurmStore
from .view import overview, service_tier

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


def accounting_state(snapshot, failed: bool, now: int, max_age: int) -> str:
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
        snapshot, failed, _ = store.latest(cluster.id)
        state = accounting_state(snapshot, failed, now, cfg.stale_after_s)
        rows = store.finished(cluster.id, now - ACCOUNTING_RETENTION_S, limit + 1,
                              until=now, terminal_only=True)
        jobs = []
        for item, conflict in rows[:limit]:
            if not conflict:
                item["user"] = mask_username(item["user"])
                if cluster.idle_time_qos:
                    item["service"] = service_tier(item.get("qos"), cluster.idle_time_qos)
                jobs.append(item)
        # Same zone as the ranking windows; the page groups finished jobs by day in it.
        return {"jobs": jobs, "truncated": len(rows) > limit, "state": state,
                "timezone": cfg.ranking_timezone}
    except (sqlite3.Error, OSError, ValueError):
        raise HTTPException(503, "Slurm history unavailable") from None


def ranking_report(store: SlurmStore, cluster_id: str, cfg: SlurmSettings, now: int, window: str) -> dict:
    """Return one reporting window. The Web masks names before returning this result."""
    local = datetime.fromtimestamp(now, ZoneInfo(cfg.ranking_timezone))
    monday = (local - timedelta(days=local.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
    since = int((monday - timedelta(days=7) if window == "last_week" else monday).timestamp())
    until = int(monday.timestamp()) if window == "last_week" else now
    snapshot, failed, coverage, rows = store.ranking_data(cluster_id, since, until, now, current=window == "week")
    source_state = accounting_state(snapshot, failed, now, cfg.stale_after_s)
    state = "partial" if source_state == "ok" and coverage["state"] != "complete" else source_state
    if len(rows) > MAX_RANKING_ROWS:
        raise HTTPException(503, "Slurm accounting range exceeded")
    idle_time_qos = next(cluster.idle_time_qos for cluster in cfg.clusters if cluster.id == cluster_id)
    result = usage_ranking((row for row, conflict in rows if not conflict), since=since, until=until,
                           service_for_qos=partial(service_tier, idle_time_qos=idle_time_qos) if idle_time_qos else None)
    result["conflicts"] = sum(conflict for _, conflict in rows)
    # A rolling sacct query can include rows already stored. Its omissions are
    # neither unique missing allocations nor necessarily in the requested week.
    source = snapshot.sources.get("accounting") if snapshot else None
    result.update(window=window, timezone=cfg.ranking_timezone, completed_only=True, state=state,
                  source_state=source_state, coverage=coverage,
                  latest_query=source.model_dump() if source else None)
    return result


@router.get("/{cluster_id}/ranking")
@bounded_query
def slurm_ranking(cluster_id: str, response: Response, window: str = Query(default="week", pattern=r"^(week|last_week)$")):
    response.headers["Cache-Control"] = "no-store"
    cfg, cluster = cluster_settings(cluster_id)
    if not cluster.ranking_enabled:
        raise HTTPException(404, "Slurm ranking disabled")
    try:
        result = ranking_report(monitor_store(cfg), cluster.id, cfg, int(time.time()), window)
        for row in result["users"]:
            row["name"] = mask_username(row["name"])
        return result
    except (sqlite3.Error, OSError, ValueError):
        raise HTTPException(503, "Slurm ranking unavailable") from None
