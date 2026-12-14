from __future__ import annotations

import json
import os
import sqlite3
from concurrent.futures import ThreadPoolExecutor
import time

import pytest
from fastapi.testclient import TestClient

from gpumon.api import query_control
from gpumon.api.app import create_app
from gpumon.models import Settings
from gpumon.slurm import api as slurm
from gpumon.slurm.collector import collect_once
from gpumon.slurm.config import ClusterSettings, SlurmSettings
from gpumon.slurm.model import Snapshot
from gpumon.slurm.store import SlurmStore


def example_snapshot(ts: int, cluster_id="pilot", *, compute=42, jobs_complete=True):
    states = {name: {"state": "ok", "at": ts} for name in ("jobs", "nodes", "partitions", "telemetry", "accounting")}
    return {
        "version": 1, "cluster_id": cluster_id, "collected_at": ts, "sources": states,
        "jobs_complete": jobs_complete,
        "nodes": [
            {"name": "worker-01", "state": "MIXED", "group": "group-a", "partitions": ["accelerator", "pilot"],
             "total_gpus": 2, "allocated_gpus": 1, "total_cpus": 64, "allocated_cpus": 8,
             "total_memory_mib": 524288, "allocated_memory_mib": 65536,
             "cards": [{"index": 0, "sampled_at": ts, "compute_pct": compute,
                        "memory_used_mib": 0, "memory_total_mib": 144000, "uuid": "private-device"}]},
            {"name": "cpu-01", "state": "MIXED", "partitions": ["cpu"],
             "total_gpus": 0, "allocated_gpus": 0, "total_cpus": 32, "allocated_cpus": 8,
             "total_memory_mib": 131072, "allocated_memory_mib": 16384},
        ],
        "jobs": [
            {"id": "30_0", "name": "train", "user": "example-user", "state": "RUNNING",
             "requested_gpus": 1, "allocated_gpus": 1, "nodes": ["worker-01"], "started_at": ts - 600,
             "assigned_cards": [{"node": "worker-01", "index": 0}]},
            {"id": "31", "name": "prepare", "state": "RUNNING", "account": "data",
             "requested_gpus": 0, "allocated_gpus": 0, "allocated_cpus": 8, "allocated_memory_mib": 16384,
             "nodes": ["cpu-01"]},
            {"id": "32", "name": "queued", "state": "PENDING", "requested_gpus": 1, "reason": "Resources"},
        ],
        "partitions": [
            {"name": "accelerator", "nodes": ["worker-01"]}, {"name": "pilot", "nodes": ["worker-01"]},
            {"name": "cpu", "nodes": ["cpu-01"]},
        ],
    }


@pytest.fixture
def local(tmp_path, monkeypatch):
    cfg = SlurmSettings(enabled=True, db_path=tmp_path / "slurm.db", clusters=[
        ClusterSettings(id="pilot", name="Pilot", replay_file=tmp_path / "sample.json"),
        ClusterSettings(id="other", name="Other", replay_file=tmp_path / "other.json"),
    ])
    settings = Settings()
    monkeypatch.setattr(slurm, "load_slurm_settings", lambda: cfg)
    monkeypatch.setattr(slurm, "load_settings", lambda: settings)
    monkeypatch.setattr(query_control, "load_settings", lambda: settings)
    monkeypatch.setattr(slurm, "mask_username", lambda name: "masked" if name else name)
    store = SlurmStore(cfg.db_path)
    return cfg, store, TestClient(create_app())


def test_monitor_module_disabled_by_default(monkeypatch, tmp_path):
    monkeypatch.setenv("GPUMON_SLURM_CONFIG", str(tmp_path / "missing.toml"))
    assert TestClient(create_app()).get("/api/slurm/status").status_code == 404


