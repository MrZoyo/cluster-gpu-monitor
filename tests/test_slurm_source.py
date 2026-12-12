import asyncio
import json
import os
import shlex
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path
import tomllib

import pytest
from fastapi.testclient import TestClient

from gpumon.slurm import parsing, source as source_module, telemetry
from gpumon.slurm.source import (
    NVIDIA_COMMAND, PPU_COMMAND, SLURM_COMMANDS, SlurmSource, SourceConfig, SourceError,
    normalize_jobs, normalize_nodes, normalize_partitions, parse_nvidia_sample, parse_ppu_sample, run_command,
)
from gpumon.slurm.source_cli import TOKEN_ENV, create_app, main


def test_source_reexports_the_shared_parsers_and_adapters():
    for name in ("normalize_nodes", "normalize_partitions", "normalize_jobs", "normalize_section",
                 "slurm_section", "validate_rows", "NameBudget", "SourceError", "SnapshotTooLarge"):
        assert getattr(source_module, name) is getattr(parsing, name)
    for name in ("parse_nvidia_sample", "parse_ppu_sample", "ADAPTERS", "claim_cards", "telemetry_state"):
        assert getattr(source_module, name) is getattr(telemetry, name)


def _slurm_value(value):
    return {"set": value is not None, "number": value or 0, "infinite": False}


def _node(name="node001", **override):
    return {
        "name": name, "features": ["pool_rack1"], "state": ["MIXED", "DRAIN"],
        "partitions": ["train", "test"], "gres": "ppu:8(S:0-1)", "gres_used": "ppu:2(IDX:0,3)",
        "cpus": 256, "alloc_cpus": 32, "real_memory": 2097152, "alloc_memory": 131072,
        "address": "internal.invalid", **override,
    }


def _job(job_id=41, **override):
    return {
        "job_id": job_id, "name": "quick-check", "user_name": "dev", "account": "general", "partition": "train",
        "job_state": ["RUNNING"], "state_reason": "None", "tres_req_str": "cpu=16,mem=128G,node=1,gres/ppu=2",
        "tres_alloc_str": "cpu=16,mem=128G,node=1,gres/ppu=2", "nodes": "node001",
        "submit_time": _slurm_value(100), "start_time": _slurm_value(120),
        "job_resources": {"nodes": {"list": "node001", "count": 1}, "cpus": 16},
        "gres_detail": ["ppu:2(IDX:0,3)"], "current_working_directory": "/sensitive/path", **override,
    }


def _partition():
    return {"name": "train", "nodes": {"configured": "node[001-002]"}, "partition": {"state": ["UP"]}}


def _envelope(section, rows, *, cluster="example-slurm", **extra):
    return json.dumps({
        section: rows, "errors": [], "warnings": [],
        "meta": {"plugin": {"data_parser": "data_parser/v0.0.45"}, "slurm": {"cluster": cluster}}, **extra,
    })


def _config(**override):
    return SourceConfig.model_validate({"cluster_id": "example-slurm", "group_feature_prefix": "pool_", **override})


PPU_SAMPLE = """0, PPU-xyz, Virt PPU, 00000000:3E:00.0, N/A, 147456
3, PPU-abc, PPU-A1, 00000000:55:00.0, 1536 MiB, 147456 MiB

---PPU-UTIL---
PPU 0000:55:00.0
    Utilization
        Ppu : 27 %
        Core : 16 %
PPU 00000000:3E:00.0
    Utilization
        Ppu : 0 %
"""

NVIDIA_SAMPLE = """0, GPU-aaa, NVIDIA A100-SXM4-80GB, 1536, 81920, 27
1, GPU-bbb, NVIDIA A100-SXM4-80GB, [Not Supported], 81920, [N/A]
"""


