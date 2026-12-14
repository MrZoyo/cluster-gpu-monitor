"""Push mode: raw envelope normalization, push settings and the idle rule without card memory."""
import json

import pytest

from gpumon.slurm.source import SnapshotTooLarge
from gpumon.slurm.config import ClusterSettings, SlurmSettings
from gpumon.slurm.envelope import Envelope, normalize
from gpumon.slurm.model import Snapshot
from gpumon.slurm.store import SlurmStore
from test_slurm_monitor import example_snapshot
from test_slurm_source import _job, _node, _partition, _slurm_value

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
    (_telemetry({"node001": _cards(4)}, gres="custom"), "error"),
    (_telemetry({"node001": _cards(4), "elsewhere": _cards(1)}), "partial"),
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
])
def test_empty_queue_warning_is_success(change, partial):
    raw = _raw()
    raw["sections"]["jobs"].update(change)
    assert _normalize(raw).sources["jobs"].state == ("partial" if partial else "ok")


@pytest.mark.parametrize("change", [
    {"parser": "data_parser/v0.0.44"}, {"cluster": "other"}, {"errors": 1}, {"rows": None},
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


def test_total_card_claims_are_bounded():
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


def test_failed_accounting_and_stale_core_rows_are_marked_failed():
    raw = _raw(accounting={"at": NOW - 60, "ok": False})
    raw["sections"]["nodes"].update(ok=False, at=NOW - 600)
    snapshot = _normalize(raw)
    assert snapshot.sources["accounting"].state == "error" and snapshot.finished == []
    assert snapshot.sources["nodes"].model_dump() == {"state": "error", "at": NOW - 600}
    raw = _raw(accounting={"at": NOW, "ok": True, "text": "not|sacct\n"})
    assert _normalize(raw).sources["accounting"].state == "error"


# ── Idle without memory ─────────────────────────────────────────────────────


def _idle_store(tmp_path, cluster=None, **settings):
    cluster = cluster or _inbox_cluster(id="pilot", idle_enabled=True)
    cfg = SlurmSettings(enabled=True, db_path=tmp_path / "slurm.db", clusters=[cluster], **settings)
    store = SlurmStore(cfg.db_path)
    store.init()
    return cfg, store


def _idle_step(cfg, store, ts, *, compute, sampled_at, started_at=NOW - 1000, memory=0):
    data = example_snapshot(ts, compute=compute)
    data["jobs"][0]["started_at"] = started_at
    data["nodes"][0]["cards"][0].update(sampled_at=sampled_at, memory_used_mib=memory)
    assert store.ingest(Snapshot.model_validate(data), cfg.clusters[0], cfg)
    status = store.latest("pilot")[2]["30_0"]
    return status["state"], status["seconds"]


def test_missing_memory_blocks_only_idle_rules_that_require_it(tmp_path):
    cfg, store = _idle_store(tmp_path)
    assert _idle_step(cfg, store, NOW, compute=0, sampled_at=NOW, memory=None) == ("unknown", None)
    cfg.clusters[0].idle_uses_memory = False
    assert _idle_step(cfg, store, NOW + 120, compute=3, sampled_at=NOW + 120, memory=None) == ("in_use", 0)
    assert _idle_step(cfg, store, NOW + 240, compute=0, sampled_at=NOW + 240, memory=4096) == ("observing", 0)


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


@pytest.mark.parametrize(("started_before", "expected"), [(0, "would_cancel"), (10800, "observing")])
def test_first_valid_lagged_observation_controls_never_used_alerts(tmp_path, started_before, expected):
    # The first eligible sample is within two intervals, even though its envelope arrives later.
    cluster = _inbox_cluster(idle_enabled=True, card_memory=False, idle_uses_memory=False, jobs_complete=True,
                             interval_s=120)
    cfg, store = _idle_store(tmp_path, cluster)
    start = NOW - started_before
    lag = 150
    for ts in range(NOW + 10, NOW + 4200, 120):
        raw = _raw(jobs=[_job(start_time=_slurm_value(start))], collected_at=ts,
                   telemetry=_telemetry({"node001": _cards(4, compute=0.0, memory=False, sampled_at=ts - lag)}, at=ts - lag))
        for section in raw["sections"].values():
            section["at"] = ts - 2
        store.ingest(_normalize(raw, cluster, ts), cluster, cfg)
    assert store.latest(CLUSTER)[2]["41"]["state"] == expected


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
            "qos": "normal", "requeue": False, "state_reason": "None" if running else "Resources", "cpus": _count(16),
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


@pytest.mark.parametrize(("cards", "jobs"), [(8192, 5000), (16384, 3500)])
def test_the_largest_legitimate_envelopes_are_accepted(cards, jobs):
    raw = _largest(cards, jobs, cards // 1024)
    from gpumon.slurm.envelope import parse_envelope
    from gpumon.slurm.model import MAX_SNAPSHOT_BYTES

    body = _body(raw)
    assert len(body) <= MAX_SNAPSHOT_BYTES
    snapshot = normalize(parse_envelope(body), _inbox_cluster(jobs_complete=True), NOW)
    assert len(snapshot.nodes) == 1024 and len(snapshot.jobs) == len(raw["sections"]["jobs"]["rows"])
    assert sum(len(node.cards) for node in snapshot.nodes) == sum(map(len, raw["telemetry"]["nodes"].values()))


def _hostile(unit, count):
    body = _body(_raw())
    filler = b'"zz":[' + b",".join([unit] * count) + b"],"
    marker = b'"rows":[{'
    at = body.index(marker) + len(marker)
    return body[:at] + filler + body[at:]


def test_excessive_json_elements_are_rejected():
    from gpumon.slurm.envelope import MAX_JSON_SEPARATORS, parse_envelope

    with pytest.raises(SnapshotTooLarge):
        parse_envelope(_hostile(b"1.5", MAX_JSON_SEPARATORS + 1))


def test_separators_inside_strings_do_not_count():
    from gpumon.slurm.envelope import MAX_JSON_SEPARATORS, parse_envelope

    names = "," * 400
    jobs = [_job(job_id, name=names, gres_detail=[]) for job_id in range(1, 2501)]
    body = _body(_raw(jobs=jobs))
    assert body.count(b",") > MAX_JSON_SEPARATORS
    assert len(normalize(parse_envelope(body), _inbox_cluster(), NOW).jobs) == 2500


def test_digests_beyond_the_card_cap_are_refused():
    from gpumon.slurm.envelope import MAX_TELEMETRY_CARDS, parse_envelope

    nodes = [_node(f"node{i:04d}", gres="ppu:256") for i in range(1, 66)]
    telemetry = _telemetry({f"node{i:04d}": [{"index": c} for c in range(256)] for i in range(1, 66)})
    assert sum(map(len, telemetry["nodes"].values())) > MAX_TELEMETRY_CARDS
    with pytest.raises(ValueError, match="too many cards"):
        parse_envelope(_body(_raw(nodes=nodes, telemetry=telemetry)))
