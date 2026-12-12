"""The stdlib sender in contrib/slurm-push: allowlist, envelope, Python 3.6 syntax and a round trip."""
import ast
import asyncio
import importlib.util
import io
import json
import os
import re
import stat
import time
from pathlib import Path

import pytest

from gpumon.slurm import accounting, source as source_module
from gpumon.slurm.collector import Inbox
from gpumon.slurm.config import ClusterSettings, SlurmSettings
from gpumon.slurm.envelope import Envelope, normalize
from gpumon.slurm.source import (
    PARSER, SLURM_COMMANDS, SlurmSource, SourceConfig, normalize_jobs, normalize_nodes, normalize_partitions,
)
from gpumon.slurm.store import SlurmStore
from test_slurm_source import _envelope, _job, _node, _partition, _slurm_value

SENDER_PATH = Path(__file__).parents[1] / "contrib" / "slurm-push" / "gpumon_slurm_push.py"
SHARED_KEY = "example-shared-key-for-tests-0123456789"
CLUSTER = "example-slurm"
SACCT = "41|sSLUID|check|dev|general|train|normal|COMPLETED|2026-11-30T16:00:00|2026-11-30T16:15:00|900|cpu=16,gres/ppu=2\n"


@pytest.fixture(scope="module")
def sender():
    spec = importlib.util.spec_from_file_location("gpumon_slurm_push", SENDER_PATH)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _planted(record):
    return {**record, "command": "/home/alice/run.sh --token x", "current_working_directory": "/home/alice",
            "standard_output": "/home/alice/out.log", "environment": ["HOME=/home/alice"], "script": "#!/bin/sh"}


def _nodes():
    return [_planted(_node()), _node("node002", gres="", gres_used="", features=[], state=["IDLE"])]


def _jobs():
    return [
        _planted(_job()),
        _job(42, job_state=["PENDING"], tres_req_str="cpu=32,mem=8G", tres_per_node="gres:ppu:2", nodes="",
             tres_alloc_str="", job_resources={}, gres_detail=[], node_count=_slurm_value(2),
             max_nodes=_slurm_value(2), state_reason="Resources"),
        _job(43, array_job_id=_slurm_value(43), array_task_id=_slurm_value(1), gres_detail=["ppu:1(IDX:4)"],
             tres_alloc_str="cpu=16,gres/ppu=1"),
        _job(44, het_job_id=_slurm_value(40), het_job_offset=_slurm_value(1), gres_detail=["ppu(IDX:1,2)"],
             tres_alloc_str="cpu=16"),
        _job(45, job_state=["PENDING"], tres_req_str=None, tres_per_task="gres/ppu:1", tasks=_slurm_value(4),
             nodes="", tres_alloc_str="", job_resources={}, gres_detail=[], job_size_str=[]),
    ]


def _outputs(directory: Path, *, accounting_text=SACCT):
    directory.mkdir(exist_ok=True)
    partitions = [_planted(_partition())]
    for field, rows in (("nodes", _nodes()), ("partitions", partitions), ("jobs", _jobs())):
        (directory / f"{field}.json").write_text(_envelope(field, rows, cluster=CLUSTER))
    if accounting_text is not None:
        (directory / "sacct.txt").write_text(accounting_text)
    return directory


def _config(tmp_path, **override):
    key_file = tmp_path / "secret"
    if not key_file.exists():
        key_file.write_text(SHARED_KEY + "\n")
        key_file.chmod(0o600)
    path = tmp_path / "push.json"
    path.write_text(json.dumps({"cluster_id": CLUSTER, "url": "https://monitor.example.invalid/ingest/slurm/x",
                                "secret_file": str(key_file), **override}))
    return path


def _cluster(**override):
    return ClusterSettings(**{"id": CLUSTER, "name": "Example", "inbox": True, "secret_env": "GPUMON_TEST_PUSH_SECRET",
                              "group_feature_prefix": "pool_", "jobs_complete": True, **override})


# ── Compatibility with the Monitor ──────────────────────────────────────────


def test_sender_runs_the_service_queries(sender):
    assert dict(sender.SLURM_COMMANDS) == SLURM_COMMANDS
    assert sender.PARSER == PARSER
    assert sender.SACCT_FIELDS == accounting.SACCT_FIELDS
    assert sender.MAX_JSON_BYTES == source_module.MAX_SNAPSHOT_BYTES
    assert sender.MAX_FIELD_CHARS == source_module.MAX_FIELD_CHARS
    from gpumon.slurm.envelope import MAX_TELEMETRY_CARDS
    assert sender.MAX_TELEMETRY_CARDS == MAX_TELEMETRY_CARDS


class _Tracked(dict):
    """Record every key the normalizer reads, with its path."""

    def __init__(self, value, path, reads):
        super().__init__({key: _track(item, f"{path}{key}.", reads) for key, item in value.items()})
        self._path, self._reads = path, reads

    def get(self, key, default=None):
        self._reads.add(self._path + key)
        return super().get(key, default)


def _track(value, path, reads):
    return _Tracked(value, path, reads) if isinstance(value, dict) else value


def test_allowlist_is_exactly_what_the_normalizer_reads(sender):
    config = SourceConfig(cluster_id=CLUSTER, group_feature_prefix="pool_")
    variants = {
        "nodes": [*_nodes(), _node("node003", gres=None, gres_used=None, tres="cpu=8,gres/gpu=2", tres_used="")],
        "partitions": [_partition()],
        "jobs": _jobs(),
    }
    normalizers = {"nodes": lambda rows: normalize_nodes(rows, config),
                   "partitions": normalize_partitions, "jobs": lambda rows: normalize_jobs(rows, config)}
    for field, records in variants.items():
        reads = set()
        normalizers[field]([_track(record, "", reads) for record in records])
        allowed = set(sender.ALLOWLIST[field])
        # A read below an allowlisted key (such as `submit_time.number`) is covered by that key, and so is
        # the read of its parent object (`partition` on the way to `partition.state`).
        covered = {read for read in reads if any(
            read == key or read.startswith(key + ".") or key.startswith(read + ".") for key in allowed)}
        assert covered == reads, f"{field} reads keys the sender drops: {sorted(reads - covered)}"
        # The keys of a Slurm number object are used when the number is read, even as a bare integer.
        bare = {key: key.rpartition(".")[0] if key.rpartition(".")[2] in sender.NUMBER else key for key in allowed}
        used = {key for key in allowed if any(read in (key, bare[key]) or read.startswith(key + ".") for read in reads)}
        assert used == allowed, f"{field} keeps keys nobody reads: {sorted(allowed - used)}"
        # Dropping everything else changes nothing.
        kept = [sender.keep(record, sender.TREES[field]) for record in records]
        assert normalizers[field](kept) == normalizers[field](records)


