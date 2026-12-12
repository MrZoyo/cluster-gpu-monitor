"""Push mode: raw envelope normalization, push settings and the idle rule without card memory."""
import asyncio
import json

import pytest

from gpumon.slurm import source as source_module
from gpumon.slurm.config import ClusterSettings, SlurmSettings
from gpumon.slurm.envelope import Envelope, normalize
from gpumon.slurm.model import Snapshot
from gpumon.slurm.source import SLURM_COMMANDS, SlurmSource, SourceConfig, parse_ppu_sample
from gpumon.slurm.store import SlurmStore
from test_slurm_monitor import example_snapshot
from test_slurm_source import PPU_SAMPLE, _envelope, _job, _node, _partition

NOW = 1_796_000_000
SHARED_KEY = "example-shared-key-for-tests-0123456789"
CLUSTER = "example-slurm"


def _inbox_cluster(**override):
    fields = {"id": CLUSTER, "name": "Example", "inbox": True, "secret_env": "GPUMON_TEST_PUSH_SECRET",
              "group_feature_prefix": "pool_", **override}
    return ClusterSettings(**fields)


def _section(rows, *, at=NOW, ok=True, cluster=CLUSTER, warnings=(), errors=0, parser="data_parser/v0.0.45"):
    return {"at": at, "ok": ok, "data_parser": parser, "cluster": cluster, "warnings": list(warnings),
            "errors": errors, "rows": rows}


def _raw(nodes=None, jobs=None, partitions=None, *, telemetry=None, accounting=None, collected_at=NOW):
    sections = {
        "nodes": _section(nodes if nodes is not None else [_node(gres="ppu:4", gres_used="ppu:4(IDX:0-3)")]),
        "partitions": _section(partitions if partitions is not None else [_partition()]),
        "jobs": _section(jobs if jobs is not None else [_job()]),
    }
    if accounting is not None:
        sections["accounting"] = accounting
    envelope = {"kind": "gpumon-slurm-raw", "version": 1, "cluster_id": CLUSTER, "collected_at": collected_at,
                "sections": sections}
    if telemetry is not None:
        envelope["telemetry"] = telemetry
    return envelope


def _cards(count, *, compute=10.0, memory=True, sampled_at=NOW):
    return [{"index": index, "uuid": None, "model": None, "compute_pct": compute,
             "memory_used_mib": 512.0 if memory else None, "memory_total_mib": 1024.0 if memory else None,
             "sampled_at": sampled_at} for index in range(count)]


def _telemetry(nodes, *, ok=True, gres="ppu", at=NOW):
    return {"at": at, "ok": ok, "gres": gres, "nodes": nodes}


def _normalize(raw, cluster=None, now=NOW):
    return normalize(Envelope.model_validate_json(json.dumps(raw)), cluster or _inbox_cluster(), now)


def _assigned(snapshot):
    return {job.id: [(card.node, card.index) for card in job.assigned_cards] for job in snapshot.jobs}


# ── Normalization ───────────────────────────────────────────────────────────


def _source_and_envelope(monkeypatch):
    """Run the source service and the envelope normalizer on the same raw outputs."""
    outputs = {
        "nodes": _envelope("nodes", [_node(gres="ppu:2(S:0-1)", gres_used="ppu:2(IDX:0,3)"),
                                     _node("node002", gres="", gres_used="")]),
        "partitions": _envelope("partitions", [_partition()]),
        "jobs": _envelope("jobs", [_job(), _job(42, job_state=["PENDING"], nodes="", tres_alloc_str="",
                                                job_resources={}, gres_detail=[], state_reason="Priority")],
                          warnings=[{"description": "a warning", "source": "x"}]),
    }
    sacct = "41|sSLUID|check|dev|general|train|normal|COMPLETED|2026-11-30T16:00:00|2026-11-30T16:15:00|900|cpu=16,gres/ppu=2\n"

    async def command(argv, **kwargs):
        for field, args in SLURM_COMMANDS.items():
            if argv == args:
                return outputs[field]
        if argv[0] == "sacct":
            return sacct
        return PPU_SAMPLE

    monkeypatch.setattr(source_module.time, "time", lambda: NOW)
    # GRES slot 0 is the card read as index 0 and slot 3 the card read as index 3, so both paths agree.
    source = SlurmSource(SourceConfig(
        cluster_id=CLUSTER, group_feature_prefix="pool_", jobs_complete=True, accounting_lookback_hours=24,
        telemetry_nodes={"node001": {"host": "probe-node", "vendor": "ppu",
                                     "gres_uuids": {"0": "PPU-xyz", "3": "PPU-abc"}}},
    ), command=command)
    asyncio.run(source.poll())

    sections = {}
    for field, output in outputs.items():
        result = json.loads(output)
        sections[field] = _section(result[field], warnings=[w["description"] for w in result["warnings"]])
    raw = {"kind": "gpumon-slurm-raw", "version": 1, "cluster_id": CLUSTER, "collected_at": NOW,
           "sections": {**sections, "accounting": {"at": NOW, "ok": True, "text": sacct, "lookback_hours": 24}},
           "telemetry": _telemetry({"node001": parse_ppu_sample(PPU_SAMPLE, NOW)})}
    return json.loads(source.body), raw