def test_ingest_and_web_read_one_cluster(local):
    cfg, store, client = local
    assert client.get("/api/slurm/status").json()["clusters"] == [
        {"id": "pilot", "name": "Pilot"}, {"id": "other", "name": "Other"},
    ]
    assert client.get("/api/slurm/pilot/overview").json()["state"] == "waiting"
    store.init()
    ts = int(time.time())
    cfg.clusters[0].replay_file.write_text(json.dumps(example_snapshot(ts)))
    cfg.clusters[1].replay_file.write_text(json.dumps(example_snapshot(ts, "other", compute=7)))
    assert collect_once(store, cfg)
    assert collect_once(store, cfg)
    response = client.get("/api/slurm/pilot/overview")
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    overview = response.json()
    assert overview["state"] == "ok" and overview["summary"]["total_gpus"] == 2
    assert overview["summary"]["total_cpus"] == 96
    assert (overview["summary"]["allocated_memory_mib"], overview["summary"]["total_memory_mib"]) == (81920, 655360)
    assert overview["jobs"][1]["allocated_memory_mib"] == 16384 and overview["jobs"][0]["allocated_memory_mib"] is None
    assert overview["summary"]["running"] == 2 and overview["summary"]["pending"] == 1
    assert overview["jobs"][0]["user"] == "masked"
    assert overview["jobs"][1]["allocated_gpus"] == 0 and overview["jobs"][1]["allocated_cpus"] == 8
    assert "uuid" not in overview["nodes"][0]["cards"][0]
    assert overview["summary"]["compute_sampled"] == 1
    assert client.get("/api/slurm/other/overview").json()["summary"]["compute_pct"] == 7
    assert client.get("/api/slurm/missing/overview").status_code == 404

    job = client.get("/api/slurm/pilot/series?job=30_0&node=worker-01").json()
    assert job["points"] == [{"ts": ts, "node": "worker-01", "index": 0, "compute_pct": 42,
                              "memory_used_mib": 0, "memory_total_mib": 144000}]
    assert len(client.get("/api/slurm/pilot/series").json()["points"]) == 1
    assert client.get("/api/slurm/pilot/series?index=0").status_code == 422
    assert client.get("/api/slurm/pilot/history").status_code == 404
    assert client.get("/api/slurm/pilot/ranking").status_code == 404
    assert client.post("/api/slurm/pilot/overview").status_code == 405
    with store.reader() as db, pytest.raises(sqlite3.OperationalError, match="readonly"):
        db.execute("DELETE FROM snapshots")


def test_service_counts_allocations_not_requests_or_measurements(local):
    cfg, store, client = local
    cluster = cfg.clusters[0]
    data = example_snapshot(int(time.time()), compute=None)
    train, cpu, queued = data["jobs"]
    train.update(qos="opportunistic", requeue=False, assigned_cards=[])
    cpu.update(qos="cpu-low", requeue=True)
    queued.update(qos="normal,opportunistic", requested_gpus=12)
    data["jobs"].append(dict(queued, id="33", qos="opportunistic"))
    store.init()
    store.ingest(Snapshot.model_validate(data), cluster, cfg)

    def read():
        return client.get("/api/slurm/pilot/overview").json()

    # Classification is per-cluster and can be enabled on an existing snapshot.
    assert "idle_time_gpus" not in read()["summary"]
    cluster.idle_time_qos = ("opportunistic", "cpu-low")
    view = read()
    assert view["summary"]["idle_time_gpus"] == view["summary"]["allocated_gpus"] == 1
    assert [(j["service"], j["requeue"]) for j in view["jobs"]] == [
        ("idle_time", False), ("idle_time", True), ("either", None), ("idle_time", None)]
    cluster.idle_time_qos = ("cpu-low", "opp")
    assert read()["summary"]["idle_time_gpus"] == 0


@pytest.mark.parametrize("case", ["missing", "placeholder", "ambiguous", "incomplete", "stale", "mismatch", "no_count"])
def test_idle_time_occupancy_requires_complete_allocations(local, case):
    cfg, store, client = local
    cluster = cfg.clusters[0]
    cluster.idle_time_qos = ("opportunistic",)
    ts = int(time.time())
    data = example_snapshot(ts)
    job = data["jobs"][0]
    job["qos"] = "opportunistic"
    if case == "missing":
        job.pop("qos")
    elif case == "placeholder":
        job["qos"] = "None"
    elif case == "ambiguous":
        job["qos"] = "normal,opportunistic"
    elif case == "incomplete":
        data["jobs_complete"] = False
    elif case == "stale":
        data["sources"]["jobs"]["at"] -= cfg.stale_after_s + 60
    elif case == "mismatch":
        data["nodes"][0]["allocated_gpus"] = 2
    else:
        job["allocated_gpus"] = None
    store.init()
    store.ingest(Snapshot.model_validate(data), cluster, cfg)
    view = client.get("/api/slurm/pilot/overview").json()
    assert view["summary"]["idle_time_gpus"] is None
    if case in {"missing", "placeholder", "ambiguous"}:
        assert view["jobs"][0]["service"] == "unknown"
    if case == "stale":
        assert not view["jobs"][0]["assigned_cards"]