def test_kept_leaves_carry_no_nested_objects(sender):
    planted = {"path": "/home/alice"}
    node = _node(real_memory={"set": True, "infinite": False, "number": 2048, "note": planted},
                 features=["pool_rack1", planted, ["/home/alice"]], reason=planted, cpus=planted)
    kept = sender.keep(node, sender.TREES["nodes"])
    assert "/home/alice" not in json.dumps(kept)
    assert kept["real_memory"] == {"set": True, "infinite": False, "number": 2048}
    assert kept["features"] == ["pool_rack1", {}, []] and kept["reason"] == {} and kept["cpus"] == {}
    job = _job(submit_time={"set": True, "number": 100, "infinite": False, "when": planted},
               job_resources={"nodes": {"list": "node001", "whole": planted}, "cpus": 16, "extra": planted},
               gres_detail=["ppu:2(IDX:0,3)", planted])
    kept = sender.keep(job, sender.TREES["jobs"])
    assert "/home/alice" not in json.dumps(kept)
    assert kept["job_resources"] == {"nodes": {"list": "node001"}, "cpus": 16}
    config = SourceConfig(cluster_id=CLUSTER)
    assert normalize_jobs([kept], config) == normalize_jobs([job], config)


def test_over_long_strings_are_sent_as_the_receiver_reads_them(sender):
    long = "x," * sender.MAX_FIELD_CHARS
    job = _job(name=long, nodes=long, gres_detail=[long], tres_req_str=long, tres_per_node=long)
    kept = sender.keep(job, sender.TREES["jobs"])
    assert kept["name"] == kept["nodes"] == kept["tres_req_str"] == {} and kept["gres_detail"] == [{}]
    config = SourceConfig(cluster_id=CLUSTER)
    with pytest.raises(ValueError):
        normalize_jobs([job], config)
    with pytest.raises(ValueError):
        normalize_jobs([kept], config)
    del job["nodes"], kept["nodes"]
    assert normalize_jobs([kept], config) == normalize_jobs([job], config)


@pytest.mark.parametrize("chunk", [1, 3, 64 * 1024])
def test_records_are_decoded_one_at_a_time_across_chunk_boundaries(sender, monkeypatch, chunk):
    monkeypatch.setattr(sender, "READ_CHUNK", chunk)
    jobs = [*_jobs(), _job(46, name="训练任务 ✓", tasks=_slurm_value(1234567890))]
    text = json.dumps(json.loads(_envelope("jobs", jobs, cluster=CLUSTER)), indent=3, ensure_ascii=False)
    section = sender.slurm_section("jobs", io.BytesIO(text.encode()), 1)
    assert section["rows"] == [sender.keep(job, sender.TREES["jobs"]) for job in json.loads(text)["jobs"]]
    for broken in (text.replace("1234567890", "NaN"), text + "{}", text.replace('"jobs": [', '"jobs": [1,'),
                   text.replace('"jobs": [', '"jobs": {"a": 1}, "x": [')):
        with pytest.raises((ValueError, sender.PushError)):
            sender.slurm_section("jobs", io.BytesIO(broken.encode()), 1)


def test_only_the_empty_queue_warning_text_is_sent(sender):
    output = _envelope("jobs", [], cluster=CLUSTER, warnings=[
        {"description": "Zero jobs to dump"}, {"description": "cannot read /home/alice/.config"}, {"source": "x"}])
    assert sender.slurm_section("jobs", output, 1)["warnings"] == ["Zero jobs to dump", None, None]


def test_collect_from_dir_and_dry_run_produce_an_accepted_envelope(sender, tmp_path, monkeypatch):
    now = int(time.time())
    monkeypatch.setattr(sender.time, "time", lambda: now)
    outputs = _outputs(tmp_path / "saved")
    config = _config(tmp_path)
    sections = tmp_path / "state" / "sections.json"
    sections.parent.mkdir()
    assert sender.main(["collect", "--config", str(config), "--output", str(sections), "--from-dir", str(outputs)]) == 0
    assert stat.S_IMODE(sections.stat().st_mode) == 0o640
    text = sections.read_text()
    for planted in ("current_working_directory", "/home/alice", "run.sh", "HOME=", "standard_output", "#!/bin/sh"):
        assert planted not in text
    telemetry = tmp_path / "telemetry.json"
    telemetry.write_text(json.dumps({"at": now, "ok": True, "gres": "ppu", "extra": "dropped", "nodes": {
        "node001": [{"index": i, "compute_pct": 5.0, "private": "dropped", "sampled_at": now} for i in range(8)]}}))
    envelope_path = tmp_path / "envelope.json"
    assert sender.main(["send", "--config", str(config), "--sections", str(sections), "--telemetry", str(telemetry),
                        "--dry-run", "--output", str(envelope_path)]) == 0
    raw = envelope_path.read_bytes()
    assert b"dropped" not in raw and b"/home/alice" not in raw
    envelope = Envelope.model_validate_json(raw)
    snapshot = normalize(envelope, _cluster(card_memory=False), now)
    assert snapshot.sources["nodes"].state == snapshot.sources["jobs"].state == "ok"
    assert snapshot.sources["telemetry"].state == "ok" and snapshot.sources["accounting"].state == "ok"
    assert [job.id for job in snapshot.jobs] == ["41", "42", "43_1", "40+1", "45"]
    assert {job.id: [(card.node, card.index) for card in job.assigned_cards] for job in snapshot.jobs}["41"] == [
        ("node001", 0), ("node001", 3)]
    assert snapshot.finished[0].allocated_gpus == 2


def test_sender_envelope_matches_the_source_service(sender, tmp_path, monkeypatch):
    now = int(time.time())
    monkeypatch.setattr(sender.time, "time", lambda: now)
    outputs = _outputs(tmp_path / "saved", accounting_text=None)

    async def command(argv, **kwargs):
        for field, args in SLURM_COMMANDS.items():
            if argv == args:
                return (outputs / f"{field}.json").read_text()
        raise AssertionError(argv)

    source = SlurmSource(SourceConfig(cluster_id=CLUSTER, group_feature_prefix="pool_", jobs_complete=True),
                         command=command)
    asyncio.run(source.poll())
    config = _config(tmp_path)
    sections = tmp_path / "sections.json"
    sender.main(["collect", "--config", str(config), "--output", str(sections), "--from-dir", str(outputs)])
    envelope = tmp_path / "envelope.json"
    sender.main(["send", "--config", str(config), "--sections", str(sections), "--dry-run", "--output", str(envelope)])
    snapshot = normalize(Envelope.model_validate_json(envelope.read_bytes()), _cluster(), now)
    assert json.loads(snapshot.model_dump_json()) == json.loads(source.body)