def test_envelope_normalizes_to_the_source_service_snapshot(monkeypatch):
    expected, raw = _source_and_envelope(monkeypatch)
    snapshot = _normalize(raw, _inbox_cluster(jobs_complete=True))
    assert json.loads(snapshot.model_dump_json()) == expected
    # The fixtures exercise partial sources, placement, accounting and a pending job.
    assert expected["sources"]["jobs"]["state"] == "partial" and expected["sources"]["telemetry"]["state"] == "partial"
    assert expected["finished"] and expected["jobs"][1]["state"] == "PENDING"


def test_envelope_normalizes_like_the_source_service_with_placement(monkeypatch):
    expected, raw = _source_and_envelope(monkeypatch)
    raw["sections"]["jobs"]["warnings"] = []
    snapshot = _normalize(raw, _inbox_cluster(jobs_complete=True))
    assert snapshot.sources["jobs"].state == "ok" and snapshot.jobs_complete
    assert _assigned(snapshot)["41"] == [("node001", 0), ("node001", 3)]


@pytest.mark.parametrize("detail", ["ppu:2(IDX:0,1)", "ppu(IDX:0,1)"])
def test_gres_indices_name_the_telemetry_cards(detail):
    raw = _raw(jobs=[_job(gres_detail=[detail])], telemetry=_telemetry({"node001": _cards(4)}))
    snapshot = _normalize(raw)
    assert _assigned(snapshot) == {"41": [("node001", 0), ("node001", 1)]}
    assert snapshot.sources["telemetry"].state == "ok"


def test_multinode_jobs_map_per_node_and_only_cards_that_were_read():
    nodes = [_node(gres="ppu:4", gres_used="ppu:4(IDX:0-3)"), _node("node002", gres="ppu:4", gres_used="ppu:2(IDX:2-3)")]
    job = _job(nodes="node[001-002]", gres_detail=["ppu:2(IDX:0,1)", "ppu:2(IDX:2,3)"],
               tres_req_str="cpu=32,gres/ppu=4", tres_alloc_str="cpu=32,gres/ppu=4",
               job_resources={"nodes": {"list": "node[001-002]", "count": 2}, "cpus": 32})
    # node002 reports only cards 0-2: card 3 cannot be placed, and the node counts as incomplete.
    telemetry = _telemetry({"node001": _cards(4), "node002": _cards(3)})
    snapshot = _normalize(_raw(nodes=nodes, jobs=[job], telemetry=telemetry))
    assert _assigned(snapshot) == {"41": [("node001", 0), ("node001", 1), ("node002", 2)]}
    assert snapshot.sources["telemetry"].state == "partial"


def test_a_card_claimed_by_two_jobs_goes_to_neither():
    jobs = [_job(gres_detail=["ppu:2(IDX:0,1)"]), _job(42, gres_detail=["ppu(IDX:1,2)"])]
    snapshot = _normalize(_raw(jobs=jobs, telemetry=_telemetry({"node001": _cards(4)})))
    assert _assigned(snapshot) == {"41": [("node001", 0)], "42": [("node001", 2)]}


def test_cards_sampled_after_the_queue_query_are_shown_but_not_attributed():
    from gpumon.slurm.envelope import ATTRIBUTION_SKEW_S

    cards = _cards(4)
    cards[0]["sampled_at"] = NOW + ATTRIBUTION_SKEW_S + 1
    cards[3]["sampled_at"] = NOW + ATTRIBUTION_SKEW_S
    raw = _raw(telemetry=_telemetry({"node001": cards}, at=NOW + 10), collected_at=NOW + 10)
    snapshot = _normalize(raw, now=NOW + 10)
    assert _assigned(snapshot) == {"41": [("node001", 3)]}
    assert [card.sampled_at for card in snapshot.nodes[0].cards][0] == NOW + ATTRIBUTION_SKEW_S + 1


