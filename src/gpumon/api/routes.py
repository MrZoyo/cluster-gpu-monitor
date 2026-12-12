"""HTTP API 路由。所有路径在 /api 下。

设计：路由是同步 def —— FastAPI 会自动丢到线程池执行，避免阻塞事件循环；
SQLite 同步查询在线程池里跑正合适。返回 JSON，时间一律 epoch 秒。
"""
from __future__ import annotations

from copy import deepcopy
import time

from fastapi import APIRouter, Query
from fastapi.responses import JSONResponse

from ..config import load_inventory, load_settings
from ..health import current_gpu_sample
from ..db.store import WINDOWS, current_sample_max_age_s
from .deps import (
    get_store,
    mask_username,
    valid_metric,
    valid_scope,
    valid_series_id,
    valid_user_sort,
    valid_window,
)
from .query_control import bounded_query
from .stats_cache import CACHES
from .topology import (inventory_ui_meta, localized_api_fields, merge_inventory,
                       orphan_cluster_meta, public_topology)

router = APIRouter(prefix="/api")

# 繁忙阈值：近期利用率 ≥ 该值视为“在用”
BUSY_THRESHOLD = 10
# 卡片以黄色边框提示历史值时的最大样本年龄，不影响实时值或历史统计。
PREVIOUS_SAMPLE_DISPLAY_MAX_AGE_S = 180


def _inactive_host_keys() -> set[str]:
    """Exclude both planned and retired hosts, including inherited cluster status."""
    inv = load_inventory()
    return {
        host.key
        for cluster in inv.clusters
        for host in cluster.hosts
        if cluster.status != "active" or host.status != "active"
    }


def _get_avg(store, window: str, scope: str, metric: str, now: int | None = None):
    return CACHES["avg"].get(load_settings().web, store.get_avg, window, scope, metric, now=now)


def _clear_stats_caches_for_tests() -> None:
    for cache in CACHES.values():
        cache.clear()


@router.get("/meta")
def meta():
    """前端启动时拉一次：可用窗口、服务器时间、是否打码、采集周期。"""
    st = load_settings()
    groups, _, _ = inventory_ui_meta(load_inventory())
    return {
        "windows": list(WINDOWS),
        "server_time": int(time.time()),
        "mask_users": st.privacy.mask_users,
        "poll_interval_s": st.collector.poll_interval_s,
        "busy_threshold": BUSY_THRESHOLD,
        "capacity_groups": groups,
    }


@router.get("/topology")
def topology():
    topo, groups, cluster_meta, host_meta = merge_inventory(get_store().get_topology(), load_inventory())
    for c in topo:
        c.update(cluster_meta.get(c["key"], orphan_cluster_meta(load_inventory())))
        for h in c["hosts"]:
            h.update(host_meta.get(h["key"],
                                   {"status": "active", "note": None, "note_i18n": None,
                                    "vendor": None, "meta": {}}))
    return {"capacity_groups": groups, "clusters": public_topology(topo)}