def test_failed_and_old_sections_are_sent_as_failed(sender, tmp_path, monkeypatch):
    now = int(time.time())
    clock = [now - 1000]
    monkeypatch.setattr(sender.time, "time", lambda: clock[0])
    outputs = _outputs(tmp_path / "saved")
    config = _config(tmp_path)
    sections = tmp_path / "sections.json"
    assert sender.main(["collect", "--config", str(config), "--output", str(sections), "--from-dir", str(outputs)]) == 0
    # The next round cannot read the queue: the last good records stay, marked failed, with their time.
    (outputs / "jobs.json").write_text("not json")
    clock[0] = now
    assert sender.main(["collect", "--config", str(config), "--output", str(sections), "--from-dir", str(outputs)]) == 1
    collected = json.loads(sections.read_text())
    assert collected["jobs"]["ok"] is False and collected["jobs"]["at"] == now - 1000 and collected["jobs"]["rows"]
    assert collected["nodes"]["ok"] is True and collected["nodes"]["at"] == now
    collected["nodes"]["at"] = now - 181
    sections.write_text(json.dumps(collected))
    envelope = sender.build_envelope(sender.load_config(str(config)), collected, None, now)
    assert [envelope["sections"][field]["ok"] for field in ("nodes", "partitions", "jobs")] == [False, True, False]
    assert envelope["sections"]["accounting"]["ok"] is True
    assert "telemetry" not in envelope
    snapshot = normalize(Envelope.model_validate(envelope), _cluster(), now)
    assert snapshot.sources["nodes"].state == snapshot.sources["jobs"].state == "error"
    assert not snapshot.jobs_complete


def test_a_result_reporting_errors_keeps_the_last_good_records(sender, tmp_path, monkeypatch):
    now = int(time.time())
    clock = [now - 100]
    monkeypatch.setattr(sender.time, "time", lambda: clock[0])
    outputs = _outputs(tmp_path / "saved")
    config = _config(tmp_path)
    sections = tmp_path / "sections.json"
    assert sender.main(["collect", "--config", str(config), "--output", str(sections), "--from-dir", str(outputs)]) == 0
    good = json.loads(sections.read_text())["jobs"]
    # Slurm exits 0 but lists errors next to whatever records it still printed.
    (outputs / "jobs.json").write_text(_envelope("jobs", [_job(99)], cluster=CLUSTER, errors=[{"error": "x"}]))
    clock[0] = now
    assert sender.main(["collect", "--config", str(config), "--output", str(sections), "--from-dir", str(outputs)]) == 1
    collected = json.loads(sections.read_text())
    assert collected["jobs"] == {**good, "ok": False}
    envelope = sender.build_envelope(sender.load_config(str(config)), collected, None, now)
    snapshot = normalize(Envelope.model_validate(envelope), _cluster(), now)
    assert snapshot.sources["jobs"].model_dump() == {"state": "error", "at": now - 100}
    assert "99" not in [job.id for job in snapshot.jobs]


def test_cached_sections_are_cleaned_again_before_sending(sender, tmp_path):
    # A sections file from an older sender, or edited by hand, with fields the allowlist drops.
    now = int(time.time())
    planted = {"path": "/home/alice"}
    old = {field: {"at": now, "ok": True, "data_parser": "data_parser/" + PARSER, "cluster": CLUSTER, "errors": 0,
                   "warnings": ["cannot read /home/alice/.config"], "debug": planted, "rows": [_planted(row)]}
           for field, row in (("nodes", _node(real_memory={"set": True, "number": 1, "infinite": False, "x": planted})),
                              ("partitions", _partition()), ("jobs", _job(gres_detail=["ppu:2(IDX:0,3)", planted])))}
    old["jobs"]["ok"] = False
    old["accounting"] = {"at": now, "ok": True, "text": SACCT, "command": "/home/alice/sacct.sh"}
    old[sender.ACCOUNTING_ATTEMPT] = now
    envelope = sender.build_envelope(sender.load_config(str(_config(tmp_path))), old, None, now)
    assert "/home/alice" not in json.dumps(envelope)
    sections = envelope["sections"]
    assert [sections[field]["warnings"] for field in ("nodes", "partitions", "jobs")] == [[None]] * 3
    assert sections["nodes"]["rows"][0]["real_memory"] == {"set": True, "number": 1, "infinite": False}
    snapshot = normalize(Envelope.model_validate(envelope), _cluster(), now)
    assert snapshot.sources["jobs"].state == "error" and snapshot.sources["nodes"].state == "partial"
    assert snapshot.sources["accounting"].state == "ok"


def test_unreadable_telemetry_is_sent_as_failed(sender, tmp_path):
    config = sender.load_config(str(_config(tmp_path)))
    now = int(time.time())
    for content in ("not json", "[]", json.dumps({"at": now, "ok": True, "gres": "ppu", "nodes": {"node001": [1]}}),
                    json.dumps({"at": now, "ok": True, "gres": {"name": "ppu"}, "nodes": {}}),
                    json.dumps({"at": now, "ok": True, "gres": "ppu", "nodes": {
                        f"node{i:04d}": [{"index": c} for c in range(256)] for i in range(65)}}),
                    json.dumps({"at": now, "ok": True, "gres": "ppu", "nodes": {"node001": [{"index": 0, "model": {}}]}})):
        (tmp_path / "telemetry.json").write_text(content)
        envelope = sender.build_envelope(config, {}, str(tmp_path / "telemetry.json"), now)
        assert envelope["telemetry"] == {"at": None, "ok": False, "nodes": {}}
    (tmp_path / "telemetry.json").write_text(json.dumps({"at": now - 600, "ok": True, "gres": "ppu", "nodes": {}}))
    assert sender.build_envelope(config, {}, str(tmp_path / "telemetry.json"), now)["telemetry"]["ok"] is False


NOW = 1_796_000_000


def _digest(**card):
    return {"at": NOW, "ok": True, "gres": "ppu", "nodes": {"node001": [{"index": 0, "compute_pct": 5, **card}]}}


BAD_DIGESTS = {
    "float sampled_at": _digest(sampled_at=1_796_000_000.5), "zero sampled_at": _digest(sampled_at=0),
    "sampled_at past 2**53": _digest(sampled_at=2**53), "text index": _digest(index="0"), "index 256": _digest(index=256),
    "negative index": _digest(index=-1), "boolean reading": _digest(compute_pct=True), "text reading": _digest(compute_pct="5"),
    "long uuid": _digest(uuid="u" * 161), "long model": _digest(model="m" * 513), "model not text": _digest(model=1),
    "uppercase gres": {**_digest(), "gres": "PPU"}, "ok without gres": {**_digest(), "gres": None},
    "float at": {**_digest(), "at": NOW + 0.5}, "zero at": {**_digest(), "at": 0},
    "long node name": {**_digest(), "nodes": {"n" * 129: [{"index": 0}]}},
    "257 cards on a node": {**_digest(), "nodes": {"node001": [{"index": i % 256} for i in range(257)]}},
    "1025 nodes": {**_digest(), "nodes": {f"node{i:04d}": [] for i in range(1025)}},
    "16385 cards": {**_digest(), "nodes": {f"node{i:04d}": [{"index": c} for c in range(256)] for i in range(64)}
                    | {"node9999": [{"index": 0}]}},
}


@pytest.mark.parametrize("name", sorted(BAD_DIGESTS))
def test_sender_and_receiver_refuse_the_same_digests(sender, tmp_path, name):
    from gpumon.slurm.envelope import Telemetry

    digest = BAD_DIGESTS[name]
    with pytest.raises(ValueError):
        Telemetry.model_validate_json(json.dumps(digest))
    path = tmp_path / "telemetry.json"
    path.write_text(json.dumps(digest))
    assert sender.load_telemetry(str(path), NOW, 3600) == {"at": None, "ok": False, "nodes": {}}