def test_normalizes_real_26_05_parser_shape_and_preserves_cpu_jobs():
    config = _config()
    nodes = normalize_nodes([_node(), _node("node002", gres=None, gres_used=None,
                                           tres="cpu=256,gres/gpu=8,gres/gpu:h100=8", tres_used="gres/gpu:h100=2")], config)
    assert [(node["total_gpus"], node["allocated_gpus"]) for node in nodes] == [(8, 2), (8, 2)]
    assert nodes[0]["group"] == "pool_rack1"
    assert nodes[0]["state"] == "MIXED+DRAIN"
    assert "address" not in nodes[0]
    assert normalize_partitions([_partition()]) == [{"name": "train", "state": "UP", "nodes": ["node001", "node002"]}]

    jobs, allocations = normalize_jobs([
        _job(),
        _job(42, job_state=["PENDING"], tres_req_str="cpu=4,mem=8G", tres_alloc_str="", nodes="",
             array_job_id=_slurm_value(42), array_task_id=_slurm_value(None), array_task_string="1-2400",
             state_reason="Priority", job_resources={}, gres_detail=[]),
        _job(43, job_state=["PENDING"], tres_req_str="cpu=32,mem=8G", tres_per_node="gres:ppu:2", nodes="",
             tres_alloc_str="", job_resources={}, gres_detail=[], node_count=_slurm_value(2),
             max_nodes=_slurm_value(2), state_reason="Resources"),
        _job(44, job_state=["RUNNING"], tres_req_str="cpu=16", tres_alloc_str="cpu=16", gres_detail=[]),
    ], config)
    assert [job["id"] for job in jobs] == ["41", "42_*", "43", "44"]
    assert [(job["requested_gpus"], job["allocated_gpus"]) for job in jobs] == [(2, 2), (0, 0), (4, 0), (0, 0)]
    assert jobs[1]["reason"] == "Priority" and jobs[1]["started_at"] is None
    assert jobs[3]["allocated_cpus"] == 16
    assert (nodes[0]["total_memory_mib"], nodes[0]["allocated_memory_mib"]) == (2097152, 131072)
    assert [(job["requested_memory_mib"], job["allocated_memory_mib"]) for job in jobs] == [
        (131072, 131072), (8192, 0), (8192, 0), (None, None)]
    assert "current_working_directory" not in jobs[0]
    assert allocations["41"] == {"node001": {"ppu": [0, 3]}}


def test_host_memory_is_read_in_mib_and_doubtful_amounts_stay_unknown():
    from gpumon.slurm.parsing import _tres_memory

    assert [_tres_memory(f"cpu=2,mem={amount},node=1") for amount in ("512", "1024M", "1.50G", "2T", "4096K")] == [
        512, 1024, 1536, 2097152, 4]
    assert [_tres_memory(value) for value in ("cpu=2", "mem=lots", "mem=1G,mem=2G", "mem=-1G", None)] == [None] * 5
    node = normalize_nodes([_node(alloc_memory=4194304)], _config())[0]
    assert (node["total_memory_mib"], node["allocated_memory_mib"]) == (2097152, None)
    assert normalize_nodes([_node(real_memory=None)], _config())[0]["total_memory_mib"] is None


def test_multinode_details_require_order_and_do_not_infer_physical_index():
    record = _job(nodes="node[001-002]", gres_detail=["ppu:2(IDX:0,3)", "ppu(CNT:2)"],
                  tres_req_str="cpu=32,gres/ppu=4", tres_alloc_str="cpu=32",
                  job_resources={"nodes": {"list": "node[001-002]", "count": 2}, "cpus": 32})
    jobs, locations = normalize_jobs([record], _config())
    assert jobs[0]["allocated_gpus"] == 4
    assert locations == {"41": {"node001": {"ppu": [0, 3]}}}
    jobs, locations = normalize_jobs([{**record, "nodes": "node002,node001"}], _config())
    assert jobs[0]["allocated_gpus"] is None and locations == {"41": {}}


@pytest.mark.parametrize("detail", ["ppu(IDX:0,3)", "ppu:m890p(IDX:0,3)", "gres:ppu(IDX:0,3)", "imex:1,ppu(IDX:0,3)"])
def test_details_without_a_count_take_it_from_the_device_list(detail):
    # The same controller prints `ppu:2(IDX:0,3)` or `ppu(IDX:0,3)`, depending on the client.
    jobs, locations = normalize_jobs([_job(gres_detail=[detail])], _config())
    assert jobs[0]["allocated_gpus"] == 2
    assert locations == {"41": {"node001": {"ppu": [0, 3]}}}