def test_other_gres_names_and_failed_sections_do_not_place_cards():
    jobs = [_job(gres_detail=["gpu:2(IDX:0,1)"], tres_alloc_str="cpu=16,gres/gpu=2")]
    snapshot = _normalize(_raw(jobs=jobs, telemetry=_telemetry({"node001": _cards(4)})))
    assert _assigned(snapshot) == {"41": []}
    raw = _raw(telemetry=_telemetry({"node001": _cards(4)}))
    raw["sections"]["jobs"]["ok"] = False
    snapshot = _normalize(raw)
    assert snapshot.sources["jobs"].state == "error" and _assigned(snapshot) == {"41": []}
    assert not snapshot.jobs_complete
    raw = _raw(telemetry=_telemetry({"node001": _cards(4)}))
    raw["sections"]["nodes"]["ok"] = False
    snapshot = _normalize(raw)
    assert snapshot.sources["nodes"].state == "error" and _assigned(snapshot) == {"41": []}


def test_card_memory_decides_whether_missing_memory_makes_telemetry_partial():
    raw = _raw(telemetry=_telemetry({"node001": _cards(4, memory=False)}))
    assert _normalize(raw, _inbox_cluster(card_memory=False)).sources["telemetry"].state == "ok"
    assert _normalize(raw).sources["telemetry"].state == "partial"
    raw["telemetry"]["nodes"]["node001"][2]["compute_pct"] = None
    assert _normalize(raw, _inbox_cluster(card_memory=False)).sources["telemetry"].state == "partial"


@pytest.mark.parametrize(("telemetry", "state"), [
    (None, "disabled"),
    (_telemetry({"node001": _cards(4)}, ok=False), "error"),
    (_telemetry({}), "error"),
    (_telemetry({"node001": _cards(4)}, gres="gpu"), "ok"),
    (_telemetry({"node001": _cards(4)}, gres="custom"), "error"),
    (_telemetry({"node001": _cards(4), "elsewhere": _cards(1)}), "partial"),
    (_telemetry({"node001": _cards(3)}), "partial"),
    (_telemetry({"node001": [*_cards(2), {"index": 1, "compute_pct": 3}]}), "error"),
])
def test_telemetry_states(telemetry, state):
    snapshot = _normalize(_raw(telemetry=telemetry))
    assert snapshot.sources["telemetry"].state == state
    if state in {"disabled", "error"}:
        assert all(not node.cards for node in snapshot.nodes)


def test_card_readings_keep_the_source_service_bounds():
    cards = [{"index": 0, "compute_pct": 140, "memory_used_mib": 2048, "memory_total_mib": 1024, "sampled_at": NOW,
              "uuid": "not a safe name", "model": "Model\x07 A"}]
    card = _normalize(_raw(telemetry=_telemetry({"node001": cards}))).nodes[0].cards[0]
    assert (card.compute_pct, card.memory_used_mib, card.memory_total_mib) == (None, None, 1024)
    assert card.uuid is None and card.model == "Model A" and card.sampled_at == NOW


@pytest.mark.parametrize(("change", "partial"), [
    ({"warnings": ["Zero jobs to dump"], "rows": []}, False),
    ({"warnings": ["Zero jobs to dump"]}, True),
    ({"warnings": [None]}, True),
])
def test_empty_queue_warning_is_success(change, partial):
    raw = _raw()
    raw["sections"]["jobs"].update(change)
    assert _normalize(raw).sources["jobs"].state == ("partial" if partial else "ok")


@pytest.mark.parametrize("change", [
    {"parser": "data_parser/v0.0.44"}, {"cluster": "other"}, {"errors": 1}, {"rows": None}, {"rows": [1]},
])
def test_unusable_core_sections_reject_the_envelope(change):
    raw = _raw()
    rows = change.pop("rows", raw["sections"]["nodes"]["rows"])
    raw["sections"]["nodes"] = _section(rows, **change)
    with pytest.raises(ValueError):
        _normalize(raw)


def test_envelope_bounds_and_identity():
    raw = _raw()
    del raw["sections"]["partitions"]
    with pytest.raises(ValueError, match="partitions"):
        _normalize(raw)
    with pytest.raises(ValueError):
        _normalize(_raw(), _inbox_cluster(id="other"))
    with pytest.raises(ValueError, match="future"):
        _normalize(_raw(collected_at=NOW + 151))
    assert _normalize(_raw(collected_at=NOW + 150)).collected_at == NOW + 150
    for broken in ({"extra": 1}, {"version": 2}, {"kind": "other"}):
        with pytest.raises(ValueError):
            _normalize({**_raw(), **broken})
    too_many = _raw(nodes=[_node(f"node{i:04d}", gres="") for i in range(1025)])
    with pytest.raises(ValueError):
        _normalize(too_many)
    big = _telemetry({"node001": [{"index": i} for i in range(257)]})
    with pytest.raises(ValueError):
        _normalize(_raw(telemetry=big))
    ok_without_time = _raw()
    ok_without_time["sections"]["nodes"]["at"] = None
    with pytest.raises(ValueError):
        _normalize(ok_without_time)