def test_a_digest_the_receiver_accepts_goes_out_as_is(sender, tmp_path):
    from gpumon.slurm.envelope import Telemetry

    digest = _digest(uuid="u" * 160, model="m" * 512, memory_used_mib=1.5, memory_total_mib=None, sampled_at=NOW)
    digest["nodes"]["n" * 128] = [{"index": 255, "private": "dropped"}]
    path = tmp_path / "telemetry.json"
    path.write_text(json.dumps(digest))
    sent = sender.load_telemetry(str(path), NOW, 3600)
    assert sent["ok"] is True and sent["nodes"]["n" * 128] == [{"index": 255}]
    Telemetry.model_validate_json(json.dumps(sent))


def test_not_a_number_is_refused_wherever_json_is_read(sender, tmp_path, capsys):
    path = tmp_path / "telemetry.json"
    path.write_text('{"at": %d, "ok": true, "gres": "ppu", "nodes": {"node001": [{"index": 0, "compute_pct": NaN}]}}' % NOW)
    assert sender.load_telemetry(str(path), NOW, 3600)["ok"] is False
    outputs = _outputs(tmp_path / "saved")
    (outputs / "jobs.json").write_text((outputs / "jobs.json").read_text().replace('"errors": []', '"errors": [], "x": Infinity'))
    config = _config(tmp_path)
    sections = tmp_path / "sections.json"
    assert sender.main(["collect", "--config", str(config), "--output", str(sections), "--from-dir", str(outputs)]) == 1
    assert json.loads(sections.read_text())["jobs"]["ok"] is False
    sections.write_text(sections.read_text().replace('"errors":0', '"errors":NaN', 1))
    assert sender.main(["send", "--config", str(config), "--sections", str(sections), "--dry-run"]) == 1
    assert "Traceback" not in capsys.readouterr().err


def test_unreadable_saved_accounting_fails_collect_cleanly(sender, tmp_path, capsys):
    outputs = _outputs(tmp_path / "saved")
    (outputs / "sacct.txt").write_bytes(b"41|\xff\xfe|broken\n")
    sections = tmp_path / "sections.json"
    assert sender.main(["collect", "--config", str(_config(tmp_path)), "--output", str(sections),
                        "--from-dir", str(outputs)]) == 1
    assert json.loads(sections.read_text())["accounting"] == {"at": None, "ok": False}
    assert "Traceback" not in capsys.readouterr().err


@pytest.mark.parametrize(("override", "message"), [
    ({"cluster_id": "bad id"}, "cluster_id"),
    ({"command_timeout_seconds": 0}, "command_timeout_seconds"),
    ({"accounting_lookback_hours": True}, "accounting_lookback_hours"),
    ({"report_accounting_window": 1}, "report_accounting_window"),
    ({"slurm_bin_dir": "bin"}, "slurm_bin_dir"),
    ({"unknown_key": 1}, "unknown configuration keys"),
    ({"ca_file": 5}, "ca_file"), ({"ca_file": "bundle.pem"}, "ca_file"), ({"url": ["x"]}, "url"),
    ({"secret_file": {}}, "secret_file"),
])
def test_configuration_is_validated(sender, tmp_path, capsys, override, message):
    config = _config(tmp_path, **override)
    assert sender.main(["send", "--config", str(config), "--sections", "unused", "--dry-run"]) == 2
    assert message in capsys.readouterr().err


def test_commands_are_bounded_and_scrubbed(sender, tmp_path, monkeypatch):
    import sys

    monkeypatch.setenv("SQUEUE_USERS", "alice")
    monkeypatch.setenv("SLURM_CLUSTERS", "other")
    monkeypatch.setenv("GPUMON_PUSH_SECRET", "x")
    env = sender.command_env()
    assert not {"SQUEUE_USERS", "SLURM_CLUSTERS", "GPUMON_PUSH_SECRET"} & set(env) and env["TZ"] == "UTC"
    assert sender.run_command((sys.executable, "-c", "print('sample')"), 2, 50, env) == "sample\n"
    with pytest.raises(sender.PushError, match="size limit"):
        sender.run_command((sys.executable, "-c", "print('x' * 200_000)"), 2, 50, env)
    started = time.monotonic()
    with pytest.raises(sender.PushError, match="timed out"):
        sender.run_command((sys.executable, "-c", "import time; time.sleep(20)"), 0.3, 50, env)
    assert time.monotonic() - started < 5
    with pytest.raises(sender.PushError, match="failed"):
        sender.run_command((sys.executable, "-c", "raise SystemExit(3)"), 2, 50, env)


def test_collect_runs_the_configured_binaries(sender, tmp_path):
    import sys

    outputs = _outputs(tmp_path / "saved")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name, body in (("scontrol", "import sys; field = sys.argv[-1]"), ("squeue", "field = 'jobs'"),
                       ("sacct", "import sys; assert '--allusers' in sys.argv; print(open(OUT + '/sacct.txt').read(), end='')")):
        script = bin_dir / name
        tail = "" if name == "sacct" else "print(open(OUT + '/' + field + '.json').read())"
        script.write_text(f"#!{sys.executable}\nOUT = {str(outputs)!r}\n{body}\n{tail}\n")
        script.chmod(0o700)
    config = _config(tmp_path, slurm_bin_dir=str(bin_dir), accounting_lookback_hours=24)
    sections = tmp_path / "sections.json"
    assert sender.main(["collect", "--config", str(config), "--output", str(sections)]) == 0
    collected = json.loads(sections.read_text())
    assert [collected[field]["ok"] for field in ("nodes", "partitions", "jobs", "accounting")] == [True] * 4
    assert collected["accounting"]["text"] == SACCT
    # Accounting is reused until its interval passes.
    (outputs / "sacct.txt").write_text("")
    assert sender.main(["collect", "--config", str(config), "--output", str(sections)]) == 0
    assert json.loads(sections.read_text())["accounting"]["text"] == SACCT


def _fake_slurm(tmp_path):
    """Slurm binaries that print the saved outputs; sacct counts its runs and fails while marked broken."""
    import sys

    outputs = _outputs(tmp_path / "saved")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    calls, broken = tmp_path / "sacct-calls", tmp_path / "sacct-broken"
    scripts = {
        "scontrol": "import sys; print(open(OUT + '/' + sys.argv[-1] + '.json').read())",
        "squeue": "print(open(OUT + '/jobs.json').read())",
        "sacct": f"import os, sys; open({str(calls)!r}, 'a').write('x')\n"
                 f"if os.path.exists({str(broken)!r}): sys.exit(3)\nprint(open(OUT + '/sacct.txt').read(), end='')",
    }
    for name, body in scripts.items():
        (bin_dir / name).write_text(f"#!{sys.executable}\nOUT = {str(outputs)!r}\n{body}\n")
        (bin_dir / name).chmod(0o700)
    config = _config(tmp_path, slurm_bin_dir=str(bin_dir), accounting_lookback_hours=24)
    sections = tmp_path / "sections.json"
    return config, sections, calls, broken