@pytest.mark.parametrize("detail", ["ppu(IDX:0,0)", "ppu(IDX:3-1)", "ppu(IDX:)", "ppu(S:0-1)"])
def test_unreadable_device_lists_leave_the_allocation_unknown(detail):
    jobs, locations = normalize_jobs([_job(gres_detail=[detail], tres_alloc_str="cpu=16")], _config())
    assert jobs[0]["allocated_gpus"] is None and locations == {"41": {}}


def test_missing_custom_gres_record_stays_unknown_and_hostlist_is_bounded():
    nodes = normalize_nodes([_node(gres="ppu:8", tres="cpu=256", tres_used="cpu=32", gres_used=None)], _config())
    assert nodes[0]["total_gpus"] == 8 and nodes[0]["allocated_gpus"] is None
    with pytest.raises(SourceError):
        normalize_partitions([{"name": "large", "nodes": {"configured": "node[00001-99999]"}}])


def _counting_hostlist(monkeypatch):
    expanded = [0]
    original = parsing._hostlist

    def counted(*args, **kwargs):
        names = original(*args, **kwargs)
        expanded[0] += len(names)
        return names

    monkeypatch.setattr(parsing, "_hostlist", counted)
    return expanded


def test_job_hostlists_share_one_expansion_budget(monkeypatch):
    expanded = _counting_hostlist(monkeypatch)
    every_node = "node[0001-1024]"
    records = [_job(job_id, nodes=every_node, gres_detail=[],
                    job_resources={"nodes": {"list": every_node, "count": 1024}, "cpus": 16})
               for job_id in range(1, 5001)]
    with pytest.raises(source_module.SnapshotTooLarge):
        normalize_jobs(records, _config(), source_module.NameBudget())
    # Expansion stops at the budget instead of naming 5000 x 2 x 1024 nodes.
    assert expanded[0] <= source_module.MAX_JOB_NODE_NAMES


def test_the_source_service_takes_queues_beyond_the_push_budgets():
    # 5000 running jobs on seven nodes each name 70,000 nodes: more than a pushed envelope may.
    hostlists = [f"node[{j * 7 % 1017 + 1:04d}-{j * 7 % 1017 + 7:04d}]" for j in range(5000)]
    jobs = [_job(j + 1, nodes=hostlist, gres_detail=[], tres_req_str="cpu=16", tres_alloc_str="cpu=16",
                 job_resources={"nodes": {"list": hostlist, "count": 7}, "cpus": 16}) for j, hostlist in enumerate(hostlists)]
    outputs = {"nodes": _envelope("nodes", [_node()]), "partitions": _envelope("partitions", [_partition()]),
               "jobs": _envelope("jobs", jobs)}

    async def command(argv, **kwargs):
        return next(outputs[field] for field, args in SLURM_COMMANDS.items() if argv == args)

    source = SlurmSource(_config(), command=command)
    asyncio.run(source.poll())
    assert source.sources["jobs"]["state"] == "ok"
    assert len(json.loads(source.body)["jobs"]) == 5000


def test_a_realistic_queue_fits_the_expansion_budget():
    # 1024 nodes, 5000 jobs: mostly one node each, a few spanning many nodes, the rest pending.
    records = []
    for job_id in range(1, 5001):
        if job_id <= 20:
            nodes = "node[0001-1024]" if job_id <= 4 else f"node[{job_id * 40:04d}-{job_id * 40 + 31:04d}]"
        elif job_id <= 4000:
            nodes = f"node{job_id % 1024 + 1:04d}"
        else:
            records.append(_job(job_id, job_state=["PENDING"], nodes="", tres_alloc_str="", job_resources={},
                                gres_detail=[]))
            continue
        records.append(_job(job_id, nodes=nodes, gres_detail=[],
                            job_resources={"nodes": {"list": nodes, "count": 1}, "cpus": 16}))
    jobs, _ = normalize_jobs(records, _config())
    assert len(jobs) == 5000 and len(jobs[0]["nodes"]) == 1024