@router.get("/overview")
@bounded_query
def overview(window: str = Query("24h")):
    """总览页一把拿全：集群→机→卡（瞬时 + 该窗均值 + coverage + 使用人），加全局汇总。"""
    window = valid_window(window)
    store = get_store()
    now = int(time.time())
    live_data = store.read_live(now)
    topo, groups, cluster_meta, host_meta = merge_inventory(live_data.topology, load_inventory())
    snap = live_data.samples
    avg_list, global_avg = CACHES["overview_averages"].get(
        load_settings().web, store.get_overview_averages, window, now=now)
    avg_by_gpu = {a["gpu_id"]: a for a in avg_list}
    recent_by_gpu = live_data.recent
    status_by_host = live_data.statuses
    sample_max_age_s = current_sample_max_age_s()

    util_now_vals = []
    cards_total = cards_busy = cards_idle = 0
    clusters_out = []
    for c in topo:
        hosts_out = []
        for h in c["hosts"]:
            h_meta = host_meta.get(h["key"], {
                "status": "active", "note": None, "note_i18n": None, "meta": {},
            })
            st = status_by_host.get(h["key"], {})
            host_online = h_meta["status"] == "active" and st.get("online", False)
            sys_row = snap["hosts"].get(h["id"])
            if sys_row and (not host_online or not 0 <= now - sys_row["ts"] <= sample_max_age_s):
                sys_row = None
            gpus_out = []
            for g in h["gpus"]:
                gid = g["id"]
                # 主机离线时，快照里的最后一条样本已陈旧，不能当作实时值下发。
                # 否则会误导"卡还在被占用"，并污染下面的当前均值/满载数/热点榜。
                last_row = snap["gpus"].get(gid)
                now_row = last_row if last_row and current_gpu_sample(
                    st, last_row["ts"], host_online, now, sample_max_age_s) else None
                util_now = now_row["util_gpu"] if now_row else None
                # 近期(10min)平滑值：卡片大字/底色的实际显示值；离线同 now 一样置空。
                util_recent = recent_by_gpu.get(gid) if now_row else None
                a = avg_by_gpu.get(gid, {})
                # 使用人同样来自快照，离线时一并置空，避免离线卡仍显示"使用人"。
                # 只保留真正占用了显存的进程：used_memory 为 N/A(None) 或 <=0 的进程
                # 不算"使用人"（只是挂了个进程但没占卡）。
                users = [
                    {"username": mask_username(p["username"]), "comm": p["comm"],
                     "mem_used_mib": p["mem_used_mib"]}
                    for p in (snap["procs"].get(gid, []) if now_row and st.get("apps_ok") != 0 else [])
                    if (p["mem_used_mib"] or 0) > 0
                ]
                cards_total += 1
                if util_now is not None:
                    util_now_vals.append(util_now)      # 瞬时利用率 KPI 仍取真瞬时（全队列均值，抖动自然被摊平）
                # 在用/满载按近期平滑值判定，与卡片大字/底色一致，避免瞬时抖动误判。
                if util_recent is not None and util_recent >= BUSY_THRESHOLD:
                    cards_busy += 1
                elif util_recent is not None:
                    cards_idle += 1
                gpus_out.append({
                    "gpu_id": gid, "index": g["gpu_index"], "name": g["name"],
                    "mem_total_mib": g["mem_total_mib"],
                    "now": None if not now_row else {
                        "util_gpu": now_row["util_gpu"], "util_mem": now_row["util_mem"],
                        "mem_used_mib": now_row["mem_used_mib"], "temp_c": now_row["temp_c"],
                        "power_w": now_row["power_w"], "ts": now_row["ts"]},
                    "util_recent": util_recent,
                    "last_sample": None if now_row or not last_row else {
                        "ts": last_row["ts"], "util_gpu": last_row["util_gpu"],
                        "mem_used_mib": last_row["mem_used_mib"],
                        # 短暂失败时供卡片显示并提示；不回填 now、忙闲统计或使用人。
                        # 只允许当前主机最后一次完整采样，避免掉卡后复用旧卡数据。
                        "util_recent": recent_by_gpu.get(gid) if (
                            host_online and 0 <= now - last_row["ts"] <= PREVIOUS_SAMPLE_DISPLAY_MAX_AGE_S and
                            last_row["ts"] == st.get("last_ok_ts")) else None},
                    "process_data_available": bool(now_row and st.get("apps_ok") != 0),
                    "avg": a.get("avg"), "coverage": a.get("coverage"),
                    "users": users,
                })
            hosts_out.append({
                "id": h["id"],
                "key": h["key"], "display_name": h["display_name"],
                "status": h_meta["status"], "note": h_meta["note"],
                "note_i18n": h_meta["note_i18n"], "meta": h_meta["meta"],
                "gpu_count": h["gpu_count"], "online": host_online,
                "gpus_seen": st.get("gpus_seen"), "consec_fail": st.get("consec_fail", 0),
                "last_error": st.get("last_error"),
                "health": st.get("health", "unknown"),
                **{key: st.get(key) for key in ("last_heartbeat_ts", "last_ok_ts", "gpu_status",
                    "gpu_elapsed_s", "gpu_poll_interval_s", "next_gpu_try_ts")},
                "system": None if not sys_row else {
                    "ncpu": sys_row["ncpu"], "cpu_util_pct": sys_row["cpu_util_pct"],
                    "load1": sys_row["load1"], "load5": sys_row["load5"], "load15": sys_row["load15"],
                    "mem_used_mib": sys_row["mem_used_mib"], "mem_total_mib": sys_row["mem_total_mib"],
                    "ts": sys_row["ts"]},
                "gpus": gpus_out,
            })
        meta = cluster_meta.get(c["key"], orphan_cluster_meta(load_inventory()))
        clusters_out.append({"id": c["id"], "key": c["key"], "name": c["name"],
                             "sort_order": c["sort_order"], **meta, "hosts": hosts_out})

    active_host_keys = {
        h["key"]
        for c in topo
        for h in c["hosts"]
        if host_meta.get(h["key"], {"status": "active"})["status"] == "active"
    }
    hosts_online = sum(1 for key, s in status_by_host.items()
                       if key in active_host_keys and s.get("online"))
    hosts_total = len(active_host_keys)
    hosts_planned = sum(1 for c in topo for h in c["hosts"]
                        if host_meta.get(h["key"], {"status": "active"})["status"] != "active")
    cards_expected = sum(h["gpu_count"] for c in topo for h in c["hosts"])
    summary = {
        "window": window, "cards_total": cards_total, "cards_busy": cards_busy,
        "cards_idle": cards_idle,
        "cards_unknown": cards_total - cards_busy - cards_idle,
        "cards_expected": cards_expected,
        "util_now_avg": round(sum(util_now_vals) / len(util_now_vals), 1) if util_now_vals else None,
        "util_avg": global_avg["avg"], "util_coverage": global_avg["coverage"],
        "hosts_online": hosts_online, "hosts_total": hosts_total,
        "hosts_overloaded": sum(s.get("health") == "overloaded" for key, s in status_by_host.items() if key in active_host_keys),
        "hosts_unknown": sum(s.get("health") == "unknown" for key, s in status_by_host.items() if key in active_host_keys),
        "hosts_planned": hosts_planned,
    }
    return {"now": now, "window": window, "capacity_groups": groups,
            "clusters": clusters_out, "summary": summary}