def test_failed_accounting_waits_its_interval_and_fails_collect(sender, tmp_path, monkeypatch):
    config, sections, calls, broken = _fake_slurm(tmp_path)
    now = int(time.time())
    clock = [now]
    monkeypatch.setattr(sender.time, "time", lambda: clock[0])

    def collect():
        return sender.main(["collect", "--config", str(config), "--output", str(sections)])

    broken.touch()
    assert collect() == 1
    assert json.loads(sections.read_text())["accounting"] == {"at": None, "ok": False}
    broken.unlink()
    clock[0] = now + 120
    assert collect() == 0
    assert calls.read_text() == "x" and json.loads(sections.read_text())["accounting"]["ok"] is False
    clock[0] = now + 300
    assert collect() == 0
    assert calls.read_text() == "xx" and json.loads(sections.read_text())["accounting"] == {
        "at": now + 300, "ok": True, "text": SACCT}
    clock[0] = now + 420
    assert collect() == 0 and calls.read_text() == "xx"


def test_accounting_interval_counts_from_the_sacct_run(sender, tmp_path, monkeypatch):
    config, sections, calls, _ = _fake_slurm(tmp_path)
    now = int(time.time())
    clock, slow = [now], [True]
    monkeypatch.setattr(sender.time, "time", lambda: clock[0])
    original = sender.run_command

    def run_command(argv, *args, **kwargs):
        if slow[0] and os.path.basename(argv[0]) != "sacct":
            clock[0] += 60  # Each core query takes a minute in the first round.
        return original(argv, *args, **kwargs)

    monkeypatch.setattr(sender, "run_command", run_command)
    assert sender.main(["collect", "--config", str(config), "--output", str(sections)]) == 0
    assert calls.read_text() == "x" and json.loads(sections.read_text())["accounting"]["at"] == now + 180
    # The next round starts 300 s after the first, but only 120 s after its sacct run.
    clock[0], slow[0] = now + 300, False
    assert sender.main(["collect", "--config", str(config), "--output", str(sections)]) == 0
    assert calls.read_text() == "x"


# ── Sending ─────────────────────────────────────────────────────────────────


def test_secret_file_must_be_private(sender, tmp_path):
    key_file = tmp_path / "secret"
    key_file.write_text(SHARED_KEY)
    for mode in (0o640, 0o604, 0o660):
        key_file.chmod(mode)
        with pytest.raises(sender.PushError, match="group or other"):
            sender.read_secret(str(key_file))
    key_file.chmod(0o600)
    assert sender.read_secret(str(key_file)) == SHARED_KEY.encode()
    link = tmp_path / "link"
    link.symlink_to(key_file)
    with pytest.raises(sender.PushError):
        sender.read_secret(str(link))
    key_file.write_text("short")
    with pytest.raises(sender.PushError, match="32"):
        sender.read_secret(str(key_file))
    with pytest.raises(sender.PushError, match="absolute"):
        sender.read_secret("secret")


@pytest.mark.parametrize("url", [
    "http://monitor.example.invalid/ingest", "ftp://monitor.example.invalid/", "https://user:pw@monitor.example.invalid/",
    "https://monitor.example.invalid/#x", "https:///ingest", None,
])
def test_url_must_be_https_or_loopback(sender, url):
    with pytest.raises(sender.PushError):
        sender._check_url(url)


def test_sender_round_trip_to_the_receiver(sender, tmp_path, monkeypatch, capsys):
    monkeypatch.setenv("GPUMON_TEST_PUSH_SECRET", SHARED_KEY)
    settings = SlurmSettings(enabled=True, db_path=tmp_path / "slurm.db", clusters=[_cluster()])
    store = SlurmStore(settings.db_path)
    store.init()
    receiver = Inbox(store, settings, port=0)
    port = receiver.start()
    try:
        outputs = _outputs(tmp_path / "saved")
        config = _config(tmp_path, url=f"http://127.0.0.1:{port}/ingest/slurm/{CLUSTER}")
        sections = tmp_path / "sections.json"
        sender.main(["collect", "--config", str(config), "--output", str(sections), "--from-dir", str(outputs)])
        now = int(time.time())
        monkeypatch.setattr(sender.time, "time", lambda: now)
        assert sender.main(["send", "--config", str(config), "--sections", str(sections)]) == 0
        snapshot, failed, _ = store.latest(CLUSTER)
        assert snapshot.collected_at == now and not failed and len(snapshot.jobs) == 5
        # The same second again is not newer than the stored snapshot.
        assert sender.main(["send", "--config", str(config), "--sections", str(sections)]) == 1
        assert "answered 409" in capsys.readouterr().err
        (tmp_path / "secret").write_text("another-shared-key-of-enough-length-0000000")
        monkeypatch.setattr(sender.time, "time", lambda: now + 1)
        assert sender.main(["send", "--config", str(config), "--sections", str(sections)]) == 1
        err = capsys.readouterr().err
        assert "answered 401" in err and SHARED_KEY not in err
    finally:
        receiver.close()


# ── Python 3.6 ──────────────────────────────────────────────────────────────

NEWER_NAMES = {"removeprefix", "removesuffix", "fromisoformat", "isascii", "capture_output", "breakpoint",
               "create_task", "get_running_loop"}
NEWER_MODULES = {"dataclasses", "contextvars", "zoneinfo", "tomllib", "graphlib", "importlib.resources"}


def test_sender_is_python_3_6_syntax():
    source = SENDER_PATH.read_text()
    tree = ast.parse(source, feature_version=(3, 6))
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom):
            assert node.module != "__future__" or all(alias.name != "annotations" for alias in node.names)
            assert node.module not in NEWER_MODULES
        if isinstance(node, ast.Import):
            assert not {alias.name for alias in node.names} & NEWER_MODULES
        if isinstance(node, ast.Attribute):
            assert node.attr not in NEWER_NAMES, node.attr
        if isinstance(node, ast.keyword):
            assert node.arg not in NEWER_NAMES | {"text"}, node.arg
        if isinstance(node, ast.Name):
            assert node.id not in NEWER_NAMES, node.id
        if isinstance(node, (ast.AsyncFunctionDef, ast.NamedExpr)):
            raise AssertionError("async code or assignment expressions")
        if isinstance(node, ast.JoinedStr):
            # f"{value=}" (3.8) leaves the expression text and "=" in front of the field.
            segment = ast.get_source_segment(source, node) or ""
            assert not re.search(r"=\s*(![rsa])?\s*(:[^{}]*)?}", segment), segment
        if isinstance(node, ast.FunctionDef):
            assert not node.args.posonlyargs
            assert not any(isinstance(item, ast.Subscript) for item in node.decorator_list)
        if isinstance(node, (ast.AnnAssign,)) or getattr(node, "returns", None) is not None:
            raise AssertionError("annotations are kept out of the 3.6 sender")


def test_sender_example_config_is_valid(sender):
    example = SENDER_PATH.parent / "push.example.json"
    config = sender.load_config(str(example))
    assert config["cluster_id"] == CLUSTER and os.path.isabs(config["secret_file"])


