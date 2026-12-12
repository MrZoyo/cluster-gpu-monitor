"""Derive a current view; historical metric points keep only source dimensions."""
from __future__ import annotations

from .values import number


def source_status(source, now, stale_after):
    age = now - source["fetched_at"] if source.get("fetched_at") is not None else None
    state = source["state"]
    if state in ("ok", "no_data", "partial") and (age is None or age > stale_after):
        state = "stale"
    metric_meta = (source.get("payload") or [{}])[0] if source["name"].startswith("metric:") else {}
    return {k: source.get(k) for k in ("name", "fetched_at", "attempted_at", "total", "error")} | {
        "sampled_at": metric_meta.get("sampled_at"),
        "point_count": metric_meta.get("points"),
        "state": state, "age_s": age, "retained": source["state"] == "error" and source.get("payload") is not None}


def pod_metric_ids(observed, indices):
    """Pair one Pod's physical GPU indexes with its metric GPU dimension.

    CloudMonitor numbers GPUs inside the Pod (0..n-1) wherever the Pod sits on the node, so a
    Pod on physical cards 4-7 reports 0-3. Accept ids equal to the physical indexes, else a
    complete 0..n-1 set paired in ascending order; anything else stays unknown.

    Both branches pair in ascending order, which is an inference: the platform does not
    document per-card order. A wrong order can only swap values between cards of the same Pod;
    sums over the Pod, node or cluster are unaffected as long as all of the Pod's cards are
    counted (not when one of them is excluded, e.g. as a shared card).
    Returns ({physical index: metric id}, paired_by_order); paired_by_order marks the 0..n-1 branch.
    """
    physical = [str(i) for i in indices]
    if observed == set(physical):
        return dict(zip(indices, physical)), False
    local = [str(k) for k in range(len(indices))]
    if observed == set(local):
        return dict(zip(indices, local)), True
    return {}, False


def _status_settings(cfg):
    return [cfg.account_id, cfg.region, cfg.workspace_id, cfg.quota_id,
            cfg.stale_after_s, cfg.job_refresh_s, cfg.degraded_interval_s]


def status(store, cfg, now):
    """Use a collector projection until the first source, sample or mapping can change."""
    rows = store.sources(("_status", "round"))
    cached = rows.get("_status", {}).get("payload")
    current = rows.get("round", {})
    round_info = current.get("payload") or {}
    if (cached and cached["settings"] == _status_settings(cfg)
            and cached["computed_at"] <= now <= cached["valid_until"]
            and cached["round_finished"] == round_info.get("finished_at")
            and cached["round_state"] == current.get("state")):
        # Source ages and scheduler cadence are live even between collector rounds.
        for item in cached["sources"]:
            if item["name"] == "round":
                item.update(source_status(current, now, cfg.stale_after_s))
            elif item["fetched_at"] is not None:
                item["age_s"] = now - item["fetched_at"]
        return {"enabled": True, "state": cached["state"], "sources": cached["sources"],
                "summary": cached["summary"], "baremetal_notice": cfg.baremetal_notice,
                "poll_interval_s": round_info.get("next_interval_s", cfg.poll_interval_s)}
    # Older collectors, an in-progress round, or a stale source. Derive a fresh
    # status without materializing the user list, job details or recent means.
    result = overview(store, cfg, now, summary_only=True)
    return {key: result[key] for key in ("enabled", "state", "sources", "summary",
                                         "baremetal_notice", "poll_interval_s")}