def test_resulting_snapshot_size_is_bounded(monkeypatch):
    from gpumon.slurm.source import SnapshotTooLarge

    monkeypatch.setattr(source_module, "MAX_SNAPSHOT_BYTES", 64)
    with pytest.raises(SnapshotTooLarge):
        _normalize(_raw())


def test_card_claims_beyond_the_card_budget_are_rejected_before_attribution(monkeypatch):
    from gpumon.slurm import envelope as envelope_module
    from gpumon.slurm.source import MAX_JOB_CARDS, SnapshotTooLarge

    claimed, expanded = [], [0]
    monkeypatch.setattr(envelope_module, "_claimed_places", lambda *args: claimed.append(args) or {})
    original = source_module._device_indices
    monkeypatch.setattr(source_module, "_device_indices",
                        lambda value: (found := original(value), expanded.__setitem__(0, expanded[0] + len(found)))[0])
    # 64 jobs, each claiming every card of the same 32 nodes: within the node-name budget, but
    # 524,288 card claims for 8,192 cards.
    every_node = "node[001-032]"
    nodes = [_node(f"node{i:03d}", gres="ppu:256", gres_used="ppu:256(IDX:0-255)") for i in range(1, 33)]
    jobs = [_job(job_id, nodes=every_node, gres_detail=["ppu:256(IDX:0-255)"] * 32,
                 tres_alloc_str="cpu=16,gres/ppu=8192", job_resources={"nodes": {"list": every_node}, "cpus": 16})
            for job_id in range(1, 65)]
    telemetry = _telemetry({f"node{i:03d}": _cards(256) for i in range(1, 33)})
    with pytest.raises(SnapshotTooLarge):
        _normalize(_raw(nodes=nodes, jobs=jobs, telemetry=telemetry))
    assert not claimed and expanded[0] <= MAX_JOB_CARDS + 256


def test_job_hostlists_beyond_the_budget_are_rejected_before_any_output(monkeypatch):
    from gpumon.slurm import envelope as envelope_module
    from gpumon.slurm.source import SnapshotTooLarge

    built = []
    monkeypatch.setattr(envelope_module, "build_snapshot", lambda *args, **kwargs: built.append("snapshot"))
    original = envelope_module.validate_rows
    monkeypatch.setattr(envelope_module, "validate_rows",
                        lambda field, rows: built.append(field) or original(field, rows))
    every_node = "n" * 100 + "[0001-1024]"
    jobs = [_job(job_id, nodes=every_node, gres_detail=[],
                 job_resources={"nodes": {"list": every_node, "count": 1024}, "cpus": 16}) for job_id in range(1, 5001)]
    with pytest.raises(SnapshotTooLarge):
        _normalize(_raw(jobs=jobs))
    assert "jobs" not in built and "snapshot" not in built


def test_failed_accounting_and_stale_core_rows_are_marked_failed():
    raw = _raw(accounting={"at": NOW - 60, "ok": False})
    raw["sections"]["nodes"].update(ok=False, at=NOW - 600)
    snapshot = _normalize(raw)
    assert snapshot.sources["accounting"].state == "error" and snapshot.finished == []
    assert snapshot.sources["nodes"].model_dump() == {"state": "error", "at": NOW - 600}
    raw = _raw(accounting={"at": NOW, "ok": True, "text": "not|sacct\n"})
    assert _normalize(raw).sources["accounting"].state == "error"


# ── Idle without memory ─────────────────────────────────────────────────────


def _idle_run(idle_uses_memory, tmp_path):
    cfg = SlurmSettings(enabled=True, db_path=tmp_path / "slurm.db", clusters=[
        _inbox_cluster(id="pilot", idle_enabled=True, card_memory=False, idle_uses_memory=idle_uses_memory)])
    store = SlurmStore(cfg.db_path)
    store.init()
    start = NOW
    for step in range(17):
        ts = start + step * cfg.poll_interval_s
        data = example_snapshot(ts, compute=0)
        data["jobs"][0]["started_at"] = start - 60
        card = data["nodes"][0]["cards"][0]
        card.update(memory_used_mib=None, memory_total_mib=None)
        assert store.ingest(Snapshot.model_validate(data), cfg.clusters[0], cfg)
    return store.latest("pilot")[2]["30_0"]