def test_group_label_is_optional_and_can_be_translated(local):
    cfg, _, client = local
    assert client.get("/api/slurm/pilot/overview").json()["cluster"] == {
        "id": "pilot", "name": "Pilot", "group_label": None, "group_label_i18n": None,
    }
    cfg.clusters[0].group_label = "Rack"
    cfg.clusters[1].group_label = {"zh": "机柜", "en": "Rack"}
    assert client.get("/api/slurm/pilot/overview").json()["cluster"]["group_label"] == "Rack"
    other = client.get("/api/slurm/other/overview").json()["cluster"]
    assert other["group_label"] == "机柜" and other["group_label_i18n"] == {"zh": "机柜", "en": "Rack"}
    for invalid in ("", {}, {"zh": ""}):
        with pytest.raises(ValueError):
            ClusterSettings(id="pilot", name="Pilot", replay_file="sample.json", group_label=invalid)


def test_unknown_jobs_and_stale_hardware_are_not_zero(local):
    cfg, store, client = local
    ts = int(time.time())
    data = example_snapshot(ts, jobs_complete=False)
    data["nodes"][0]["cards"][0]["sampled_at"] = ts - cfg.stale_after_s - 1
    store.init()
    store.ingest(Snapshot.model_validate(data), cfg.clusters[0], cfg)
    result = client.get("/api/slurm/pilot/overview").json()
    assert result["jobs_complete"] is False
    assert result["summary"]["running"] is None
    assert result["summary"]["compute_pct"] is None
    assert result["nodes"][0]["cards"][0]["memory_used_mib"] is None
    assert result["nodes"][0]["allocated_gpus"] == 1
    store.mark_failure("pilot")
    assert client.get("/api/slurm/pilot/overview").json()["state"] == "partial"


@pytest.mark.parametrize(("start", "valid"), [(None, False), (10, False), (90, True)])
def test_current_placement_and_job_reading_have_distinct_time_bounds(local, start, valid):
    cfg, store, client = local
    cluster = cfg.clusters[0]
    cluster.idle_enabled = True
    ts = int(time.time())
    raw = example_snapshot(ts, compute=95)
    raw["jobs"][0]["started_at"] = None if start is None else ts - start
    raw["nodes"][0]["cards"][0]["sampled_at"] = ts - 90
    store.init()
    store.ingest(Snapshot.model_validate(raw), cluster, cfg)
    result = client.get("/api/slurm/pilot/overview").json()
    assert result["jobs"][0]["assigned_cards"] == [{"node": "worker-01", "index": 0}]
    assert result["summary"]["compute_pct"] == 95
    card = result["nodes"][0]["cards"][0]
    assert card["compute_pct"] == 95 and card["job_sample"] is valid
    assert result["jobs"][0]["idle"]["state"] == ("in_use" if valid else "unknown")
    assert bool(client.get("/api/slurm/pilot/series?job=30_0").json()["points"]) is valid


def test_series_reports_each_clusters_interval_even_for_missing_job(local):
    cfg, store, client = local
    cfg.stale_after_s = 600
    cfg.clusters[0].interval_s = 300
    store.init()
    ts = int(time.time())
    store.ingest(Snapshot.model_validate(example_snapshot(ts)), cfg.clusters[0], cfg)
    for query in ("", "?node=worker-01", "?job=missing"):
        assert client.get("/api/slurm/pilot/series" + query).json()["interval_s"] == 300
        assert client.get("/api/slurm/other/series" + query).json()["interval_s"] == 120


def test_conflicting_card_assignments_are_hidden_and_cannot_trigger_alert(local):
    cfg, store, client = local
    cluster = cfg.clusters[0]
    cluster.idle_enabled = True
    ts = int(time.time())
    data = example_snapshot(ts, compute=0)
    data["jobs"].append({**data["jobs"][0], "id": "30_1"})
    store.init()
    store.ingest(Snapshot.model_validate(data), cluster, cfg)
    result = client.get("/api/slurm/pilot/overview").json()
    assert result["jobs"][0]["assigned_cards"] == []
    assert result["jobs"][0]["idle"] == {"state": "unknown", "seconds": None}
    assert client.get("/api/slurm/pilot/series?job=30_0").json()["points"] == []


