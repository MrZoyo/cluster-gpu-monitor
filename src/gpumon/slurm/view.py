from __future__ import annotations

from collections import Counter

from .config import ClusterSettings
from .model import Job, Snapshot

# These are allocation lifecycle states. Suspended and completing jobs may still hold cards.
ALLOCATED_STATES = {"RUNNING", "COMPLETING", "CONFIGURING", "SUSPENDED", "STOPPED"}


def has_state(job: Job, state: str) -> bool:
    return state in job.state.upper().replace("+", ",").split(",")


def service_tier(qos: str | None, idle_time_qos: tuple[str, ...], *, pending: bool = False) -> str:
    """Only queued jobs can advertise a choice of services."""
    names = {name.strip() for name in (qos or "").split(",")}
    if any(name.lower() in {"", "(null)", "none", "n/a", "unknown"} for name in names):
        return "unknown"
    if not pending and len(names) != 1:
        return "unknown"
    idle = names.intersection(idle_time_qos)
    if not idle:
        return "regular"
    return "idle_time" if idle == names else "either"


def _idle_time_gpus(view: dict) -> int | None:
    """Count allocations even without telemetry, only when the two scheduler totals agree."""
    total = view["summary"]["allocated_gpus"]
    if not view["jobs_complete"] or total is None:
        return None
    held = borrowed = 0
    for job in view["jobs"]:
        states = set(job["state"].upper().replace("+", ",").split(","))
        if not states.intersection(ALLOCATED_STATES):
            continue
        cards = job["allocated_gpus"]
        if cards is None or (cards and job["service"] not in {"regular", "idle_time"}):
            return None
        held += cards
        if job["service"] == "idle_time":
            borrowed += cards
    return borrowed if held == total else None


def placements(snapshot: Snapshot) -> dict[tuple[str, int], Job]:
    """Keep only unambiguous placement supplied by the controller source."""
    jobs = [job for job in snapshot.jobs if any(has_state(job, state) for state in ALLOCATED_STATES)]
    candidates = [(card.node, card.index, job) for job in jobs for card in job.assigned_cards
                  if card.node in job.nodes]
    counts = Counter((node, index) for node, index, _ in candidates)
    return {(node, index): job for node, index, job in candidates if counts[node, index] == 1}


def sample_for_job(job: Job, sampled_at: int | None) -> bool:
    """A placement can be current even though the last reading predates this attempt."""
    return sampled_at is not None and job.started_at is not None and sampled_at >= job.started_at


def source_age(snapshot: Snapshot, key: str, now: int, max_age: int) -> bool:
    source = snapshot.sources.get(key)
    return (source is not None and source.state in {"ok", "partial"}
            and source.at is not None and -30 <= now - source.at <= max_age)


def summarize(snapshot: Snapshot, now: int, max_age: int) -> dict:
    def total(field):
        counts = [getattr(node, field) for node in snapshot.nodes]
        return sum(counts) if nodes_fresh and all(count is not None for count in counts) else None

    def queue(key, state):
        # A pushed snapshot that left records out carries the queue's true totals.
        known = getattr(snapshot.sources.get("jobs"), key, None)
        return known if known is not None else sum(has_state(job, state) for job in snapshot.jobs)

    nodes_fresh = source_age(snapshot, "nodes", now, max_age)
    nodes_complete = nodes_fresh and snapshot.sources["nodes"].state == "ok"
    jobs_complete = (snapshot.jobs_complete and source_age(snapshot, "jobs", now, max_age)
                     and snapshot.sources["jobs"].state == "ok")
    samples = [card.compute_pct for node in snapshot.nodes for card in node.cards
               if card.compute_pct is not None and card.sampled_at is not None
               and -30 <= now - card.sampled_at <= max_age]
    return {
        "nodes": len(snapshot.nodes) if nodes_complete else None,
        "total_gpus": total("total_gpus") if nodes_complete else None,
        "allocated_gpus": total("allocated_gpus") if nodes_complete else None,
        "total_cpus": total("total_cpus") if nodes_complete else None,
        "allocated_cpus": total("allocated_cpus") if nodes_complete else None,
        "total_memory_mib": total("total_memory_mib") if nodes_complete else None,
        "allocated_memory_mib": total("allocated_memory_mib") if nodes_complete else None,
        "running": queue("running", "RUNNING") if jobs_complete else None,
        "pending": queue("pending", "PENDING") if jobs_complete else None,
        "compute_pct": round(sum(samples) / len(samples), 2) if samples else None,
        "compute_sampled": len(samples),
    }