def test_idle_without_memory_advances_on_compute_alone(tmp_path):
    status = _idle_run(False, tmp_path)
    assert (status["state"], status["seconds"]) == ("warning", 16 * 120)


def test_idle_with_memory_waits_for_memory_readings(tmp_path):
    assert _idle_run(True, tmp_path)["state"] == "unknown"


def test_idle_without_memory_sees_compute_use(tmp_path):
    cfg = SlurmSettings(enabled=True, db_path=tmp_path / "slurm.db",
                        clusters=[_inbox_cluster(id="pilot", idle_enabled=True, idle_uses_memory=False)])
    store = SlurmStore(cfg.db_path)
    store.init()
    data = example_snapshot(NOW, compute=3)
    data["nodes"][0]["cards"][0]["memory_used_mib"] = None
    store.ingest(Snapshot.model_validate(data), cfg.clusters[0], cfg)
    assert store.latest("pilot")[2]["30_0"]["state"] == "in_use"
    # Memory in use without compute no longer counts when memory is ignored.
    data = example_snapshot(NOW + 120, compute=0)
    data["nodes"][0]["cards"][0]["memory_used_mib"] = 4096
    data["jobs"][0]["started_at"] = NOW + 60
    store.ingest(Snapshot.model_validate(data), cfg.clusters[0], cfg)
    assert store.latest("pilot")[2]["30_0"]["state"] == "observing"


def _idle_store(tmp_path, cluster=None, **settings):
    cluster = cluster or _inbox_cluster(id="pilot", idle_enabled=True)
    cfg = SlurmSettings(enabled=True, db_path=tmp_path / "slurm.db", clusters=[cluster], **settings)
    store = SlurmStore(cfg.db_path)
    store.init()
    return cfg, store


def _idle_step(cfg, store, ts, *, compute, sampled_at, started_at=NOW - 1000):
    data = example_snapshot(ts, compute=compute)
    data["jobs"][0]["started_at"] = started_at
    data["nodes"][0]["cards"][0]["sampled_at"] = sampled_at
    assert store.ingest(Snapshot.model_validate(data), cfg.clusters[0], cfg)
    status = store.latest("pilot")[2]["30_0"]
    return status["state"], status["seconds"]


def test_pushed_samples_may_lag_the_envelope_by_more_than_one_interval(tmp_path):
    cfg, store = _idle_store(tmp_path)
    # Pushes every 120 s whose card samples are 130 s old: older than the previous envelope.
    assert _idle_step(cfg, store, NOW, compute=60, sampled_at=NOW - 130) == ("in_use", 0)
    steps = [_idle_step(cfg, store, NOW + n * 120, compute=0, sampled_at=NOW + n * 120 - 130) for n in range(1, 5)]
    assert steps == [("observing", 0), ("observing", 120), ("observing", 240), ("observing", 360)]
    # The same sample once more is no new observation, and it breaks the continuous count.
    assert _idle_step(cfg, store, NOW + 600, compute=0, sampled_at=NOW + 480 - 130) == ("unknown", None)
    assert _idle_step(cfg, store, NOW + 720, compute=0, sampled_at=NOW + 720 - 130) == ("observing", 0)


def test_idle_uses_no_sample_older_than_two_intervals(tmp_path):
    cfg, store = _idle_store(tmp_path)
    # Each push is 120 s later, but its sample only 1 s later: the evidence falls behind.
    assert _idle_step(cfg, store, NOW, compute=0, sampled_at=NOW - 30) == ("observing", 0)
    assert _idle_step(cfg, store, NOW + 120, compute=0, sampled_at=NOW - 29) == ("observing", 120)
    assert _idle_step(cfg, store, NOW + 240, compute=0, sampled_at=NOW - 28) == ("unknown", None)


def _stored_without_sample_times(tmp_path):
    """A store whose idle state was written before per-card sample times were kept."""
    import sqlite3

    cfg, store = _idle_store(tmp_path)
    _idle_step(cfg, store, NOW, compute=0, sampled_at=NOW - 130, started_at=NOW - 1800)
    with sqlite3.connect(cfg.db_path) as db:
        db.execute("""UPDATE snapshots SET idle='{"30_0":{"state":"observing","seconds":1680,"_started_at":%d,
                      "_last_ts":%d,"_idle_since":%d,"_from_start":true,"_used_before":false,"_seen_at":%d}}'"""
                   % (NOW - 1800, NOW, NOW - 1680, NOW))
    return cfg, store