def test_accounting_is_separate_and_retains_cpu_jobs(local):
    cfg, store, client = local
    cluster = cfg.clusters[0]
    cluster.history_enabled = cluster.ranking_enabled = True
    cluster.idle_time_qos = ("cpu-low",)
    cfg.ranking_timezone = "Europe/Berlin"
    assert client.get("/api/slurm/pilot/history").json()["state"] == "waiting"
    ts = int(time.time())
    data = example_snapshot(ts)
    data["finished"] = [
        {"id": "20", "allocation_id": "closed-cpu", "state": "COMPLETED", "started_at": ts - 250,
         "ended_at": ts - 50, "elapsed_s": 200, "allocated_gpus": 0, "qos": "cpu-low"},
        {"id": "21", "allocation_id": "closed-attempt", "state": "REQUEUED", "started_at": ts - 60,
         "ended_at": ts - 30, "elapsed_s": 30, "allocated_gpus": 2, "user": "example-user", "account": "test"},
    ]
    store.init()
    store.ingest(Snapshot.model_validate(data), cluster, cfg)
    history = client.get("/api/slurm/pilot/history").json()
    assert history["state"] == "ok"
    assert [(job["id"], job["allocated_gpus"]) for job in history["jobs"]] == [("20", 0)]
    assert history["jobs"][0]["service"] == "idle_time"
    ranking = client.get("/api/slurm/pilot/ranking").json()
    assert history["timezone"] == ranking["timezone"] == "Europe/Berlin"
    assert ranking["completed_only"] is True and ranking["source_state"] == "ok"
    assert ranking["state"] == "partial" and ranking["coverage"]["state"] == "unknown"


def test_ranking_splits_services_after_clipping_and_conflict_checks(local):
    cfg, store, _ = local
    cluster = cfg.clusters[0]
    cluster.ranking_enabled = True
    cluster.idle_time_qos = ("opportunistic",)
    monday = 1_795_968_000
    now = monday + 7200

    def allocation(job, key, qos, start, end, user="alice"):
        return dict(id=job, allocation_id=key, state="COMPLETED", user=user, account="team", qos=qos,
                    started_at=monday + start, ended_at=monday + end, elapsed_s=end-start, allocated_gpus=2)

    snapshot = example_snapshot(now)
    snapshot["finished"] = [
        # Same job requeued across the week boundary and resumed under a different QoS.
        dict(allocation("1", "first", "opportunistic", -1800, 1800), state="REQUEUED"),
        allocation("1", "resumed", "normal", 1800, 3600),
        allocation("2", "unknown", None, 0, 1, "bob"),
        # Both overlapping attempts are omitted, even though only one used idle-time.
        allocation("3", "overlap-a", "opportunistic", 0, 1200),
        allocation("3", "overlap-b", "normal", 60, 900),
    ]
    store.init()
    store.ingest(Snapshot.model_validate(snapshot), cluster, cfg)
    result = slurm.ranking_report(store, cluster.id, cfg, now, "week")
    assert result["omitted"] == 2 and result["unknown_service"]
    assert result["users"] == [
        {"name": "alice", "gpu_hours": 2, "idle_time_gpu_hours": 1, "gpu_hours_excluding_idle_time": 1},
        {"name": "bob", "gpu_hours": 2/3600, "idle_time_gpu_hours": 0, "gpu_hours_excluding_idle_time": 2/3600},
    ]
    assert result["accounts"] == [{"name": "team", "gpu_hours": 7202/3600, "idle_time_gpu_hours": 1,
                                    "gpu_hours_excluding_idle_time": 3602/3600}]
    previous = slurm.ranking_report(store, cluster.id, cfg, now, "last_week")
    assert previous["users"][0]["gpu_hours_excluding_idle_time"] == 0
    assert previous["users"][0]["idle_time_gpu_hours"] == 1
    assert previous["unknown_service"] is False