def _counting_devices(monkeypatch):
    expanded = [0]
    original = parsing._device_indices

    def counted(value):
        indices = original(value)
        expanded[0] += len(indices)
        return indices

    monkeypatch.setattr(parsing, "_device_indices", counted)
    return expanded


def test_repeated_gres_entries_for_one_node_stop_accumulating(monkeypatch):
    expanded = _counting_devices(monkeypatch)
    detail = ",".join(["ppu:256(IDX:0-255)"] * 2000)
    _, locations = normalize_jobs([_job(gres_detail=[detail], tres_alloc_str="cpu=16")], _config())
    assert locations == {"41": {}}
    assert expanded[0] <= 2 * 256
    # Distinct entries for the same GRES on one node still merge.
    _, locations = normalize_jobs([_job(gres_detail=["ppu:1(IDX:0),ppu:1(IDX:3)"])], _config())
    assert locations == {"41": {"node001": {"ppu": [0, 3]}}}


def test_job_card_indices_share_one_budget(monkeypatch):
    monkeypatch.setattr(parsing, "MAX_JOB_CARDS", 4)
    _, locations = normalize_jobs([_job(gres_detail=["ppu:2(IDX:0,3)"]), _job(42, gres_detail=["ppu:2(IDX:1,2)"])],
                                  _config(), source_module.NameBudget())
    assert locations == {"41": {"node001": {"ppu": [0, 3]}}, "42": {"node001": {"ppu": [1, 2]}}}
    with pytest.raises(source_module.SnapshotTooLarge):
        normalize_jobs([_job(job_id, gres_detail=["ppu:2(IDX:0,3)"]) for job_id in (41, 42, 43)], _config(),
                       source_module.NameBudget())


def test_device_lists_stop_expanding_past_one_node_of_cards(monkeypatch):
    expanded = [0]
    original = parsing._index_range

    def counted(value, limit):
        indices = original(value, limit)
        expanded[0] += len(indices)
        return indices

    monkeypatch.setattr(parsing, "_index_range", counted)
    repeated = ",".join(["0-255"] * 2000)
    jobs, locations = normalize_jobs([_job(gres_detail=[f"ppu(IDX:{repeated})"], tres_alloc_str="cpu=16")], _config())
    assert jobs[0]["allocated_gpus"] is None and locations == {"41": {}}
    jobs, locations = normalize_jobs([_job(gres_detail=[f"ppu:2(IDX:{repeated})"])], _config())
    assert locations == {"41": {}}
    assert expanded[0] <= 4 * 256


def test_optional_request_fields_keep_cpu_only_and_unknown_distinct():
    job = _job(tres_req_str=None, tres_alloc_str="", job_state=["PENDING"], nodes="", gres_detail=[],
               tres_per_job="", tres_per_node="", tres_per_socket="", tres_per_task="")
    jobs, _ = normalize_jobs([
        job,
        {**job, "job_id": 42, "tres_per_job": None},
        {**job, "job_id": 43, "tres_per_task": "gres/gpu:2", "tasks": _slurm_value(4)},
        {**job, "job_id": 44, "tres_per_task": "gres/gpu:2"},
        {**job, "job_id": 45, "tres_per_socket": "gres/gpu:2"},
        {**job, "job_id": 46, "tres_per_socket": "gres/gpu:bad"},
    ], _config())
    assert [row["requested_gpus"] for row in jobs] == [0, None, 8, None, None, None]
    assert all(row["allocated_gpus"] == 0 for row in jobs)


def test_ppu_csv_and_utilization_join_by_pci_and_preserve_missing_values():
    cards = parse_ppu_sample(PPU_SAMPLE, 123)
    assert [(card["index"], card["compute_pct"], card["memory_used_mib"]) for card in cards] == [(0, 0, None), (3, 27, 1536)]
    assert [card["sampled_at"] for card in cards] == [123, 123]
    with pytest.raises(SourceError):
        parse_ppu_sample(PPU_SAMPLE.replace("3, PPU-abc", "0, PPU-abc"), 123)