def test_old_idle_state_does_not_count_a_used_sample_again(tmp_path):
    cfg, store = _stored_without_sample_times(tmp_path)
    assert _idle_step(cfg, store, NOW + 120, compute=0, sampled_at=NOW - 130, started_at=NOW - 1800) == ("unknown", None)


def test_old_idle_state_continues_with_a_newer_sample(tmp_path):
    cfg, store = _stored_without_sample_times(tmp_path)
    assert _idle_step(cfg, store, NOW + 120, compute=0, sampled_at=NOW + 110, started_at=NOW - 1800) == ("warning", 1800)
    # From then on each card's own last sample decides, so a lagging sample counts again.
    assert _idle_step(cfg, store, NOW + 240, compute=0, sampled_at=NOW + 115, started_at=NOW - 1800) == ("warning", 1920)


def test_pulled_samples_must_still_be_newer_than_the_previous_snapshot(tmp_path):
    cluster = ClusterSettings(id="pilot", name="Pilot", replay_file=tmp_path / "unused.json", idle_enabled=True)
    cfg, store = _idle_store(tmp_path, cluster)
    assert _idle_step(cfg, store, NOW, compute=60, sampled_at=NOW - 130) == ("in_use", 0)
    assert _idle_step(cfg, store, NOW + 120, compute=0, sampled_at=NOW - 10) == ("unknown", None)


def test_a_cluster_interval_sets_the_idle_gap(tmp_path):
    cfg, store = _idle_store(tmp_path, _inbox_cluster(id="pilot", idle_enabled=True, interval_s=300), stale_after_s=600)
    steps = [_idle_step(cfg, store, NOW + n * 300, compute=0, sampled_at=NOW + n * 300 - 30) for n in range(3)]
    assert [seconds for _, seconds in steps] == [0, 300, 600]
    cfg, store = _idle_store(tmp_path / "global", stale_after_s=600)
    steps = [_idle_step(cfg, store, NOW + n * 300, compute=0, sampled_at=NOW + n * 300 - 30) for n in range(3)]
    assert [seconds for _, seconds in steps] == [0, 0, 0]
    with pytest.raises(ValueError, match="interval"):
        SlurmSettings(clusters=[_inbox_cluster(interval_s=300)])


def _never_used(tmp_path, *, lag, phase, started_before=0, hours=2.5):
    """Push every 120 s for a job that never uses its cards; return the idle states seen, in order."""
    from test_slurm_source import _slurm_value

    cluster = _inbox_cluster(idle_enabled=True, card_memory=False, idle_uses_memory=False, jobs_complete=True,
                             interval_s=120)
    cfg, store = _idle_store(tmp_path, cluster)
    start = NOW - started_before
    seen = []
    ts = NOW + phase
    while ts < NOW + hours * 3600:
        raw = _raw(jobs=[_job(start_time=_slurm_value(start))], collected_at=ts,
                   telemetry=_telemetry({"node001": _cards(4, compute=0.0, memory=False, sampled_at=ts - lag)}, at=ts - lag))
        for section in raw["sections"].values():
            section["at"] = ts - 2
        store.ingest(_normalize(raw, cluster, ts), cluster, cfg)
        state = store.latest("example-slurm")[2]["41"]["state"]
        if not seen or seen[-1] != state:
            seen.append(state)
        ts += 120
    return seen


@pytest.mark.parametrize("lag", [0, 60, 90, 130, 150])
def test_a_job_that_never_used_its_cards_reaches_would_cancel_in_push_mode(tmp_path, lag):
    for phase in (10, 70, 110):
        seen = _never_used(tmp_path / str(phase), lag=lag, phase=phase)
        assert seen[-2:] == ["warning", "would_cancel"], (phase, seen)


def test_a_job_first_observed_long_after_its_start_is_not_counted_from_start(tmp_path):
    assert _never_used(tmp_path, lag=60, phase=10, started_before=3 * 3600)[-1] == "observing"


def test_overview_reports_card_memory():
    from gpumon.slurm.view import overview

    assert overview(_inbox_cluster(card_memory=False), None, False, {}, NOW, 480)["features"]["card_memory"] is False
    assert overview(_inbox_cluster(), None, False, {}, NOW, 480)["features"]["card_memory"] is True


# ── Configuration ───────────────────────────────────────────────────────────