def cluster_info(cluster: ClusterSettings) -> dict:
    # Like other configurable text, send a plain fallback and the full translations.
    label = cluster.group_label
    return {
        "id": cluster.id, "name": cluster.name,
        "group_label": next(iter(label.values())) if isinstance(label, dict) else label,
        "group_label_i18n": label if isinstance(label, dict) else None,
    }


def overview(cluster: ClusterSettings, snapshot: Snapshot | None, failed: bool,
             idle: dict, now: int, max_age: int) -> dict:
    view = {
        "enabled": True,
        "state": "error" if failed else "waiting",
        "cluster": cluster_info(cluster),
        "features": {"history": cluster.history_enabled, "ranking": cluster.ranking_enabled,
                     "idle": cluster.idle_enabled, "card_memory": cluster.card_memory},
    }
    # Read from the current config on every request, so a link change needs no new collection.
    if docs := cluster.doc_links():
        view["docs"] = docs
    if snapshot is None:
        return view

    data = snapshot.model_dump(exclude={"version", "cluster_id", "finished"})
    sources = data["sources"]
    for key, source in sources.items():
        if source["state"] in {"ok", "partial"} and not source_age(snapshot, key, now, max_age):
            source["state"] = "stale"
    if not (cluster.history_enabled or cluster.ranking_enabled):
        sources.pop("accounting", None)
    alloc = placements(snapshot) if source_age(snapshot, "jobs", now, max_age) else {}
    for node in data["nodes"]:
        for card in node["cards"]:
            card.pop("uuid", None)
            sampled_at = card["sampled_at"]
            fresh = sampled_at is not None and -30 <= now - sampled_at <= max_age
            if not fresh:
                card.update(compute_pct=None, memory_used_mib=None, memory_total_mib=None)
            if owner := alloc.get((node["name"], card["index"])):
                card["job_sample"] = fresh and sample_for_job(owner, sampled_at)
    for record, job in zip(snapshot.jobs, data["jobs"]):
        if cluster.idle_time_qos:
            pending = has_state(record, "PENDING") and not has_state(record, "CONFIGURING")
            job["service"] = service_tier(record.qos, cluster.idle_time_qos, pending=pending)
        job["assigned_cards"] = [
            card for card in job["assigned_cards"]
            if (owner := alloc.get((card["node"], card["index"]))) and owner.id == job["id"]
        ]
        if cluster.idle_enabled and (status := idle.get(job["id"])):
            job["idle"] = {key: status.get(key) for key in ("state", "seconds")}
    if not (-30 <= now - snapshot.collected_at <= max_age):
        state = "stale"
    elif failed:
        state = "partial"
    elif any(s["state"] in {"error", "partial", "stale"} for s in sources.values()):
        state = "partial"
    else:
        state = "ok"
    if state == "stale" or failed or sources.get("telemetry", {}).get("state") in {"error", "stale"}:
        for job in data["jobs"]:
            if "idle" in job:
                job["idle"] = {"state": "unknown", "seconds": None}
    view.update(data, state=state, summary=summarize(snapshot, now, max_age))
    view["jobs_complete"] = bool(snapshot.jobs_complete and sources.get("jobs", {}).get("state") == "ok")
    if cluster.idle_time_qos:
        view["summary"]["idle_time_gpus"] = _idle_time_gpus(view)
    return view