def test_nvidia_csv_preserves_missing_values_and_rejects_ambiguous_rows():
    cards = parse_nvidia_sample(NVIDIA_SAMPLE, 123)
    assert [(card["index"], card["uuid"], card["compute_pct"], card["memory_used_mib"], card["memory_total_mib"])
            for card in cards] == [(0, "GPU-aaa", 27, 1536, 81920), (1, "GPU-bbb", None, None, 81920)]
    assert cards[0]["model"] == "NVIDIA A100-SXM4-80GB" and cards[1]["sampled_at"] == 123
    for broken in (
        NVIDIA_SAMPLE.replace("1, GPU-bbb", "0, GPU-bbb"),
        NVIDIA_SAMPLE.replace("GPU-bbb", "GPU-AAA"),
        NVIDIA_SAMPLE.replace(", 27", ", 27, 55"),
        "No devices were found\n",
    ):
        with pytest.raises(SourceError):
            parse_nvidia_sample(broken, 123)


def test_telemetry_nodes_need_a_vendor_and_can_override_the_cluster_default():
    with pytest.raises(ValueError, match="telemetry_vendor"):
        _config(telemetry_nodes={"node001": {"host": "probe-node"}})
    with pytest.raises(ValueError):
        _config(telemetry_vendor="other")
    with pytest.raises(ValueError, match="gres_names must include 'gpu'"):
        _config(gres_names=["ppu"], telemetry_vendor="nvidia", telemetry_nodes={"node001": {"host": "probe-node"}})
    shared = source_module.ProbeNode(host="shared")
    assert _config(telemetry_vendor="nvidia", telemetry_nodes={"node001": shared}).telemetry_nodes["node001"].vendor == "nvidia"
    assert shared.vendor is None
    config = _config(telemetry_vendor="nvidia", telemetry_nodes={
        "node001": {"host": "first"}, "node002": {"host": "second", "vendor": "ppu"},
    })
    assert [node.vendor for node in config.telemetry_nodes.values()] == ["nvidia", "ppu"]


def test_each_node_runs_its_vendor_command_and_maps_only_its_own_gres():
    commands = {"ppu-host": ["gpumon-ppu", "8s", PPU_COMMAND], "gpu-host": ["gpumon-nvidia", "8s", NVIDIA_COMMAND]}

    async def command(argv, *, timeout, limit, env):
        if argv == SLURM_COMMANDS["nodes"]:
            return _envelope("nodes", [
                _node(gres="ppu:2"),
                _node("node002", gres="gpu:a100:2(S:0)", gres_used="gpu:a100:2(IDX:0-1)"),
            ])
        if argv == SLURM_COMMANDS["jobs"]:
            on_gpu_node = {"nodes": "node002", "job_resources": {"nodes": {"list": "node002", "count": 1}, "cpus": 8}}
            return _envelope("jobs", [
                _job(),
                _job(42, **on_gpu_node, tres_req_str="cpu=8,gres/gpu=2", tres_alloc_str="cpu=8,gres/gpu=2",
                     gres_detail=["gpu:a100:2(IDX:0-1)"]),
                _job(43, **on_gpu_node, tres_req_str="cpu=8,gres/ppu=1", tres_alloc_str="cpu=8,gres/ppu=1",
                     gres_detail=["ppu:1(IDX:0)"]),
                _job(44, tres_req_str="cpu=8,gres/gpu=1", tres_alloc_str="cpu=8,gres/gpu=1", gres_detail=["gpu:1(IDX:0)"]),
            ])
        if argv == SLURM_COMMANDS["partitions"]:
            return _envelope("partitions", [_partition()])
        assert argv[0] == "ssh" and shlex.split(argv[-1])[-3:] == commands[argv[-2]]
        return PPU_SAMPLE if argv[-2] == "ppu-host" else NVIDIA_SAMPLE

    source = SlurmSource(_config(telemetry_vendor="ppu", telemetry_nodes={
        "node001": {"host": "ppu-host", "gres_uuids": {"0": "PPU-abc", "3": "PPU-xyz"}},
        "node002": {"host": "gpu-host", "vendor": "nvidia", "gres_uuids": {"0": "GPU-BBB", "1": "GPU-aaa"}},
    }), command=command)
    asyncio.run(source.poll())
    data = json.loads(source.body)
    assert [len(node["cards"]) for node in data["nodes"]] == [2, 2]
    assert data["nodes"][1]["cards"][0]["model"] == "NVIDIA A100-SXM4-80GB"
    assert {job["id"]: job["assigned_cards"] for job in data["jobs"]} == {
        "41": [{"node": "node001", "index": 3}, {"node": "node001", "index": 0}],
        "42": [{"node": "node002", "index": 1}, {"node": "node002", "index": 0}],
        "43": [],
        "44": [],
    }


