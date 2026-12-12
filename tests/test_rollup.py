"""Public rollup results for uneven samples, sparse windows and inventory changes."""
import pytest

from gpumon.api import routes
from gpumon.db.rollup import Rollup
from gpumon.db.store import Store, WINDOWS
from gpumon.models import ClusterCfg, HostCfg, Inventory


@pytest.fixture
def store(tmp_path, monkeypatch):
    inv = Inventory(clusters=[ClusterCfg(key="cx", name="CX", hosts=[
        HostCfg(key="hx", display_name="HX", ssh_alias="a", gpu_count=2),
        HostCfg(key="old", display_name="Old", ssh_alias="b", gpu_count=1, status="retired"),
        HostCfg(key="future", display_name="Future", ssh_alias="c", gpu_count=1, status="planned"),
    ])])
    monkeypatch.setattr("gpumon.db.store.load_inventory", lambda: inv)
    monkeypatch.setattr(routes, "load_inventory", lambda: inv)
    db = Store(tmp_path / "metrics.db")
    db.init_schema()
    db.sync_topology()
    with db.write_conn() as conn:
        conn.executemany("INSERT INTO gpu_card(id,host_id,gpu_index,uuid) VALUES(?,?,?,?)", [
            (1, 1, 0, "U0"), (2, 1, 1, "U1"), (3, 2, 0, "old"), (4, 3, 0, "future")])
    yield db
    db.write_conn().close()


def test_uneven_buckets_preserve_fractions_and_peak(store):
    with store.write_conn() as db:
        db.executemany("INSERT INTO sample_gpu(gpu_id,ts,util_gpu) VALUES (1,?,?)",
                       [(3600, 0), (3630, 1), (3900, 80)])
    Rollup(store, sample_interval_s=30).roll_all(7200)
    assert store.get_series("gpu", 1, "util_gpu", "12h", 7200) == [[3600, 0.5], [3900, 80]]
    hourly = store.get_avg("72h", "gpu", "util_gpu", 7200)[0]
    assert (hourly["avg"], hourly["max"]) == (27, 80)


def test_overview_series_and_history_use_only_active_capacity(store, monkeypatch):
    now = 1800000000
    monkeypatch.setattr(routes, "get_store", lambda: store)
    monkeypatch.setattr(routes.time, "time", lambda: now)
    with store.write_conn() as db:
        db.executemany("""INSERT INTO rollup_gpu_5m(gpu_id,bucket_ts,n,util_gpu_avg,weight_s)
            VALUES(?,?,?,?,?)""", [(gid, now-300, n, value, n*30) for gid, n, value in
                                  [(1, 10, 100), (2, 1, 0), (3, 10, 0), (4, 10, 0)]])
    summary = routes.overview("12h")["summary"]
    avg = routes.metrics_avg("12h", "global", "util_gpu")["items"][0]
    assert summary["util_avg"] == avg["avg"] == 90.9
    assert summary["util_coverage"] == avg["coverage"] == round(330 / 86400, 3)
    assert store.get_avg("12h", "host", "util_gpu", now)[0]["avg"] == 90.9
    assert store.get_series("cluster", 1, "util_gpu", "12h", now) == [[now-300, 90.9]]
    assert store.get_series("host", 2, "util_gpu", "12h", now) == []
    routes.load_inventory().clusters[0].status = "planned"
    assert store.get_series("global", None, "util_gpu", "12h", now) == []
    assert store.get_overview_averages("12h", now) == ([], {"avg": None, "coverage": 0.0})


@pytest.mark.parametrize("scope,metric", [
    ("gpu", "util_gpu"), ("host", "temp"), ("cluster", "power"), ("global", "util_gpu"),
])
def test_batched_windows_match_individual_results_at_cutoffs(store, scope, metric):
    now = 1800000000
    with store.write_conn() as db:
        # Exact left boundary, missing samples, and a card present only in longer windows.
        for table, step in (("5m", 300), ("1h", 3600)):
            db.executemany(f"""INSERT INTO rollup_gpu_{table}
                (gpu_id,bucket_ts,n,util_gpu_avg,util_gpu_max,temp_avg,temp_max,weight_s)
                VALUES (?,?,?,?,?,?,?,?)""", [
                (1, now - 12*3600, 1, 0, 0, 40, 40, 30),
                (2, now - 12*3600 - step, 2, 90, 95, 55, 60, 60),
                (1, now - 48*3600, 2, None, None, 45, 70, 60)])
        # Exact decimal half-tie, with observations in four different time ranges.
        db.executemany("""INSERT INTO rollup_gpu_1h(gpu_id,bucket_ts,n,power_avg,weight_s)
            VALUES(1,?,1,?,29)""", [(now - hours*3600, watts) for hours, watts in
                                   [(3, 8.2), (67, 44.9), (140, 47.9), (216, 27.2)]])
    batch = store.get_avg_multi(scope, metric, now)
    assert batch == {w: store.get_avg(w, scope, metric, now) for w in WINDOWS}
    if metric == "power":
        assert batch["1m"][0]["avg"] == 32.0
    if scope == "global":
        assert batch["24h"][0]["avg"] == batch["1m"][0]["avg"] == 60.0
    if scope == "gpu":
        assert [x["gpu_id"] for x in batch["12h"]] == [1]
        assert [x["gpu_id"] for x in batch["24h"]] == [1, 2]


def test_empty_global_window_keeps_active_inventory_capacity(store):
    expected = [{"n_gpus": 2, "avg": None, "max": None, "coverage": 0.0}]
    assert store.get_avg("12h", "global", "util_gpu", 10800) == expected
    assert all(items == expected for items in store.get_avg_multi("global", "util_gpu", 10800).values())
    assert store.get_avg("12h", "host", "util_gpu", 10800) == []


def test_pre_weight_rollups_cannot_give_missing_values_an_hourly_weight(store):
    with store.write_conn() as db:
        db.executemany("""INSERT INTO rollup_gpu_5m
            (gpu_id, bucket_ts, n, util_gpu_avg, util_mem_avg, mem_used_avg, temp_avg, power_avg)
            VALUES(1, ?, 10, ?, ?, ?, ?, ?)""",
            [(ts, *([v] * 5)) for ts, v in [(3600, 100), (3900, None), (7200, 0)]])
    Rollup(store, sample_interval_s=30).roll_gpu_1h(10800)
    for metric in ("util_gpu", "util_mem", "mem_used", "temp", "power"):
        result = store.get_avg("48h", "gpu", metric, 10800)[0]
        assert result["avg"] == 50
        assert result["coverage"] == round(600 / (48 * 3600), 3)