# ── Busy queues ─────────────────────────────────────────────────────────────

BUSY_NODES = [f"node{i:02d}" for i in range(1, 65)]


def _busy_job(job_id, kind, index=0):
    """A device job holds one card; a CPU job runs without one; pending jobs may ask for a card."""
    node = BUSY_NODES[index // 8] if kind == "device" else BUSY_NODES[index % 64]
    running = kind in ("device", "cpu")
    gpu = kind in ("device", "gpu_pending")
    tres = "cpu=2,mem=8G,node=1" + (",gres/ppu=1" if gpu else "")
    return _job(job_id, job_state=["RUNNING" if running else "PENDING"], nodes=node if running else "",
                tres_req_str=tres, tres_alloc_str=tres if running else "", tres_per_node="gres/ppu:1" if gpu else "",
                gres_detail=[f"ppu:1(IDX:{index % 8})"] if kind == "device" else [],
                job_resources={"nodes": {"list": node, "count": 1}, "cpus": 2} if running else {},
                start_time=_slurm_value(NOW - 600) if running else _slurm_value(None),
                state_reason="None" if running else "Priority")


def _busy(tmp_path, *, device=512, cpu=0, pending=0, gpu_pending=0, terminal=0, **config):
    saved = tmp_path / "saved"
    saved.mkdir(exist_ok=True)
    nodes = [_node(name, gres="ppu:8", gres_used="ppu:8(IDX:0-7)") for name in BUSY_NODES]
    jobs = [_busy_job(100000 + i, "device", i) for i in range(device)]
    jobs += [_busy_job(200000 + i, "cpu", i) for i in range(cpu)]
    jobs += [_busy_job(300000 + i, "pending") for i in range(pending)]
    jobs += [_busy_job(400000 + i, "gpu_pending") for i in range(gpu_pending)]
    jobs += [_job(500000 + i, job_state=["COMPLETED"], gres_detail=[]) for i in range(terminal)]
    (saved / "nodes.json").write_text(_envelope("nodes", nodes, cluster=CLUSTER))
    (saved / "partitions.json").write_text(_envelope("partitions", [_partition()], cluster=CLUSTER))
    (saved / "jobs.json").write_text(_envelope("jobs", jobs, cluster=CLUSTER))
    telemetry = tmp_path / "telemetry.json"
    telemetry.write_text(json.dumps({"at": NOW - 20, "ok": True, "gres": "ppu", "nodes": {
        name: [{"index": i, "compute_pct": 55.0, "sampled_at": NOW - 25} for i in range(8)] for name in BUSY_NODES}}))
    return _config(tmp_path, **config), saved, telemetry


def _collect_and_send(sender, tmp_path, monkeypatch, config, saved, telemetry=None):
    monkeypatch.setattr(sender.time, "time", lambda: NOW)
    sections = tmp_path / "sections.json"
    status = sender.main(["collect", "--config", str(config), "--output", str(sections), "--from-dir", str(saved)])
    envelope = tmp_path / "envelope.json"
    args = ["send", "--config", str(config), "--sections", str(sections), "--dry-run", "--output", str(envelope)]
    assert sender.main(args + (["--telemetry", str(telemetry)] if telemetry else [])) == 0
    return status, json.loads(envelope.read_text())


def _store_envelope(tmp_path, raw):
    """Store an envelope through the receiver's own processing step; it must answer 204."""
    from gpumon.slurm import collector

    cluster = _cluster(card_memory=False, idle_uses_memory=False, idle_enabled=True)
    settings = SlurmSettings(enabled=True, db_path=tmp_path / "slurm.db", clusters=[cluster])
    store = SlurmStore(settings.db_path)
    store.init()
    original = collector.time.time
    collector.time.time = lambda: NOW
    try:
        assert Inbox(store, settings)._store(cluster, json.dumps(raw).encode(), False) == 204
    finally:
        collector.time.time = original
    return store.latest(CLUSTER)


def test_a_very_busy_queue_keeps_every_device_job_and_says_how_many_are_left_out(sender, tmp_path, monkeypatch):
    config, saved, telemetry = _busy(tmp_path, device=512, cpu=16000, pending=2000, terminal=300)
    status, raw = _collect_and_send(sender, tmp_path, monkeypatch, config, saved, telemetry)
    jobs = raw["sections"]["jobs"]
    assert status == 0 and jobs["ok"] is True
    assert len(jobs["rows"]) == 5000 and jobs["omitted"] == 512 + 16000 + 2000 - 5000
    assert (jobs["running_total"], jobs["pending_total"]) == (16512, 2000)
    snapshot, failed, idle = _store_envelope(tmp_path, raw)
    assert not failed and snapshot.sources["jobs"].state == "ok" and snapshot.sources["jobs"].omitted == 13512
    placed = {job.id: [(card.node, card.index) for card in job.assigned_cards] for job in snapshot.jobs if job.assigned_cards}
    assert placed == {str(100000 + i): [(BUSY_NODES[i // 8], i % 8)] for i in range(512)}
    # Every job holding a card is present, so idle state is judged for all of them.
    assert {job_id: status["state"] for job_id, status in idle.items()} == {str(100000 + i): "in_use" for i in range(512)}
    from gpumon.slurm.view import overview

    view = overview(_cluster(idle_enabled=True), snapshot, False, idle, NOW, 480)
    assert view["sources"]["jobs"] == {"state": "ok", "at": NOW, "omitted": 13512, "running": 16512, "pending": 2000}
    # The true totals, not the 5000 listed rows, reach the summary and the stored trend.
    assert (view["summary"]["running"], view["summary"]["pending"]) == (16512, 2000)
    trend = SlurmStore(tmp_path / "slurm.db").series(CLUSTER, 0)["points"]
    assert (trend[-1]["running"], trend[-1]["pending"]) == (16512, 2000)


def test_without_left_out_records_the_listed_rows_are_the_totals(sender, tmp_path, monkeypatch):
    from gpumon.slurm.view import overview

    config, saved, telemetry = _busy(tmp_path, device=512, cpu=100, pending=50)
    _, raw = _collect_and_send(sender, tmp_path, monkeypatch, config, saved, telemetry)
    assert not {"omitted", "running_total", "pending_total"} & set(raw["sections"]["jobs"])
    snapshot, _, idle = _store_envelope(tmp_path, raw)
    view = overview(_cluster(), snapshot, False, idle, NOW, 480)
    assert view["sources"]["jobs"] == {"state": "ok", "at": NOW}
    assert (view["summary"]["running"], view["summary"]["pending"]) == (612, 50)


def test_rows_are_kept_by_class_then_job_id(sender, tmp_path, monkeypatch):
    config, saved, _ = _busy(tmp_path, device=512, cpu=400, pending=400, gpu_pending=100, max_job_rows=800)
    _, raw = _collect_and_send(sender, tmp_path, monkeypatch, config, saved)
    kept = {row["job_id"] for row in raw["sections"]["jobs"]["rows"]}
    # 512 device jobs, then the 100 pending jobs asking for cards, then the lowest 188 other running jobs.
    assert kept == set(range(100000, 100512)) | set(range(400000, 400100)) | set(range(200000, 200188))
    assert raw["sections"]["jobs"]["omitted"] == 512 + 400 + 400 + 100 - 800


@pytest.mark.parametrize(("queue", "omitted"), [(800, 0), (801, 1)])
def test_exactly_at_the_row_limit_and_one_over(sender, tmp_path, monkeypatch, queue, omitted):
    config, saved, _ = _busy(tmp_path, device=512, pending=queue - 512, max_job_rows=800)
    _, raw = _collect_and_send(sender, tmp_path, monkeypatch, config, saved)
    jobs = raw["sections"]["jobs"]
    assert len(jobs["rows"]) == 800 and jobs.get("omitted", 0) == omitted
    if omitted:
        assert 300000 + queue - 513 not in {row["job_id"] for row in jobs["rows"]}  # The highest pending job ID.


def test_more_device_jobs_than_the_limit_fail_only_the_jobs_section(sender, tmp_path, monkeypatch, capsys):
    config, saved, telemetry = _busy(tmp_path, device=512, max_job_rows=500)
    status, raw = _collect_and_send(sender, tmp_path, monkeypatch, config, saved, telemetry)
    assert status == 1 and "512 jobs hold devices, more than max_job_rows (500)" in capsys.readouterr().err
    jobs = raw["sections"]["jobs"]
    assert jobs["ok"] is False and "rows" not in jobs and raw["sections"]["nodes"]["ok"] is True
    snapshot, _, _ = _store_envelope(tmp_path, raw)
    assert snapshot.sources["jobs"].state == "error" and snapshot.jobs == [] and len(snapshot.nodes) == 64


def test_sections_cached_before_row_limits_still_send(sender, tmp_path):
    outputs = _outputs(tmp_path / "saved")
    config = _config(tmp_path)
    sections = tmp_path / "sections.json"
    sender.main(["collect", "--config", str(config), "--output", str(sections), "--from-dir", str(outputs)])
    cached = json.loads(sections.read_text())
    cached["jobs"].update(omitted=3)  # Written before the totals were kept.
    for key in ("running_total", "pending_total"):
        cached["jobs"].pop(key, None)
    now = cached["jobs"]["at"]
    envelope = sender.build_envelope(sender.load_config(str(config)), cached, None, now)
    assert envelope["sections"]["jobs"]["omitted"] == 3 and "running_total" not in envelope["sections"]["jobs"]
    source = normalize(Envelope.model_validate(envelope), _cluster(), now).sources["jobs"]
    assert (source.omitted, source.running, source.pending) == (3, None, None)


def test_a_pulled_snapshot_carries_no_omitted_count():
    from gpumon.slurm.model import Snapshot
    from test_slurm_monitor import example_snapshot

    snapshot = Snapshot.model_validate(example_snapshot(NOW))
    assert all("omitted" not in source for source in json.loads(snapshot.model_dump_json())["sources"].values())


def _finished(job_id, *, gpus, ended):
    end = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ended))
    start = time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(ended - 600))
    tres = "cpu=2,mem=8G" + (f",gres/ppu={gpus}" if gpus else "")
    return f"{job_id}|s{job_id}|run|user{job_id % 7}|team{job_id % 3}|train|normal|COMPLETED|{start}|{end}|600|{tres}\n"


@pytest.mark.parametrize(("tres", "card_omitted"), [("cpu=1", 0), ("cpu=1,gres/gpu=1", 1), ("cpu=1,gres/gpu=", 1)])
def test_query_window_distinguishes_known_cpu_only_omissions(sender, tmp_path, monkeypatch, tres, card_omitted):
    config = sender.load_config(str(_config(tmp_path, accounting_lookback_hours=24, report_accounting_window=True)))
    monkeypatch.setattr(sender, "MAX_ACCOUNTING_ROWS", 2)
    omitted = _finished(0, gpus=0, ended=NOW - 30).replace("cpu=2,mem=8G", tres)
    text = omitted + _finished(1, gpus=1, ended=NOW - 20) + _finished(2, gpus=1, ended=NOW - 10)

    def run(argv, *args, sink):
        assert argv[0].endswith("sacct")
        sink.write(text.encode())
        sink.seek(0)

    monkeypatch.setattr(sender, "run_command", run)
    section, _, failed = sender._accounting(config, None, None, NOW, {}, None, str(tmp_path))
    assert not failed
    sections = {"accounting": section}
    sent = sender.build_envelope(config, sections, None, NOW + 60)["sections"]["accounting"]
    assert sent["at"] == NOW and sent["lookback_hours"] == 24
    assert sent["omitted"] == 1 and sent["card_rows_omitted"] == card_omitted
    # Rollback while a cached section still has the optional metadata.
    config["report_accounting_window"] = False
    legacy = sender.build_envelope(config, sections, None, NOW + 60)["sections"]["accounting"]
    assert set(legacy) == {"at", "ok", "text", "omitted"}


def test_truncated_accounting_reports_possible_card_loss_without_inflating_weekly_omissions(tmp_path):
    from gpumon.slurm.api import ranking_report
    from test_slurm_envelope import _raw

    # NOW is Monday morning in Asia/Shanghai. All 5,001 rows are in the same week.
    text = "".join(_finished(i + 1, gpus=1, ended=NOW - 5200 + i) for i in range(5001))
    raw = _raw(accounting={"at": NOW, "ok": True, "text": text, "lookback_hours": 24})
    cluster = _cluster(ranking_enabled=True)
    cfg = SlurmSettings(enabled=True, clusters=[cluster], db_path=tmp_path / "test.db")
    store = SlurmStore(cfg.db_path)
    store.init()
    for now in (NOW, NOW + 120):
        raw["collected_at"] = now
        store.ingest(normalize(Envelope.model_validate(raw), cluster, now), cluster, cfg)
    result = ranking_report(store, CLUSTER, cfg, NOW + 120, "week")
    assert result["latest_query"]["card_rows_omitted"] == 1
    assert result["state"] == "partial" and result["source_state"] == "ok"
    assert result["coverage"] == {"state": "partial", "through": NOW, "truncated": True}
    assert result["omitted"] == 0 and result["conflicts"] == 0
    assert sum(row["gpu_hours"] for row in result["users"]) == pytest.approx(5000 / 6)
    # A previous week with no coverage stays unknown, not an apparently healthy empty ranking.
    last = ranking_report(store, CLUSTER, cfg, NOW + 120, "last_week")
    assert last["state"] == "partial" and last["coverage"]["state"] != "complete"
    store.close()


def test_twenty_thousand_finished_rows_keep_every_accelerator_row(sender, tmp_path, monkeypatch):
    from gpumon.slurm.accounting import parse_sacct, usage_ranking

    gpu_rows = [_finished(1 + i, gpus=2, ended=NOW - 40000 + i) for i in range(500)]
    cpu_rows = [_finished(10000 + i, gpus=0, ended=NOW - 30000 + i) for i in range(19500)]
    config, saved, _ = _busy(tmp_path, device=8)
    (saved / "sacct.txt").write_text("".join(cpu_rows[:9000] + gpu_rows + cpu_rows[9000:]))
    _, raw = _collect_and_send(sender, tmp_path, monkeypatch, config, saved)
    accounting = raw["sections"]["accounting"]
    assert accounting["omitted"] == 15000 and accounting["text"].count("\n") == 5000
    assert set(gpu_rows) <= set(accounting["text"].splitlines(keepends=True))
    assert _store_envelope(tmp_path, raw)[0].sources["accounting"].omitted == 15000
    snapshot = normalize(Envelope.model_validate(raw), _cluster(), NOW)
    assert snapshot.sources["accounting"].state == "ok" and snapshot.sources["accounting"].omitted == 15000
    finished = [row.model_dump() for row in snapshot.finished]
    assert len(finished) == 5000 and min(row["ended_at"] for row in finished if not row["allocated_gpus"]) == NOW - 30000 + 15000
    window = {"since": NOW - 50000, "until": NOW}
    assert usage_ranking(finished, **window) == usage_ranking(parse_sacct("".join(gpu_rows)), **window)


def test_the_source_service_keeps_accounting_within_its_row_limit(monkeypatch):
    rows = "".join(_finished(1 + i, gpus=1 if i % 10 == 0 else 0, ended=NOW - 6000 + i) for i in range(6000))

    async def command(argv, **kwargs):
        if argv[0] == "sacct":
            return rows
        return next((outputs / f"{field}.json").read_text() for field, args in SLURM_COMMANDS.items() if argv == args)

    import tempfile

    outputs = _outputs(Path(tempfile.mkdtemp()) / "saved", accounting_text=None)
    source = SlurmSource(SourceConfig(cluster_id=CLUSTER, accounting_lookback_hours=24), command=command)
    asyncio.run(source.poll())
    assert source.sources["accounting"]["state"] == "ok" and source.sources["accounting"]["omitted"] == 1000
    assert source.sources["accounting"]["lookback_hours"] == 24
    assert source.sources["accounting"]["card_rows_omitted"] == 0
    finished = json.loads(source.body)["finished"]
    assert len(finished) == 5000 and sum(1 for row in finished if row["allocated_gpus"]) == 600


def test_the_sender_mirrors_the_receivers_limits(sender):
    from gpumon.slurm import envelope as receiver

    for name in ("MAX_JSON_CONTAINERS", "MAX_JSON_SEPARATORS", "MAX_JOB_NODE_NAMES", "MAX_ROWS", "MAX_NODES"):
        assert getattr(sender, name) == getattr(receiver, name), name
    assert sender.MAX_SNAPSHOT_BYTES == source_module.MAX_SNAPSHOT_BYTES
    assert sender.TERMINAL_STATES == accounting.TERMINAL_STATES


def _receiver_structure(raw):
    from gpumon.slurm.envelope import JSON_STRING

    skeleton = JSON_STRING.sub(b"", json.dumps(raw, separators=(",", ":")).encode())
    return skeleton.count(b"[") + skeleton.count(b"{"), skeleton.count(b",")


def test_structure_and_snapshot_bounds_hold_for_real_envelopes(sender, tmp_path, monkeypatch):
    from test_slurm_envelope import _largest

    config, saved, telemetry = _busy(tmp_path, device=512, cpu=6000, pending=500)
    _, busy = _collect_and_send(sender, tmp_path, monkeypatch, config, saved, telemetry)
    spread = [_job(70 + i, nodes="node[01-64]", gres_detail=[], job_resources={"nodes": {"list": "node[01-64]"}, "cpus": 64})
              for i in range(200)]
    wide = dict(busy, sections=dict(busy["sections"], jobs=dict(busy["sections"]["jobs"], rows=spread)))
    largest = _largest()
    for raw in (busy, wide, largest):
        assert sender._structure(raw) == _receiver_structure(raw)
        snapshot = normalize(Envelope.model_validate(raw), _cluster(card_memory=False), raw["collected_at"])
        assert sender.snapshot_bound(raw) >= len(snapshot.model_dump_json().encode())


@pytest.mark.parametrize("names", ["long", "random"])
def test_rows_are_left_out_until_the_receiver_accepts_the_envelope(sender, tmp_path, monkeypatch, names):
    import gzip
    import hashlib

    from gpumon.slurm.envelope import parse_envelope

    config, saved, telemetry = _busy(tmp_path, device=512, cpu=4488)
    jobs = json.loads((saved / "jobs.json").read_text())
    for job in jobs["jobs"]:
        noise = "".join(hashlib.sha256(f"{job['job_id']}-{i}".encode()).hexdigest() for i in range(16))
        job["name"] = "x" * 1800 if names == "long" else noise  # Long, or barely compressible.
    (saved / "jobs.json").write_text(json.dumps(jobs))
    _, raw = _collect_and_send(sender, tmp_path, monkeypatch, config, saved, telemetry)
    body = json.dumps(raw, separators=(",", ":")).encode()
    rows = raw["sections"]["jobs"]["rows"]
    assert len(body) <= sender.MAX_JSON_BYTES and len(gzip.compress(body)) <= sender.MAX_WIRE_BYTES
    assert 512 < len(rows) < 5000 and raw["sections"]["jobs"]["omitted"] == 5000 - len(rows)
    assert (raw["sections"]["jobs"]["running_total"], raw["sections"]["jobs"]["pending_total"]) == (5000, 0)
    assert {row["job_id"] for row in rows} >= set(range(100000, 100512))
    snapshot = normalize(parse_envelope(body), _cluster(card_memory=False), NOW)
    assert sum(len(job.assigned_cards) for job in snapshot.jobs) == 512


def test_the_sender_names_itself_and_the_server_that_refused_it(sender, tmp_path):
    import threading
    from http.server import BaseHTTPRequestHandler, HTTPServer

    seen = []

    class Refusing(BaseHTTPRequestHandler):
        def version_string(self):
            return self.server.name

        def do_POST(self):
            seen.append(self.headers.get("User-Agent"))
            self.rfile.read(int(self.headers["Content-Length"]))
            self.send_response(403)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def log_message(self, *args):
            pass

    for name, shown in (("example-cdn", " (server: example-cdn)"), ("\x07" + "x" * 80, " (server: " + "x" * 39 + ")"),
                        ("", "")):
        server = HTTPServer(("127.0.0.1", 0), Refusing)
        server.name = name
        thread = threading.Thread(target=server.handle_request)
        thread.start()
        try:
            config = sender.load_config(str(_config(tmp_path, url=f"http://127.0.0.1:{server.server_port}/ingest/slurm/{CLUSTER}")))
            with pytest.raises(sender.PushError) as refused:
                sender.post(config, b"{}")
        finally:
            thread.join(5)
            server.server_close()
        assert str(refused.value) == "GPU Monitor answered 403" + shown
    assert seen == [f"gpumon-slurm-push/{sender.CLIENT_VERSION}"] * 3