def test_last_week_counts_crossing_jobs_before_the_row_cap_and_conflict_check(local):
    cfg, store, _ = local
    cluster = cfg.clusters[0]
    cluster.ranking_enabled = True
    store.init()
    monday = 1_795_968_000  # 2026-11-30 00:00 in Asia/Shanghai

    def job(key, start):
        return dict(id=str(key), allocation_id=str(key), state="COMPLETED", user="dev", account="lab",
                    started_at=monday + start, ended_at=monday + 60, elapsed_s=60-start, allocated_gpus=1)

    def ingest(offset, rows):
        raw = example_snapshot(monday + offset)
        store.ingest(Snapshot.model_validate(dict(raw, finished=rows)), cluster, cfg)

    ingest(90, [job("cross", -120), job("new", 0)])
    ingest(91, [dict(job("new", 0), name="changed")])
    # Fill the current week to the ranking cap using normal 5,000-row snapshots.
    for batch in range(10):
        ingest(100 + batch, [job(batch * 5000 + i, 10) for i in range(5000)])
    last = slurm.ranking_report(store, cluster.id, cfg, monday + 120, "last_week")
    assert last["conflicts"] == 0
    assert last["users"] == [{"name": "dev", "gpu_hours": 120 / 3600}]


def test_accounting_ranges_merge_recover_and_expire(local):
    cfg, store, _ = local
    cluster = cfg.clusters[0]
    cluster.ranking_enabled = True
    store.init()
    monday = 1_795_968_000  # 2026-11-30 00:00 in Asia/Shanghai

    def collect(hour, lookback, **extra):
        ts = monday + hour * 3600
        raw = example_snapshot(ts)
        raw["sources"]["accounting"].update(lookback_hours=lookback, **extra)
        store.ingest(Snapshot.model_validate(raw), cluster, cfg)
        return slurm.ranking_report(store, cluster.id, cfg, ts + 30, "week")

    first = collect(24, 24, omitted=10, card_rows_omitted=0)
    assert first["state"] == "ok" and first["coverage"]["through"] == monday + 86400
    assert first["latest_query"]["omitted"] == 10 and first["omitted"] == 0
    assert collect(48, 24, omitted=4)["coverage"]["truncated"]  # no GRES evidence
    assert collect(72, 24)["coverage"]["state"] == "partial"  # persistent gap
    assert collect(73, 48)["coverage"]["state"] == "partial"  # one hour still missing
    # Start another full week and recover a truncated query with an overlapping clean one.
    assert collect(169, 2, omitted=1, card_rows_omitted=1)["state"] == "partial"
    restored = collect(170, 3)
    assert restored["state"] == "ok" and not restored["coverage"]["truncated"]
    assert collect(173, 1)["coverage"] == {
        "state": "partial", "through": monday + 173 * 3600, "truncated": False}
    for hour in range(192, 337, 24):
        collect(hour, 24)
    previous = slurm.ranking_report(store, cluster.id, cfg, monday + 336 * 3600, "last_week")
    assert previous["coverage"]["state"] == "complete" and previous["state"] == "ok"
    collect(24 * 50, 1)
    with store.reader() as db:
        assert db.execute("SELECT COUNT(*) FROM accounting_ranges").fetchone()[0] == 1


def test_old_slurm_database_serves_ranking_without_writer_migration(local):
    cfg, store, client = local
    cluster = cfg.clusters[0]
    cluster.ranking_enabled = True
    store.init()
    ts = int(time.time())
    store.ingest(Snapshot.model_validate(example_snapshot(ts)), cluster, cfg)
    with store.writer() as db:
        db.execute("DROP TABLE accounting_ranges")
    ranking = client.get("/api/slurm/pilot/ranking").json()
    assert ranking["source_state"] == "ok" and ranking["coverage"]["state"] == "unknown"
    with store.reader() as db:
        assert not db.execute("SELECT 1 FROM sqlite_master WHERE name='accounting_ranges'").fetchone()
    store.init()
    with store.reader() as db:
        assert db.execute("SELECT 1 FROM sqlite_master WHERE name='accounting_ranges'").fetchone()


DEFAULT_DOCS = {key: f"./help/cluster.html#{key}" for key in ("guide", "queue", "idle", "accounting")}


def _cluster(**fields):
    return ClusterSettings(id="pilot", name="Pilot", replay_file="sample.json", **fields)


@pytest.mark.parametrize("url", [
    "//docs.example.com/guide", "/\\docs.example.com", "http://docs.example.com/guide",
    "javascript:alert(1)", "https:///path", "https://user:pass@docs.example.com/",
    "https://docs.example.com:99999/", "./help/\u202ecluster", "/a\nb", "https://docs.example.com/" + "a" * 2048,
])
def test_doc_links_reject_unsafe_values_at_load(url):
    with pytest.raises(ValueError):
        _cluster(docs={"guide": url})