def overview(store, cfg, now, *, summary_only=False):
    # sources() pins the WAL snapshot. New metric batches published during a
    # request must not be joined to the previous request's topology.
    with store.connect() as conn:
        sources = store.sources(conn=conn)
        observed_identity = sources.get("identity", {}).get("payload")
        if observed_identity and observed_identity.get("AccountId") != cfg.account_id:
            raise ValueError("PAI database belongs to a different account")
        metrics = store.latest_metrics(now, conn=conn)
        recent = {} if summary_only else store.recent_means(now, conn=conn)
    payload = lambda name, default: sources.get(name, {}).get("payload") or default
    round_info = payload("round", {})
    names = set(round_info.get("active_sources", sources)) | {"round"}
    # Job details are cached on purpose (strategy and specs rarely change); judge them by their own cadence.
    stale_limit = lambda name: (cfg.job_refresh_s + 2 * cfg.degraded_interval_s) if name.startswith("job:") else cfg.stale_after_s
    statuses = [source_status(s, now, stale_limit(name)) for name, s in sources.items() if name in names]
    by_status = {s["name"]: s for s in statuses}
    fresh = lambda name: by_status.get(name, {}).get("state") == "ok"
    workloads = payload("workloads", [])
    workloads = list({w["WorkloadId"]: dict(w) for w in workloads}.values())
    by_workload = {w["WorkloadId"]: w for w in workloads}
    metric_lookup = {}
    gpu_sets = {}
    for m in metrics:
        source_name = "metric:" + m["workload_id"] + ":" + m["metric"]
        m["fresh"] = fresh(source_name) and now - m["ts"] <= cfg.stale_after_s
        # 10-minute mean beside the latest point: low-utilization flags use it to avoid one-minute noise.
        m["recent_mean"], m["recent_n"] = recent.get(m["series_id"], (None, 0))
        metric_lookup[(m["workload_id"], m["pod"], m["gpu"], m["metric"])] = m
        gpu_sets.setdefault((m["workload_id"], m["pod"], m["metric"]), set()).add(m["gpu"])
    # A Pod runs on one node. When its identity is listed under several nodes, at most the one
    # freshly observed placement may carry its metrics; the others are out of date. Any listing
    # counts, whatever its GPUIndexes look like: an empty or unreadable one is still a second node.
    pod_nodes = {}
    for node in payload("nodes", []):
        for source_name in ("pods:" + node["NodeName"], "pods-borrowed:" + node["NodeName"]):
            for pod in payload(source_name, []):
                identity = (pod.get("WorkloadId"), pod.get("PodName"))
                if all(identity):
                    seen = pod_nodes.setdefault(identity, {})
                    seen[node["NodeName"]] = seen.get(node["NodeName"], False) or fresh(source_name)
    nodes, physical = [], {}
    for node in payload("nodes", []):
        name = node["NodeName"]
        count = number(node["GPU"])
        # Unbounded/unparseable topology must not generate arbitrary cards.
        count = int(count) if count is not None and count <= 128 and count.is_integer() else 0
        cards = [{"index": i, "assignments": [], "compute": None, "memory": None, "metric_gap": None}
                 for i in range(count)]
        pod_sources = ("pods:" + name, "pods-borrowed:" + name)
        source_order = lambda s: (fresh(s), sources[s].get("fetched_at") or 0)
        merged, placements, invalid, unreadable = {}, {}, set(), set()
        mapping_conflict = False
        for source_name in pod_sources:
            for pod in payload(source_name, []):
                raw_indices = pod.get("GPUIndexes") or []
                identity = (pod.get("WorkloadId"), pod.get("PodName"))
                if not isinstance(raw_indices, list):
                    # No cards can be drawn from it, and the Pod's other view cannot be trusted either.
                    mapping_conflict = True
                    unreadable.add(identity)
                    continue
                indices = tuple(sorted({i for i in raw_indices if type(i) is int and 0 <= i < count}))
                malformed = (any(type(i) is not int or not 0 <= i < count for i in raw_indices)
                             or bool(indices and not all(identity)))
                mapping_conflict = mapping_conflict or malformed
                placements.setdefault(identity, set()).add(indices)
                key = (*identity, indices)
                # The valid subset of a malformed placement cannot prove which cards the Pod holds.
                if malformed:
                    invalid.add(key)
                if key not in merged:
                    merged[key] = {**pod, "GPUIndexes": indices, "sources": []}
                elif source_order(source_name) > max(source_order(s) for s in merged[key]["sources"]):
                    merged[key] = {**pod, "GPUIndexes": indices, "sources": merged[key]["sources"]}
                merged[key]["sources"].append(source_name)
        conflicts = {identity for identity, positions in placements.items() if len(positions) > 1}
        mapping_conflict = mapping_conflict or bool(conflicts)
        for key, pod in merged.items():
            indices, identity = pod["GPUIndexes"], key[:2]
            w = by_workload.get(pod.get("WorkloadId"), {})
            # Prefer a current successful observation when both views contain the same Pod.
            observed = max(pod["sources"], key=source_order)
            conflicting = identity in conflicts
            seen = pod_nodes.get(identity, {})
            # Why this Pod's metrics cannot be attached to its cards; None when they can.
            blocked = ("placement_conflict" if conflicting
                       else "invalid_indexes" if key in invalid or identity in unreadable
                       else "several_nodes" if len(seen) > 1 and not (seen.get(name) and sum(seen.values()) == 1)
                       else None)
            paired = {metric: ({}, False) if blocked else pod_metric_ids(gpu_sets.get((*identity, metric)), indices)
                      for metric in ("compute", "memory")}
            gap = blocked or (None if paired["compute"][0] else
                              "id_mismatch" if (*identity, "compute") in gpu_sets else "no_metrics")
            for i in indices:
                assignment = {"workload_id": pod.get("WorkloadId"), "pod": pod.get("PodName"),
                              "owner_id": w.get("UserId"), "owner_name": w.get("UserName"),
                              "quota_id": pod.get("QuotaId") or w.get("QuotaId"),
                              "workspace_id": pod.get("WorkspaceId") or w.get("WorkspaceId"),
                              "borrowed": True if pod_sources[1] in pod["sources"] and fresh(pod_sources[1]) else w.get("oversold"),
                              "phase": pod.get("Phase"),
                              "observed_at": sources[observed].get("fetched_at"),
                              "fresh": fresh(observed) and fresh("workloads") and not conflicting}
                if not any(a["workload_id"] == assignment["workload_id"] and a["pod"] == assignment["pod"]
                           for a in cards[i]["assignments"]):
                    cards[i]["assignments"].append(assignment)
                # Join only when the Pod's metric ids pair one-to-one with its physical cards;
                # partial or foreign id sets leave the physical values unknown.
                for metric in ("compute", "memory"):
                    ids, by_order = paired[metric]
                    m = metric_lookup.get((*identity, ids.get(i), metric))
                    if m:
                        cards[i][metric] = {"value": m["value"], "sampled_at": m["ts"],
                            "recent": m["recent_mean"], "recent_n": m["recent_n"],
                            "pod_gpu": m["gpu"], "by_order": by_order,
                            "fresh": m["fresh"] and assignment["fresh"] and fresh("nodes")}
                if cards[i]["compute"] is None:
                    cards[i]["metric_gap"] = gap
        for card in cards:
            if len(card["assignments"]) > 1:
                card["compute"] = card["memory"] = None
                card["metric_gap"] = "shared_card"
            physical[(name, card["index"])] = card
        mapping_states = [by_status.get(s, {}).get("state", "unknown") for s in pod_sources]
        mapping_state = next((s for s in ("error", "stale", "unknown", "partial", "no_data")
                              if s in mapping_states), "ok")
        nodes.append({**node, "cards": cards,
                      "mapping_state": "conflict" if mapping_conflict else mapping_state,
                      "mapping_conflict": mapping_conflict,
                      "mapped_gpus": sum(bool(c["assignments"]) for c in cards),
                      "borrowed_gpus": sum(any(a["borrowed"] is True for a in c["assignments"]) for c in cards)})
    for w in workloads:
        if not summary_only:
            w["job"] = payload("job:" + w["WorkloadId"], None)
        w["cards"], w["metrics"] = [], []
    for (name, index), card in physical.items():
        for wid in {a["workload_id"] for a in card["assignments"]}:
            if wid in by_workload:
                by_workload[wid]["cards"].append({"node": name, "index": index})
    for metric in metrics:
        if metric["workload_id"] in by_workload:
            by_workload[metric["workload_id"]]["metrics"].append(metric)
    users = []
    for u in (() if summary_only else payload("users", [])):
        own = [w for w in workloads if w.get("UserId") == u["UserId"]]
        running = sum(w["WorkloadStatus"] == "Running" for w in own)
        users.append({**u, "running_workloads": running, "workload_ids": [w["WorkloadId"] for w in own],
                      # Borrowing uses owned pool GPUs but may be absent from the submitting quota accounting.
                      "conflict": u["used_gpu"] == 0 and running > 0 and any(
                          (w["requested_gpu"] or 0) > 0 and not w.get("oversold")
                          for w in own if w["WorkloadStatus"] == "Running")})
    measured = [c["compute"]["value"] for c in physical.values() if c["compute"] and c["compute"]["fresh"]]
    assigned = sum(bool(c["assignments"]) for c in physical.values())
    # Task mean is per observed GPU, including idle-time jobs without physical mapping.
    running_ids = {w["WorkloadId"] for w in workloads if w["WorkloadStatus"] == "Running"
                   and w.get("scheduled") is not False}
    task_values = [m["value"] for m in metrics if m["metric"] == "compute" and m["fresh"]
                   and m["workload_id"] in running_ids and fresh("workloads")]
    # Borrowing is locatable through the explicit Pod view, but an unmatched task
    # can still occupy an unmapped card; incomplete evidence must not become idle.
    def scheduled(w):
        return w.get("scheduled_gpu") if w.get("scheduled_gpu") is not None else w.get("requested_gpu")
    running = [w for w in workloads if w["WorkloadId"] in running_ids]
    unlocated = [w for w in running if scheduled(w) is None or scheduled(w) > len(w["cards"])]
    unlocated_regular = any(w.get("oversold") is not True for w in unlocated)
    counts = [scheduled(w) for w in running]
    expected_gpus = sum(counts) if None not in counts else None
    complete_task_metrics = all(scheduled(w) is not None and scheduled(w) >= 0 and
        sum(m["metric"] == "compute" and m["fresh"] for m in w["metrics"]) == scheduled(w) for w in running)
    outside_workloads = any(a["workload_id"] not in running_ids for c in physical.values() for a in c["assignments"])
    task_estimate_ready = (fresh("nodes") and fresh("workloads") and bool(physical) and
                          complete_task_metrics and not outside_workloads and expected_gpus <= len(physical)
                          and not any(n["mapping_conflict"] for n in nodes)
                          and all(len(c["assignments"]) <= 1 for c in physical.values()))
    # Only confirmed unallocated cards contribute zero. Missing allocated metrics and
    # uncertain allocation remain unknown, never silently reducing the cluster mean.
    cluster_values = []
    unallocated = 0
    for node in nodes:
        # ListNodes.RequestGPU is the ordinary-quota counter. Borrowed placements
        # must not conceal a missing ordinary allocation when checking completeness.
        regular_assigned = sum(any(a["borrowed"] is not True for a in c["assignments"]) for c in node["cards"])
        requested = number(node.get("RequestGPU"))
        mapping_complete = (fresh("nodes") and fresh("workloads") and node["mapping_state"] == "ok"
                            and requested is not None and requested <= regular_assigned)
        free_known = mapping_complete and not unlocated
        node["free_known"] = free_known
        # Original-quota idle cards remain reclaimable while borrowing is unlocated.
        # This is an allocation display hint, never a measured zero for accounting.
        node["possibly_borrowed"] = mapping_complete and bool(unlocated) and not unlocated_regular
        for card in node["cards"]:
            if card["compute"] and card["compute"]["fresh"]:
                cluster_values.append(card["compute"]["value"])
            elif not card["assignments"] and free_known:
                cluster_values.append(0)
                unallocated += 1
    cluster_complete = bool(physical) and len(cluster_values) == len(physical) and fresh("nodes")
    state = "ok"
    if not round_info:
        state = "waiting"
    elif any(s["state"] in ("error", "partial", "stale") for s in statuses):
        state = "partial" if fresh("round") or by_status.get("round", {}).get("state") == "partial" else "stale"
    result = {"enabled": True, "state": state, "now": now,
            "baremetal_notice": cfg.baremetal_notice,
            "region": cfg.region, "workspace_id": cfg.workspace_id, "quota_id": cfg.quota_id,
            "poll_interval_s": round_info.get("next_interval_s", cfg.poll_interval_s),
            "stale_after_s": cfg.stale_after_s, "sources": statuses, "round": round_info,
            "quotas": payload("quotas", []), "nodes": nodes, "workloads": workloads, "users": users,
            "summary": {"physical_gpus": len(physical) if fresh("nodes") else None,
                "mapped_gpus": assigned if fresh("nodes") and all(n["mapping_state"] == "ok" for n in nodes) else None,
                "measured_gpus": len(measured), "metric_denominator": len(physical),
                "compute_mean": sum(measured) / len(measured) if measured else None,
                "task_compute_mean": sum(task_values) / len(task_values) if task_values else None,
                "task_measured_gpus": len(task_values),
                "cluster_compute_mean": sum(cluster_values) / len(physical) if cluster_complete else None,
                "cluster_effective_gpus": sum(cluster_values) / 100,
                "cluster_snapshot_fresh": fresh("nodes") and fresh("workloads"),
                "pool_scheduled_gpus": expected_gpus if fresh("workloads") else None,
                "pool_compute_estimate": sum(task_values) / len(physical) if task_estimate_ready else None,
                "pool_task_effective_gpus": sum(task_values) / 100 if task_estimate_ready else None,
                "pool_task_metric_coverage_pct": min(100, len(task_values) / expected_gpus * 100) if expected_gpus else None,
                "pool_estimate_scope": "monitored_workspace_workloads_over_physical_pool",
                "unlocated_running_gpu_tasks": len(unlocated),
                "cluster_known_gpus": len(cluster_values), "cluster_unallocated_gpus": unallocated}}
    if summary_only:
        # Even a stale GPU id can block a one-to-one pairing until it leaves the
        # one-hour metric lookup. Invalidate at that boundary as well as freshness.
        expires = [s["fetched_at"] + stale_limit(s["name"]) for s in statuses
                   if s["state"] in ("ok", "partial", "no_data")]
        expires.extend(m["ts"] + 3600 for m in metrics)
        expires.extend(m["ts"] + cfg.stale_after_s for m in metrics if m["fresh"])
        result["projection"] = {
            "computed_at": now, "valid_until": min(expires, default=now),
            "settings": _status_settings(cfg), "round_finished": round_info.get("finished_at"),
            "round_state": sources.get("round", {}).get("state"),
            "state": state, "summary": result["summary"], "sources": statuses,
        }
    return result