def test_snapshot_component_failures_and_card_mappings(monkeypatch):
    reads = []
    toggles = {"nodes_ok": True, "jobs_ok": False, "ppu_ok": True, "wrong_cluster": False, "duplicate_owner": False}

    async def command(argv, *, timeout, limit, env):
        reads.append(argv)
        assert timeout > 0 and limit > 0
        assert TOKEN_ENV not in env and "SQUEUE_USERS" not in env and env["TZ"] == "UTC"
        if argv == SLURM_COMMANDS["nodes"]:
            if not toggles["nodes_ok"]:
                raise SourceError("unavailable")
            return _envelope("nodes", [_node(gres="ppu:2")], cluster="other" if toggles["wrong_cluster"] else "example-slurm")
        if argv == SLURM_COMMANDS["jobs"]:
            if not toggles["jobs_ok"]:
                raise SourceError("unavailable")
            return _envelope("jobs", [_job(), _job(42)] if toggles["duplicate_owner"] else [_job()])
        if argv == SLURM_COMMANDS["partitions"]:
            return _envelope("partitions", [_partition()])
        assert argv[0] == "ssh" and argv[-2] == "probe-node"
        assert shlex.split(argv[-1])[-2:] == ["8s", PPU_COMMAND]
        assert "StrictHostKeyChecking=yes" in argv
        if not toggles["ppu_ok"]:
            raise SourceError("unavailable")
        return PPU_SAMPLE

    monkeypatch.setenv(TOKEN_ENV, "test-token")
    monkeypatch.setenv("SQUEUE_USERS", "alice")
    source = SlurmSource(_config(jobs_complete=True, telemetry_nodes={"node001": {
        "host": "probe-node", "user": "monitor", "vendor": "ppu", "gres_uuids": {"0": "PPU-abc", "3": "PPU-xyz"},
    }}), command=command)
    asyncio.run(source.poll())
    assert source.body is None
    toggles["jobs_ok"] = True
    asyncio.run(source.poll())
    data = json.loads(source.body)
    assert data["jobs_complete"] is True
    assert data["jobs"][0]["assigned_cards"] == [{"node": "node001", "index": 3}, {"node": "node001", "index": 0}]
    assert data["sources"]["telemetry"]["state"] == "partial"
    assert data["sources"]["accounting"]["state"] == "disabled"
    assert b"/sensitive/path" not in source.body and b"internal.invalid" not in source.body and b"test-token" not in source.body
    assert reads.count(SLURM_COMMANDS["nodes"]) == reads.count(SLURM_COMMANDS["jobs"]) == 2

    toggles["duplicate_owner"] = True
    asyncio.run(source.poll())
    latest = json.loads(source.body)
    assert all(not job["assigned_cards"] for job in latest["jobs"])

    toggles.update(jobs_ok=False, ppu_ok=False, wrong_cluster=True)
    asyncio.run(source.poll())
    failed = json.loads(source.body)
    assert failed["jobs_complete"] is False
    assert failed["sources"]["jobs"] == {"state": "error", "at": latest["sources"]["jobs"]["at"]}
    assert failed["sources"]["nodes"]["state"] == "error" and failed["nodes"][0]["cards"] == []
    assert failed["jobs"][0]["id"] == "41" and failed["jobs"][0]["assigned_cards"] == []