@router.get("/metrics/avg")
@bounded_query
def metrics_avg(window: str = Query("24h"),
                scope: str = Query("gpu"),
                metric: str = Query("util_gpu")):
    window = valid_window(window)
    scope = valid_scope(scope)
    metric = valid_metric(metric)
    store = get_store()
    return {"window": window, "scope": scope, "metric": metric,
            "items": _get_avg(store, window, scope, metric)}


@router.get("/metrics/avg_multi")
@bounded_query
def metrics_avg_multi(scope: str = Query("host"),
                      metric: str = Query("util_gpu")):
    scope = valid_scope(scope)
    metric = valid_metric(metric)
    store = get_store()
    return {"scope": scope, "metric": metric,
            "windows": CACHES["avg_multi"].get(load_settings().web, store.get_avg_multi, scope, metric)}


@router.get("/metrics/series")
@bounded_query
def metrics_series(scope: str = Query("gpu"),
                   id: int | None = Query(None, ge=1),
                   metric: str = Query("util_gpu"),
                   window: str = Query("24h")):
    window = valid_window(window)
    scope = valid_scope(scope)
    metric = valid_metric(metric)
    id = valid_series_id(scope, id)
    store = get_store()
    return {"scope": scope, "id": id, "metric": metric, "window": window,
            "points": CACHES["series"].get(load_settings().web, store.get_series, scope, id, metric, window)}