def test_inbox_settings_are_validated():
    with pytest.raises(ValueError, match="secret_env"):
        ClusterSettings(id="pilot", name="Pilot", inbox=True)
    with pytest.raises(ValueError, match="exactly one of"):
        ClusterSettings(id="pilot", name="Pilot", inbox=True, secret_env="SHARED_KEY", replay_file="sample.json")
    with pytest.raises(ValueError, match="exactly one of"):
        ClusterSettings(id="pilot", name="Pilot")
    with pytest.raises(ValueError):
        _inbox_cluster(gres_names=["ppu", "ppu"])
    for host in ("0.0.0.0", "192.0.2.1", "::", "localhost", "example.invalid"):
        with pytest.raises(ValueError, match="loopback"):
            SlurmSettings(inbox_host=host)
    assert SlurmSettings(inbox_host="::1").inbox_host == "::1"
    assert SlurmSettings(poll_interval_s=300, stale_after_s=600).poll_interval_s == 300


def test_inbox_settings_load_from_toml(tmp_path, monkeypatch):
    from gpumon.slurm.config import load_slurm_settings

    path = tmp_path / "slurm.toml"
    path.write_text('enabled = true\ninbox_host = "0.0.0.0"\n[[clusters]]\nid = "pilot"\nname = "Pilot"\n'
                    'inbox = true\nsecret_env = "SHARED_KEY"\n')
    monkeypatch.setenv("GPUMON_SLURM_CONFIG", str(path))
    with pytest.raises(ValueError, match="loopback"):
        load_slurm_settings()


# ── Bounded memory for a signed envelope ────────────────────────────────────


def _count(value):
    return {"set": True, "infinite": False, "number": value}