def test_empty_queue_is_success_and_accounting_polls_independently(monkeypatch, caplog):
    reads = []

    async def command(argv, **kwargs):
        reads.append(argv)
        if argv == SLURM_COMMANDS["nodes"]:
            return _envelope("nodes", [_node()])
        if argv == SLURM_COMMANDS["jobs"]:
            return _envelope("jobs", [], warnings=[{"description": "Zero jobs to dump"}])
        if argv == SLURM_COMMANDS["partitions"]:
            return _envelope("partitions", [_partition()])
        assert argv[0] == "sacct" and "--starttime" in argv and "--endtime" in argv and "--allocations" in argv
        return "41|sSLUID|check|dev|general|train|normal|COMPLETED|2026-11-30T16:00:00|2026-11-30T16:15:00|900|cpu=16,gres/ppu=2\n"

    source = SlurmSource(_config(jobs_complete=True, accounting_lookback_hours=24), command=command)
    asyncio.run(source.poll())
    asyncio.run(source.poll())
    data = json.loads(source.body)
    assert data["jobs_complete"] and data["jobs"] == []
    assert data["sources"]["accounting"]["state"] == "ok"
    assert data["finished"][0]["allocated_gpus"] == 2
    assert len([args for args in reads if args[0] == "sacct"]) == 1
    stored = source.body
    monkeypatch.setattr(source_module, "MAX_SNAPSHOT_BYTES", 4)
    asyncio.run(source.poll())
    assert source.body is stored and "snapshot exceeded the size limit" in caplog.text


def test_controller_http_serves_only_authenticated_prebuilt_read_only_snapshot(monkeypatch, capsys):
    source = SlurmSource(_config())
    client = TestClient(create_app(source, bearer="token"))
    assert client.get("/v1/snapshot").status_code == 401
    headers = {"Authorization": "Bearer token"}
    assert client.get("/v1/snapshot", headers=headers).status_code == 503
    source.body = b'{"version":1}'
    response = client.get("/v1/snapshot", headers=headers)
    assert response.status_code == 200 and response.content == source.body
    assert response.headers["cache-control"] == "no-store"
    assert client.post("/v1/snapshot", headers=headers).status_code == 405
    assert client.get("/openapi.json", headers=headers).status_code == 404

    monkeypatch.delenv(TOKEN_ENV, raising=False)
    with pytest.raises(SystemExit) as exc:
        main(["--config", "not-used.toml", "--host", "0.0.0.0"])
    assert exc.value.code == 2 and f"set {TOKEN_ENV}" in capsys.readouterr().err
    monkeypatch.setenv(TOKEN_ENV, "test-token")
    with pytest.raises(SystemExit) as exc:
        main(["--config", "not-used.toml", "--host", "0.0.0.0"])
    assert exc.value.code == 2 and "--ssl-certfile and --ssl-keyfile" in capsys.readouterr().err


def test_commands_are_time_and_output_bounded():
    async def run(code, timeout, limit):
        return await run_command((sys.executable, "-c", code), timeout=timeout, limit=limit, env=dict(os.environ))

    assert asyncio.run(run("print('sample')", 2, 50)) == "sample\n"
    with pytest.raises(SourceError, match="size limit"):
        asyncio.run(run("print('x' * 200_000)", 2, 50))
    with pytest.raises(SourceError, match="timed out"):
        asyncio.run(run("import time; time.sleep(20)", 0.1, 50))


def _lock_holders(tmp_path):
    """On Linux, the processes that still hold the probe lock open: pid, group, state and command line."""
    holders = []
    for descriptor in Path("/proc").glob("[0-9]*/fd/*"):
        try:
            if not os.readlink(descriptor).endswith("gpu-probe.lock"):
                continue
            pid = descriptor.parts[2]
            fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
            command = Path(f"/proc/{pid}/cmdline").read_bytes().replace(b"\0", b" ").decode(errors="replace")[:160]
            holders.append(f"pid {pid} state {fields[0]} ppid {fields[1]} pgid {fields[2]}: {command}")
        except OSError:
            continue
    return f"lock still held under {tmp_path}: {holders or 'no holder found'}"


