"""Inventory presentation and allowlisting for bare-metal API payloads."""
from __future__ import annotations

from ..models import Inventory

_TOPOLOGY_CLUSTER_FIELDS = (
    "id", "key", "name", "sort_order", "capacity_group",
    "capacity_group_name", "capacity_group_sort", "status", "note", "note_i18n", "badges",
)
_TOPOLOGY_HOST_FIELDS = (
    "id", "cluster_id", "key", "display_name", "gpu_count", "sort_order",
    "status", "note", "note_i18n", "vendor", "meta",
)
_TOPOLOGY_GPU_FIELDS = (
    "id", "host_id", "gpu_index", "name", "mem_total_mib",
)


def localized_api_fields(name: str, value: str | dict[str, str] | None) -> dict:
    """同时下发旧字符串字段和完整翻译，兼容部署前仍打开的浏览器标签页。

    旧前端会把 ``text``/``note`` 直接交给 DOM，只能接收字符串；新前端优先读取
    ``*_i18n``。映射的第一条翻译就是配置约定的最终回退值。
    """
    if isinstance(value, dict):
        fallback = next(iter(value.values()), "")
        return {name: fallback, f"{name}_i18n": value}
    return {name: value, f"{name}_i18n": None}


def _badge_api_payload(badge) -> dict:
    payload = badge.model_dump()
    payload.update(localized_api_fields("text", badge.text))
    payload.update(localized_api_fields("tooltip", badge.tooltip))
    return payload


def inventory_ui_meta(inv: Inventory) -> tuple[list[dict], dict[str, dict], dict[str, dict]]:
    """Inventory 中只服务 UI 的分组/状态元数据，不进入 DB schema。"""
    # resolved_groups() 已经补齐未声明的域、兜底域，并分配好 palette，这里只做序列化。
    groups = {
        g.key: {
            "key": g.key,
            "name": g.name,
            "sort_order": g.sort_order,
            **localized_api_fields("description", g.description),
            "palette": g.palette,
            "badges": [_badge_api_payload(b) for b in inv.group_badges(g)],
        }
        for g in inv.resolved_groups()
    }
    clusters = {}
    hosts = {}
    for c in inv.clusters:
        gk = inv.group_key_of(c)
        clusters[c.key] = {
            "capacity_group": gk,
            "capacity_group_name": groups[gk]["name"],
            "capacity_group_sort": groups[gk]["sort_order"],
            "status": c.status,
            **localized_api_fields("note", c.note),
            "badges": [_badge_api_payload(b) for b in inv.cluster_badges(c)],
        }
        for h in c.hosts:
            hosts[h.key] = {
                "status": h.status if c.status == "active" or h.status == "retired" else c.status,
                **localized_api_fields("note", h.note),
                "vendor": h.vendor,
                "meta": h.meta,
            }
    groups_out = sorted(groups.values(), key=lambda g: (g["sort_order"], g["key"]))
    return groups_out, clusters, hosts


def orphan_cluster_meta(inv: Inventory) -> dict:
    """DB 里有、inventory 里已没有的集群（手工删过条目）的兜底元数据。

    不能写死机构名——落到 defaults 的兜底域，与 resolved_groups() 补出的那个域一致，
    这样它在网页上会和其它"未分组"集群归到同一堆，而不是凭空多出一个域。
    """
    return {
        "capacity_group": inv.defaults.fallback_group_key,
        "capacity_group_name": inv.defaults.fallback_group_name,
        "capacity_group_sort": 999,
        "status": "active",
        "note": None,
        "note_i18n": None,
        "badges": [],
    }


def _host_placeholder(cluster_id: int | None, h, gpu_count: int) -> dict:
    return {
        "id": None,
        "cluster_id": cluster_id,
        "key": h.key,
        "display_name": h.display_name,
        "gpu_count": gpu_count,
        "sort_order": 0,
        "gpus": [],
    }


def _drop_retired(topo: list[dict], cluster_meta: dict[str, dict],
                  host_meta: dict[str, dict]) -> list[dict]:
    """滤掉 status=retired 的主机/集群，让退役机器从网页消失（DB 行仍在，历史保留）。
    退役主机所在集群若因此变空，则整簇一并隐藏；本就为空的集群不受影响。"""
    out = []
    for c in topo:
        if (cluster_meta.get(c["key"]) or {}).get("status") == "retired":
            continue
        kept_hosts = [h for h in c["hosts"]
                      if (host_meta.get(h["key"]) or {}).get("status") != "retired"]
        # 集群原本有主机、但全被退役滤空 → 整簇隐藏；原本就空的集群（无该情况）保留
        if c["hosts"] and not kept_hosts:
            continue
        out.append({**c, "hosts": kept_hosts})
    return out


def merge_inventory(store_topo: list[dict], inv: Inventory) -> tuple[list[dict], list[dict], dict[str, dict], dict[str, dict]]:
    """DB 拓扑 + inventory 中尚未同步的空集群占位。retired 的主机/集群不下发。"""
    groups, cluster_meta, host_meta = inventory_ui_meta(inv)
    existing = {c["key"]: c for c in store_topo}
    for c in inv.clusters:
        if c.key in existing:
            db_cluster = existing[c.key]
            existing_hosts = {h["key"] for h in db_cluster["hosts"]}
            for i, h in enumerate(c.hosts):
                if h.key in existing_hosts:
                    continue
                ph = _host_placeholder(db_cluster["id"], h, h.gpu_count or inv.defaults.gpu_count)
                ph["sort_order"] = i
                db_cluster["hosts"].append(ph)
            db_cluster["hosts"].sort(key=lambda h: (h.get("sort_order") or 0, h["key"]))
            continue
        hosts = []
        for i, h in enumerate(c.hosts):
            ph = _host_placeholder(None, h, h.gpu_count or inv.defaults.gpu_count)
            ph["sort_order"] = i
            hosts.append(ph)
        store_topo.append({
            "id": None,
            "key": c.key,
            "name": c.name,
            "sort_order": c.sort_order,
            "hosts": hosts,
        })
    store_topo.sort(key=lambda c: (c.get("sort_order") or 0, c["key"]))
    store_topo = _drop_retired(store_topo, cluster_meta, host_meta)
    return store_topo, groups, cluster_meta, host_meta


def _selected_fields(item: dict, fields: tuple[str, ...]) -> dict:
    return {field: item[field] for field in fields if field in item}


def public_topology(topo: list[dict]) -> list[dict]:
    """只下发 UI/公开 API 需要的字段，不暴露 SSH alias 和硬件 UUID。"""
    clusters = []
    for cluster in topo:
        public_cluster = _selected_fields(cluster, _TOPOLOGY_CLUSTER_FIELDS)
        public_hosts = []
        for host in cluster.get("hosts", []):
            public_host = _selected_fields(host, _TOPOLOGY_HOST_FIELDS)
            public_host["gpus"] = [
                _selected_fields(gpu, _TOPOLOGY_GPU_FIELDS)
                for gpu in host.get("gpus", [])
            ]
            public_hosts.append(public_host)
        public_cluster["hosts"] = public_hosts
        clusters.append(public_cluster)
    return clusters