def _largest(cards=8192, jobs=5000, per_node=8):
    """The largest legitimate envelope: 1024 nodes, 128 partitions and every field the sender keeps."""
    nodes = [_node(f"node{i:04d}", features=["pool_rack%d" % (i // 32), "x86_64", "ib", "nvme"],
                   gres=f"ppu:{per_node}(S:0-1)", gres_used=f"ppu:{per_node}(IDX:0-{per_node - 1})",
                   tres=f"cpu=128,mem=1000G,billing=128,gres/ppu={per_node}", tres_used="cpu=64,mem=500G",
                   state=["MIXED"], reason=None, partitions=["train", "debug", "long"], real_memory=_count(1024000),
                   alloc_memory=_count(512000), cpus=_count(128), alloc_cpus=_count(64)) for i in range(1, 1025)]
    for node in nodes:
        del node["address"]
    rows = []
    for j in range(jobs):
        running = j < 4000
        node = f"node{j % 1024 + 1:04d}"
        rows.append({
            "job_id": _count(100000 + j), "array_job_id": _count(0), "array_task_id": _count(None),
            "het_job_id": _count(0), "het_job_offset": _count(0), "job_state": ["RUNNING" if running else "PENDING"],
            "nodes": node if running else "", "tres_req_str": "cpu=16,mem=64G,node=1,billing=16,gres/ppu=1",
            "tres_alloc_str": "cpu=16,mem=64G,node=1,billing=16,gres/ppu=1" if running else "",
            "tres_per_job": "", "tres_per_node": "gres/ppu:1", "tres_per_socket": "", "tres_per_task": "",
            "tasks": _count(1), "node_count": _count(1), "max_nodes": _count(1), "job_size_str": [],
            "job_resources": {"nodes": {"list": node}, "cpus": _count(16)} if running else {},
            "gres_detail": [f"ppu:1(IDX:{j // 1024})"] if running else [], "name": "training-run-%05d" % j,
            "user_name": "user%03d" % (j % 300), "account": "group-%02d" % (j % 40), "partition": "train",
            "qos": "normal", "state_reason": "None" if running else "Resources", "cpus": _count(16),
            "submit_time": _count(NOW - 7200), "start_time": _count(NOW - 3600 if running else 0)})
    partitions = [{"name": f"part{i:03d}", "partition": {"state": ["UP"]}, "nodes": {"configured": "node[0001-1024]"}}
                  for i in range(128)]
    telemetry = _telemetry({f"node{i:04d}": [
        {"index": c, "uuid": f"PPU-{i:04d}-{c:02d}-0123456789abcdef", "model": "Example PPU", "compute_pct": 37.5,
         "memory_used_mib": 40960.0, "memory_total_mib": 98304.0, "sampled_at": NOW - 30} for c in range(per_node)]
        for i in range(1, cards // per_node + 1)})
    return _raw(nodes=nodes, jobs=rows, partitions=partitions, telemetry=telemetry)


def _body(raw):
    return json.dumps(raw, separators=(",", ":")).encode()


@pytest.mark.parametrize("raw", [_largest(), _largest(cards=16384, jobs=3500, per_node=16)])
def test_the_largest_legitimate_envelopes_are_accepted(raw):
    from gpumon.slurm.envelope import parse_envelope
    from gpumon.slurm.model import MAX_SNAPSHOT_BYTES

    body = _body(raw)
    assert len(body) <= MAX_SNAPSHOT_BYTES
    snapshot = normalize(parse_envelope(body), _inbox_cluster(jobs_complete=True), NOW)
    assert len(snapshot.nodes) == 1024 and len(snapshot.jobs) == len(raw["sections"]["jobs"]["rows"])
    assert sum(len(node.cards) for node in snapshot.nodes) == sum(map(len, raw["telemetry"]["nodes"].values()))


def _hostile(unit, count, *, top_level=False):
    body = _body(_raw())
    filler = b'"zz":[' + b",".join([unit] * count) + b"],"
    if top_level:
        return b"{" + filler + body[1:]
    marker = b'"rows":[{'
    at = body.index(marker) + len(marker)
    return body[:at] + filler + body[at:]


@pytest.mark.parametrize(("unit", "limit", "top_level"), [
    (b"[]", "MAX_JSON_CONTAINERS", False), (b"{}", "MAX_JSON_CONTAINERS", False), (b"[[]]", "MAX_JSON_CONTAINERS", True),
    (b"1.5", "MAX_JSON_SEPARATORS", False), (b'"ab"', "MAX_JSON_SEPARATORS", False), (b"[" * 60 + b"]" * 60, None, False),
])
def test_hostile_structure_is_refused_before_any_json_parsing(monkeypatch, unit, limit, top_level):
    from gpumon.slurm import envelope as envelope_module

    count = getattr(envelope_module, limit) + 1 if limit else 20_000
    parsed = []
    monkeypatch.setattr(envelope_module.Envelope, "model_validate_json", classmethod(lambda cls, data: parsed.append(1)))
    with pytest.raises(source_module.SnapshotTooLarge):
        envelope_module.parse_envelope(_hostile(unit, count, top_level=top_level))
    assert parsed == []


def test_separators_inside_strings_do_not_count():
    from gpumon.slurm.envelope import MAX_JSON_SEPARATORS, parse_envelope

    names = "," * 400
    jobs = [_job(job_id, name=names, gres_detail=[]) for job_id in range(1, 2501)]
    body = _body(_raw(jobs=jobs))
    assert body.count(b",") > MAX_JSON_SEPARATORS
    assert len(normalize(parse_envelope(body), _inbox_cluster(), NOW).jobs) == 2500


def test_digests_beyond_the_card_cap_are_refused_before_normalization(monkeypatch):
    from gpumon.slurm import envelope as envelope_module
    from gpumon.slurm.envelope import MAX_TELEMETRY_CARDS, parse_envelope

    nodes = [_node(f"node{i:04d}", gres="ppu:256") for i in range(1, 66)]
    telemetry = _telemetry({f"node{i:04d}": [{"index": c} for c in range(256)] for i in range(1, 66)})
    assert sum(map(len, telemetry["nodes"].values())) > MAX_TELEMETRY_CARDS
    with pytest.raises(ValueError, match="too many cards"):
        parse_envelope(_body(_raw(nodes=nodes, telemetry=telemetry)))


@pytest.mark.parametrize("field", ["gres_detail", "tres_req_str", "tres_alloc_str", "tres_per_node", "nodes"])
def test_long_raw_strings_are_never_split(monkeypatch, field):
    from gpumon.slurm.source import MAX_FIELD_CHARS

    split = []
    original = source_module._split_outside
    monkeypatch.setattr(source_module, "_split_outside", lambda value, *args: split.append(len(value)) or original(value, *args))
    long = ",".join(["ppu:1"] * (MAX_FIELD_CHARS // 6 + 1))
    job = _job(**{field: [long] if field == "gres_detail" else long})
    if field == "nodes":
        with pytest.raises(ValueError):
            _normalize(_raw(jobs=[job]))
    else:
        _normalize(_raw(jobs=[job]))
    assert all(length <= MAX_FIELD_CHARS for length in split)


def test_the_web_process_config_does_not_load_the_source_service():
    import os
    import subprocess
    import sys
    from pathlib import Path

    code = "import sys, gpumon.slurm.config; assert 'gpumon.slurm.source' not in sys.modules, 'source loaded'"
    src = str(Path(__file__).parents[1] / "src")
    subprocess.run([sys.executable, "-c", code], check=True, env={**os.environ, "PYTHONPATH": src})