@router.get("/users/top")
@bounded_query
def users_top(window: str = Query("24h"),
              by: str = Query("gpu_hours"),
              limit: int = Query(20, ge=1, le=100),
              cluster: str | None = Query(None)):
    window = valid_window(window)
    by = valid_user_sort(by)
    excluded = tuple(sorted(_inactive_host_keys()))
    # Mask only a response copy. Threads joining the same query share the result.
    items = deepcopy(CACHES["users_top"].get(
        load_settings().web, get_store().get_users_top, window, by=by, limit=limit,
        cluster_key=cluster, excluded_host_keys=excluded))
    for it in items:
        it["username"] = mask_username(it["username"])
    return {"window": window, "by": by, "cluster": cluster, "items": items}


@router.get("/users/ranking")
@bounded_query
def users_ranking(window: str = Query("24h")):
    """全局用户占用排行：同 username 跨设备聚合，按设备拆分 gpu_hours（堆叠条用）。
    退役机器(status=retired)彻底移除，其 GPU·h 不计入合计。"""
    window = valid_window(window)
    excluded = tuple(sorted(_inactive_host_keys()))
    limit = load_settings().web.ranking_user_limit
    data = deepcopy(CACHES["users_ranking"].get(
        load_settings().web, get_store().get_users_ranking, window,
        excluded_host_keys=excluded, limit=limit))

    # Store 已排除退役机器；路由只补充 UI 所需的 capacity_group。
    _, cluster_meta, _ = inventory_ui_meta(load_inventory())
    data["machines"] = [
        {**m, "capacity_group": cluster_meta.get(m["cluster_key"], {}).get("capacity_group")}
        for m in data["machines"]
    ]

    for u in data["users"]:
        u["username"] = mask_username(u["username"])

    return data


@router.get("/users/current")
def users_current():
    items = get_store().get_users_current(excluded_host_keys=_inactive_host_keys())
    for it in items:
        it["username"] = mask_username(it["username"])
    return {"items": items}


@router.get("/health")
def health():
    try:
        # readiness 必须覆盖所有 UI 路由依赖的配置；只验证 DB 会让缺配置的新进程
        # 错误地通过健康检查，随后其它接口才 500。
        load_settings()
        load_inventory()
    except Exception:
        return JSONResponse(
            status_code=503,
            content={"ok": False, "status": "unavailable", "error": "configuration unavailable"},
        )

    try:
        store = get_store()
        with store.connect() as conn:
            row = conn.execute("SELECT MAX(ts) FROM sample_gpu").fetchone()
        last = row[0] if row else None
        age = (int(time.time()) - last) if last else None
    except Exception:
        return JSONResponse(
            status_code=503,
            content={"ok": False, "status": "unavailable", "error": "database unavailable"},
        )

    stale_after = current_sample_max_age_s()
    stale = age is None or age > stale_after
    return {
        "ok": not stale,
        "status": "stale" if stale else "ok",
        "last_sample_ts": last,
        "last_sample_age_s": age,
        "stale_after_s": stale_after,
    }


@router.get("/live")
def live():
    """纯进程 liveness：不读配置和数据库。"""
    return {"ok": True, "status": "alive"}


@router.get("/collector/status")
def collector_status():
    _, _, host_meta = inventory_ui_meta(load_inventory())
    hosts = get_store().get_collector_status()
    known = {h["key"] for h in hosts}
    for h in hosts:
        meta = host_meta.get(h["key"], {
            "status": "active", "note": None, "note_i18n": None, "meta": {},
        })
        h.update(meta)
    inv = load_inventory()
    for c in inv.clusters:
        for h in c.hosts:
            if h.key in known:
                continue
            hosts.append({
                "key": h.key,
                "display_name": h.display_name,
                "gpus_expected": h.gpu_count or inv.defaults.gpu_count,
                "gpus_seen": None,
                "last_ok_ts": None,
                "last_try_ts": None,
                "consec_fail": 0,
                "last_error": None,
                "online": False,
                "status": host_meta[h.key]["status"],
                **localized_api_fields("note", h.note),
                "meta": h.meta,
            })
    hosts = [h for h in hosts if h.get("status") != "retired"]  # 退役机器不进健康灯/状态列表
    return {"hosts": hosts}