@pytest.mark.parametrize("vendor", ["ppu", "nvidia"])
def test_remote_probe_holds_lock_across_hangup_and_kills_device_query(tmp_path, vendor):
    timeout = shutil.which("gtimeout") or shutil.which("timeout")
    gstat = shutil.which("gstat") or (shutil.which("stat") if sys.platform.startswith("linux") else None)
    if not (timeout and gstat):
        pytest.skip("remote probe fixture requires GNU timeout and stat")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    (bin_dir / "timeout").symlink_to(timeout)
    (bin_dir / "stat").symlink_to(gstat)

    def command(name, code):
        path = bin_dir / name
        path.write_text(f"#!{sys.executable}\n{code}")
        path.chmod(0o700)

    if not shutil.which("flock"):
        # Darwin lacks the command-line utility, but supplies the same kernel lock.
        command("flock", """import fcntl, sys
assert sys.argv[1:] == ['-n', '9']
try:
    fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(1)
""")
    for name in ("ppu-smi", "nvidia-smi"):
        command(name, """import os, signal, sys, time
from pathlib import Path
if os.environ['TEST_SMI_MODE'] == 'hang':
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    Path(os.environ['TEST_SMI_READY']).touch()
    time.sleep(20)
elif 'UTILIZATION' in sys.argv:
    print('PPU 0000:01:00.0\\n  Ppu : 27 %')
elif sys.argv[0].endswith('nvidia-smi'):
    print('0, GPU-example, NVIDIA A100-SXM4-80GB, 1536, 81920, 27')
else:
    print('0, PPU-example, PPU-A1, 00000000:01:00.0, 1536, 147456')
""")
    ready = tmp_path / "query-started"
    env = {**os.environ, "PATH": f"{bin_dir}:{os.environ['PATH']}", "XDG_RUNTIME_DIR": str(tmp_path),
           "TEST_SMI_MODE": "normal", "TEST_SMI_READY": str(ready)}
    node = source_module.ProbeNode(host="probe-node", vendor=vendor)
    argv = shlex.split(source_module._telemetry_argv(node, 1)[-1])
    with subprocess.Popen(argv, env={**env, "TEST_SMI_MODE": "hang"}, stdout=subprocess.DEVNULL,
                          stderr=subprocess.DEVNULL) as hung:
        deadline = time.monotonic() + 2
        while not ready.exists() and time.monotonic() < deadline:
            time.sleep(0.01)
        assert ready.exists()
        hung.send_signal(signal.SIGHUP)
        blocked = subprocess.run(argv, env=env, capture_output=True, timeout=2)
        assert blocked.returncode == 75
        assert hung.wait(timeout=5) in (-signal.SIGKILL, 128 + signal.SIGKILL)

    # timeout's final SIGKILL goes to its whole process group, itself included, so the probe returns
    # once timeout is gone while the killed query may still be exiting with the lock's descriptor.
    # The lock is free a moment later; until then a probe reports busy (75), as the next one would.
    deadline = time.monotonic() + 2
    while (result := subprocess.run(argv, env=env, capture_output=True, text=True, timeout=3)).returncode == 75 \
            and time.monotonic() < deadline:
        time.sleep(0.05)
    assert result.returncode == 0, _lock_holders(tmp_path)
    assert source_module.ADAPTERS[vendor].parse(result.stdout, 123)[0]["compute_pct"] == 27
    assert (tmp_path / f"gpumon-{os.getuid()}").stat().st_mode & 0o777 == 0o700


def test_source_example_config_is_valid():
    example = Path(__file__).parents[1] / "config" / "slurm-source.example.toml"
    with example.open("rb") as file:
        config = SourceConfig.model_validate(tomllib.load(file))
    assert not config.telemetry_nodes and not config.jobs_complete and not config.accounting_lookback_hours