def test_doc_links_load_from_toml(tmp_path, monkeypatch):
    from gpumon.slurm.config import load_slurm_settings

    path = tmp_path / "slurm.toml"
    monkeypatch.setenv("GPUMON_SLURM_CONFIG", str(path))
    base = '[[clusters]]\nid = "pilot"\nname = "Pilot"\nreplay_file = "sample.json"\n'
    path.write_text(base + '[clusters.docs]\nguide = "https://docs.example.com/slurm"\nidle = ""\n')
    assert load_slurm_settings().clusters[0].doc_links() == {
        "guide": "https://docs.example.com/slurm", "queue": DEFAULT_DOCS["queue"],
        "accounting": DEFAULT_DOCS["accounting"]}
    path.write_text(base + "docs = false\n")
    assert load_slurm_settings().clusters[0].doc_links() == {}
    path.write_text(base + '[clusters.docs]\nguide = "http://docs.example.com/slurm"\n')
    with pytest.raises(ValueError):
        load_slurm_settings()


def test_example_config_is_valid_and_uses_placeholder_docs(monkeypatch):
    from gpumon.config import ROOT
    from gpumon.slurm.config import load_slurm_settings

    monkeypatch.setenv("GPUMON_SLURM_CONFIG", str(ROOT / "config/slurm.example.toml"))
    assert load_slurm_settings().clusters[0].doc_links() == DEFAULT_DOCS


def test_overview_sends_configured_docs_without_a_snapshot(local):
    cfg, store, client = local
    assert client.get("/api/slurm/pilot/overview").json()["docs"] == DEFAULT_DOCS
    cfg.clusters[0].docs = _cluster(docs={"guide": "https://docs.example.com/slurm/guide",
                                          "queue": "", "idle": "", "accounting": ""}).docs
    cfg.clusters[1].docs = False
    store.init()
    store.ingest(Snapshot.model_validate(example_snapshot(int(time.time()))), cfg.clusters[0], cfg)
    overview = client.get("/api/slurm/pilot/overview").json()
    assert overview["state"] == "ok" and overview["docs"] == {"guide": "https://docs.example.com/slurm/guide"}
    assert "docs" not in client.get("/api/slurm/other/overview").json()


def _side_files(path):
    return [path.with_name(path.name + suffix) for suffix in ("-wal", "-shm")]


def test_push_and_pull_writes_remain_readable_across_threads(local):
    cfg, store, client = local
    store.init()
    store.ingest(Snapshot.model_validate(example_snapshot(int(time.time()))), cfg.clusters[0], cfg)
    with ThreadPoolExecutor(max_workers=1) as worker:
        worker.submit(store.mark_failure, "other").result(timeout=5)
    assert client.get("/api/slurm/pilot/overview").json()["state"] == "ok"
    assert client.get("/api/slurm/other/overview").json()["state"] == "error"
    store.close()


@pytest.mark.skipif(not hasattr(os, "geteuid") or os.geteuid() == 0,
                    reason="permission bits do not restrict root")
def test_reader_without_write_permission_reads_after_a_write(tmp_path):
    directory = tmp_path / "slurm"
    cfg = SlurmSettings(enabled=True, db_path=directory / "slurm.db",
                        clusters=[ClusterSettings(id="pilot", name="Pilot", replay_file=tmp_path / "sample.json")])
    store = SlurmStore(cfg.db_path)
    store.init()
    store.ingest(Snapshot.model_validate(example_snapshot(int(time.time()))), cfg.clusters[0], cfg)
    files = [cfg.db_path, *_side_files(cfg.db_path)]
    existing = [path for path in files if path.exists()]
    try:
        # As for the Web account: nothing can be created in the directory or written to the files.
        for path in existing:
            path.chmod(0o444)
        directory.chmod(0o555)
        snapshot, failed, _ = SlurmStore(cfg.db_path).latest("pilot")
        assert snapshot is not None and snapshot.cluster_id == "pilot" and not failed
        assert SlurmStore(cfg.db_path).series("pilot", 0)["points"]
    finally:
        directory.chmod(0o755)
        for path in existing:
            path.chmod(0o644)
        store.close()
