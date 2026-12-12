"""Read-only controller-side collection for Slurm 26.05 (data_parser/v0.0.45)."""

from __future__ import annotations

import asyncio
import csv
import json
import logging
import math
import os
import re
import shlex
import signal
import time
from collections import Counter
from collections.abc import Callable, Iterable, Iterator
from contextlib import suppress
from datetime import datetime, timedelta, timezone
from typing import Annotated, Literal, NamedTuple

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, TypeAdapter, field_validator, model_validator

from .accounting import SACCT_FIELDS, TERMINAL_STATES, keep_finished, parse_sacct
from .model import MAX_SNAPSHOT_BYTES, ClusterID, FinishedJob, GresName, Job, Node, Partition, Snapshot

PARSER = "v0.0.45"
SLURM_OUTPUT_LIMIT = 16 * 1024 * 1024
TELEMETRY_OUTPUT_LIMIT = 128 * 1024
MAX_NODES = 1024
MAX_ROWS = {"nodes": MAX_NODES, "jobs": 5000, "partitions": 128, "accounting": 5000}
MAX_CARDS_PER_NODE = 256
# Longest raw string the normalizer splits or keeps (hostlists, GRES, TRES, names); longer is invalid.
MAX_FIELD_CHARS = 16_384
# Budgets for one pushed jobs section; the source service reads its own controller and has none.
# Node names expanded from the hostlists of one jobs section. A running job names its nodes twice
# (`nodes` and `job_resources.nodes.list`), so this admits 32 jobs that each span MAX_NODES nodes,
# or 5000 jobs on six nodes each. At 128-byte names that is about 8 MiB of names, the size of a
# whole snapshot; anything beyond would be rejected as too large only after being built.
MAX_JOB_NODE_NAMES = 64 * MAX_NODES
# Card indices the jobs of one section may hold in all. A card belongs to one job at a time, so a
# valid queue never holds more than MAX_NODES nodes of MAX_CARDS_PER_NODE cards; this also bounds
# the places attribution later considers.
MAX_JOB_CARDS = MAX_NODES * MAX_CARDS_PER_NODE
PPU_SEPARATOR = "---PPU-UTIL---"
# Both card commands keep timeout's direct child waiting when a device query ignores TERM.
PPU_COMMAND = (
    "trap : TERM; ppu-smi --query-ppu=index,uuid,name,pci.bus_id,memory.used,memory.total "
    "--format=csv,noheader,nounits || exit $?; printf '\\n---PPU-UTIL---\\n'; "
    "ppu-smi -q -d UTILIZATION || :"
)
NVIDIA_COMMAND = (
    "trap : TERM; nvidia-smi --query-gpu=index,uuid,name,memory.used,memory.total,utilization.gpu "
    "--format=csv,noheader,nounits || exit $?"
)
# Use the existing bare-metal probe's private per-UID GPU lock convention.
# Inherit the descriptor in the timed process group so it remains held if a
# driver call is stuck in the kernel after SSH disconnects.
PROBE_SCRIPT = """
export LC_ALL=C
command -v timeout >/dev/null && command -v flock >/dev/null || exit 69
lock_dir="${XDG_RUNTIME_DIR:-/tmp}/gpumon-${UID}"
umask 077
if ! mkdir -p -- "$lock_dir" || [ -L "$lock_dir" ] || [ ! -O "$lock_dir" ] ||
   [ "$(stat -c %a -- "$lock_dir")" != 700 ]; then
  exit 73
fi
exec 9>>"$lock_dir/gpu-probe.lock" || exit 73
flock -n 9 || exit 75
# Keep the SSH-facing shell separate from timeout's process group. Older GNU
# timeout versions install their own HUP handler even if the shell ignores HUP.
trap '' HUP
# Job control starts the timed command in a process group of its own, whose ID
# is $!. GNU timeout kills that whole group after --kill-after, but the Rust
# coreutils timeout (Ubuntu 25.10 and later) signals only its direct child, which
# leaves the device query running with the lock. So once timeout is done, this
# shell kills whatever is left in the group itself, whichever timeout is
# installed. A call stuck in the kernel still survives that and keeps the lock.
set -m
timeout --kill-after=2s "$1" bash -c "$2" </dev/null &
query=$!
wait "$query"
status=$?
kill -s KILL -- "-$query" 2>/dev/null
exit "$status"
""".strip()
LOG = logging.getLogger(__name__)
SAFE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")
SAFE_NODE = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")]
Vendor = Literal["nvidia", "ppu"]
PCI_BUS = re.compile(r"(?:[\da-f]{4}|[\da-f]{8}):[\da-f]{2}:[\da-f]{2}\.[0-7]", re.IGNORECASE)
ROW_MODELS = {
    "nodes": TypeAdapter(list[Node]), "jobs": TypeAdapter(list[Job]),
    "partitions": TypeAdapter(list[Partition]), "accounting": TypeAdapter(list[FinishedJob]),
}
SLURM_QUERY = ("--all", "--local", f"--json={PARSER}")
SLURM_COMMANDS = {
    "nodes": ("scontrol", *SLURM_QUERY, "show", "nodes"),
    "partitions": ("scontrol", *SLURM_QUERY, "show", "partitions"),
    "jobs": ("squeue", *SLURM_QUERY, "--states=all"),
}


class SourceError(ValueError):
    """Collection failed without exposing a command's raw output."""


class SnapshotTooLarge(SourceError):
    """The snapshot would exceed MAX_SNAPSHOT_BYTES, or a pushed envelope a structure or job budget."""


class NameBudget:
    """Node names and card indices one jobs section may still expand."""

    def __init__(self):
        self.left = MAX_JOB_NODE_NAMES
        self.cards = MAX_JOB_CARDS

    def take_cards(self, count: int) -> None:
        self.cards -= count
        if self.cards < 0:
            raise SnapshotTooLarge("Slurm jobs hold more cards than the expansion budget")


class ProbeNode(BaseModel):
    model_config = ConfigDict(extra="forbid")

    host: SAFE_NODE
    user: Annotated[str, StringConstraints(pattern=r"^[a-z_][a-z0-9_.-]{0,63}$")] | None = None
    vendor: Vendor | None = None
    gres_uuids: dict[int, SAFE_NODE] = Field(default_factory=dict, max_length=MAX_CARDS_PER_NODE)

    @field_validator("gres_uuids")
    @classmethod
    def validate_mapping(cls, mapping: dict[int, str]) -> dict[int, str]:
        uuids = {uuid.lower() for uuid in mapping.values()}
        if len(uuids) != len(mapping) or any(not 0 <= index < MAX_CARDS_PER_NODE for index in mapping):
            raise ValueError("GRES mapping must use distinct UUIDs and valid indices")
        return mapping


class SourceConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")

    cluster_id: ClusterID
    gres_names: tuple[GresName, ...] = Field(default=("gpu", "ppu"), min_length=1, max_length=8)
    group_feature_prefix: str = Field(default="", max_length=48)
    jobs_complete: bool = False
    poll_seconds: int = Field(default=60, ge=15, le=3600)
    command_timeout_seconds: int = Field(default=8, ge=1, le=60)
    telemetry_timeout_seconds: int = Field(default=8, ge=1, le=30)
    telemetry_concurrency: int = Field(default=4, ge=1, le=8)
    telemetry_vendor: Vendor | None = None
    telemetry_nodes: dict[SAFE_NODE, ProbeNode] = Field(default_factory=dict, max_length=MAX_NODES)
    accounting_lookback_hours: int = Field(default=0, ge=0, le=48)
    accounting_poll_seconds: int = Field(default=300, ge=60, le=3600)

    @field_validator("gres_names")
    @classmethod
    def validate_gres_names(cls, names: tuple[str, ...]) -> tuple[str, ...]:
        if len(set(names)) != len(names):
            raise ValueError("GRES names must be distinct")
        return names

    @model_validator(mode="after")
    def resolve_vendors(self) -> SourceConfig:
        # The card command differs by vendor, so a probe never guesses which one to run.
        resolved = {}
        for name, node in self.telemetry_nodes.items():
            vendor = node.vendor or self.telemetry_vendor
            if vendor is None:
                raise ValueError("set telemetry_vendor or a vendor for every telemetry node")
            # A node whose cards are not counted is never probed, so name the cause here.
            if ADAPTERS[vendor].gres not in self.gres_names:
                raise ValueError(f"gres_names must include {ADAPTERS[vendor].gres!r} for {vendor} telemetry nodes")
            resolved[name] = node.model_copy(update={"vendor": vendor})
        self.telemetry_nodes = resolved
        return self


def _count(value: object) -> int | None:
    if isinstance(value, dict):
        if value.get("set") is not True or value.get("infinite") is True:
            return None
        value = value.get("number")
    return value if type(value) is int and 0 <= value < 2**32 - 2 else None


def _time(value: object) -> int | None:
    # Slurm timestamps are UINT64_NO_VAL values, and zero means unset.
    if isinstance(value, dict):
        if value.get("set") is not True or value.get("infinite") is True:
            return None
        value = value.get("number")
    return value if type(value) is int and 0 < value < 253402300800 else None


def _text(value: object) -> str | None:
    if not isinstance(value, str) or len(value) > MAX_FIELD_CHARS:
        return None
    return "".join(char for char in value.strip()[:240] if char.isprintable()) or None


def _node_name(value: object) -> str | None:
    return value if isinstance(value, str) and SAFE_NAME.fullmatch(value) else None


def _strings(value: object) -> list[str]:
    return [text for item in value if (text := _text(item))] if isinstance(value, list) else []


def _object(value: object) -> dict:
    return value if isinstance(value, dict) else {}


def _split_outside(value: str, opening: str, closing: str) -> list[str]:
    items = []
    depth = start = 0
    for i, char in enumerate(value):
        if char == opening:
            depth += 1
        elif char == closing:
            depth -= 1
            if depth < 0:
                raise SourceError("unbalanced Slurm list")
        elif char == "," and depth == 0:
            items.append(value[start:i])
            start = i + 1
    if depth:
        raise SourceError("unbalanced Slurm list")
    return items + [value[start:]]


def _index_range(value: str, limit: int) -> list[str]:
    matches = re.fullmatch(r"(\d{1,8})(?:-(\d{1,8}))?", value, re.ASCII)
    if not matches:
        raise SourceError("invalid Slurm index range")
    start, stop = matches.groups()
    if stop is None:
        return [start]
    first, last = int(start), int(stop)
    if not 0 <= last - first < limit:
        raise SourceError("out of bounds Slurm index range")
    return [str(index).zfill(len(start)) for index in range(first, last + 1)]


def _hostlist(value: object, budget: NameBudget | None = None) -> list[str]:
    """Expand a bounded Slurm hostlist while retaining allocation order."""
    if value in (None, "", "(null)"):
        return []
    if not isinstance(value, str) or len(value) > MAX_FIELD_CHARS:
        raise SourceError("invalid Slurm hostlist")
    names = []
    for token in _split_outside(value, "[", "]"):
        prefixes = [""]
        for segment in re.split(r"(\[[^\[\]]*\])", token):
            if segment.startswith("["):
                suffixes = []
                for item in segment[1:-1].split(","):
                    suffixes.extend(_index_range(item, MAX_NODES))
                    if len(suffixes) > MAX_NODES:
                        raise SourceError("Slurm hostlist exceeds bounds")
            else:
                suffixes = [segment]
            if len(prefixes) * len(suffixes) + len(names) > MAX_NODES:
                raise SourceError("Slurm hostlist exceeds bounds")
            if budget is not None and len(prefixes) * len(suffixes) + len(names) > budget.left:
                raise SnapshotTooLarge("Slurm job hostlists exceed the expansion budget")
            prefixes = [prefix + suffix for prefix in prefixes for suffix in suffixes]
        if any(_node_name(name) is None for name in prefixes):
            raise SourceError("invalid Slurm node name")
        names.extend(prefixes)
    if budget is not None:
        budget.left -= len(names)
    return names


def _device_indices(value: str) -> list[str]:
    """Expand a GRES device list such as `0-1,3`; more than MAX_CARDS_PER_NODE devices are refused.

    Callers also refuse repeated indices, and attribution refuses indices from MAX_CARDS_PER_NODE up.
    """
    devices = []
    for part in value.split(","):
        devices.extend(_index_range(part, MAX_CARDS_PER_NODE))
        if len(devices) > MAX_CARDS_PER_NODE:
            raise SourceError("Slurm device list exceeds bounds")
    return devices


def _gres(value: object, names: tuple[str, ...]) -> list[tuple[str, int, str | None]] | None:
    """Parse `ppu:2(IDX:0,3)`, `ppu(IDX:0,3)` and typed GRES without splitting index lists."""
    if value == "":
        return []
    if not isinstance(value, str) or len(value) > MAX_FIELD_CHARS:
        return None
    try:
        items = _split_outside(value, "(", ")")
    except SourceError:
        return None
    rows = []
    for item in items:
        item = item.strip().removeprefix("gres/").removeprefix("gres:")
        resource = re.match(r"^[a-z0-9_]+", item)
        if not resource or resource[0] not in names:
            continue
        if count := re.fullmatch(r"([a-z0-9_]+)(?::[\w.-]+)?\(CNT:([0-9]{1,6})\)", item):
            rows.append((count[1], int(count[2]), None))
            continue
        if match := re.fullmatch(r"([a-z0-9_]+):(?:(?:[\w.-]+):)?([0-9]{1,6})(?:\(([^()]*)\))?", item):
            name, count, qualifier = match.groups()
            indices = qualifier.removeprefix("IDX:") if qualifier and qualifier.startswith("IDX:") else None
            rows.append((name, int(count), indices))
            continue
        # Some clients print only the device list, `ppu(IDX:0,3)`; the list then is the count.
        listed = re.fullmatch(r"([a-z0-9_]+)(?::[\w.-]+)?\(IDX:([0-9,-]+)\)", item)
        if not listed:
            return None
        try:
            devices = _device_indices(listed[2])
        except SourceError:
            return None
        if len(set(devices)) != len(devices):
            return None
        rows.append((listed[1], len(devices), listed[2]))
    return rows


def _tres(value: object) -> dict[str, int | None] | None:
    if not isinstance(value, str) or len(value) > MAX_FIELD_CHARS:
        return None
    fields = {}
    for item in value.split(",") if value else []:
        name, separator, raw = item.strip().partition("=")
        if not separator or name in fields:
            return None
        fields[name] = int(raw) if re.fullmatch(r"[0-9]{1,10}", raw) else None
    return fields


MEMORY_UNITS = {"": 1, "K": 1 / 1024, "M": 1, "G": 1024, "T": 1024**2, "P": 1024**3}


def _tres_memory(value: object) -> int | None:
    """MiB from the `mem` entry of a TRES string such as `cpu=8,mem=64G,node=1`."""
    if not isinstance(value, str) or len(value) > MAX_FIELD_CHARS:
        return None
    amounts = [item.strip()[4:] for item in value.split(",") if item.strip().startswith("mem=")]
    match = re.fullmatch(r"([0-9]{1,10}(?:\.[0-9]{1,3})?)([KMGTP]?)", amounts[0]) if len(amounts) == 1 else None
    if not match:
        return None
    mib = round(float(match[1]) * MEMORY_UNITS[match[2]])
    return mib if mib <= 2**40 else None


def _tres_gpus(fields: dict[str, int | None] | None, names: tuple[str, ...]) -> int | None:
    if fields is None:
        return None
    counts = []
    for name in names:
        kind = f"gres/{name}"
        if kind in fields:
            counts.append(fields[kind])
        else:
            counts.extend(count for key, count in fields.items() if key.startswith(f"{kind}:"))
    return sum(counts) if all(count is not None for count in counts) else None


def normalize_nodes(records: list[dict], config: SourceConfig) -> list[dict]:
    nodes = []
    seen = set()
    for record in records:
        name = _node_name(record.get("name"))
        if not name or name in seen:
            raise SourceError("missing or duplicate Slurm node name")
        seen.add(name)
        features = _strings(record.get("features"))
        groups = [feature for feature in features if config.group_feature_prefix and feature.startswith(config.group_feature_prefix)]
        configured = _gres(record.get("gres"), config.gres_names)
        used = _gres(record.get("gres_used"), config.gres_names)
        tres = _tres(record.get("tres"))
        total = sum(row[1] for row in configured) if configured is not None else _tres_gpus(tres, config.gres_names)
        if used is not None:
            allocated = sum(row[1] for row in used)
        elif total == _tres_gpus(tres, config.gres_names) and total is not None:
            allocated = _tres_gpus(_tres(record.get("tres_used")), config.gres_names)
        else:
            allocated = None
        if total is not None and allocated is not None and allocated > total:
            allocated = None
        memory = _count(record.get("real_memory"))
        memory_used = _count(record.get("alloc_memory"))
        if memory is not None and memory_used is not None and memory_used > memory:
            memory_used = None
        nodes.append({
            "name": name,
            "group": groups[0] if len(groups) == 1 else None,
            "state": "+".join(_strings(record.get("state"))) or "UNKNOWN",
            "reason": _text(record.get("reason")),
            "partitions": _strings(record.get("partitions")),
            "total_gpus": total,
            "allocated_gpus": allocated,
            "total_cpus": _count(record.get("cpus")),
            "allocated_cpus": _count(record.get("alloc_cpus")),
            "total_memory_mib": memory,
            "allocated_memory_mib": memory_used,
            "cards": [],
        })
    return nodes


def normalize_partitions(records: list[dict]) -> list[dict]:
    partitions = []
    seen = set()
    for record in records:
        name = _text(record.get("name"))
        if not name or name in seen:
            raise SourceError("missing or duplicate Slurm partition name")
        seen.add(name)
        state = "+".join(_strings(_object(record.get("partition")).get("state")))
        partitions.append({
            "name": name,
            "state": state or None,
            "nodes": _hostlist(_object(record.get("nodes")).get("configured")),
        })
    return partitions


def _job_id(record: dict) -> str:
    job = _count(record.get("job_id"))
    if not job:
        raise SourceError("missing Slurm job ID")
    if array_id := _count(record.get("array_job_id")):
        task = _count(record.get("array_task_id"))
        if task is not None:
            return f"{array_id}_{task}"
        # A condensed array stays one queue record as its task set changes.
        return f"{array_id}_*"
    het_id = _count(record.get("het_job_id"))
    offset = _count(record.get("het_job_offset"))
    return f"{het_id}+{offset}" if het_id and offset is not None else str(job)


def _allocated_details(
    record: dict, nodes: list[str], names: tuple[str, ...], budget: NameBudget | None,
) -> tuple[int | None, dict[str, dict[str, list[int]]]]:
    # 26.05 emits one GRES detail string for each node in job_resources.nodes.list.
    resources = _object(_object(record.get("job_resources")).get("nodes"))
    order = _hostlist(resources.get("list"), budget) or nodes
    details = record.get("gres_detail")
    if not order or not isinstance(details, list) or len(order) != len(details):
        return None, {}
    if len(set(order)) != len(order) or order != nodes:
        return None, {}
    total = 0
    assignments = {}
    for node, detail in zip(order, details, strict=True):
        rows = _gres(detail, names)
        if rows is None:
            return None, {}
        total += sum(count for _, count, _ in rows)
        # Each GRES name numbers its own devices. The node's card adapter later maps only its own name.
        by_name: dict[str, list[int]] = {}
        repeated = set()  # A name listing one device twice on a node is not attributed there.
        for name, count, index_list in rows:
            if not count or not index_list or name in repeated:
                continue
            try:
                parsed = [int(index) for index in _device_indices(index_list)]
            except SourceError:
                continue
            if len(parsed) == len(set(parsed)) == count and max(parsed) < MAX_CARDS_PER_NODE:
                found = by_name.setdefault(name, [])
                if set(found).intersection(parsed):
                    repeated.add(name)
                    continue
                if budget is not None:
                    budget.take_cards(len(parsed))
                found.extend(parsed)
        indices = {name: found for name, found in by_name.items() if name not in repeated}
        if indices:
            assignments[node] = indices
    return total, assignments


def _requested_gpus(record: dict, tres: dict[str, int | None] | None, names: tuple[str, ...]) -> int | None:
    def targets(key: str) -> bool:
        return any(key == f"gres/{name}" or key.startswith(f"gres/{name}:") for name in names)

    if tres and any(targets(key) for key in tres):
        return _tres_gpus(tres, names)

    raw = {unit: record.get(f"tres_per_{unit}") for unit in ("job", "node", "socket", "task")}
    per_unit = {unit: _gres(value, names) for unit, value in raw.items()}
    if any(value is not None and per_unit[unit] is None for unit, value in raw.items()):
        return None
    supplied = [unit for unit, gres in per_unit.items() if gres]
    if not supplied:
        return 0 if tres or all(gres is not None for gres in per_unit.values()) else None
    if len(supplied) != 1:
        return None

    unit = supplied[0]
    count = sum(gres[1] for gres in per_unit[unit])
    if unit == "job":
        return count
    if unit == "task" and (tasks := _count(record.get("tasks"))):
        return count * tasks
    if unit == "node":
        minimum = _count(record.get("node_count"))
        maximum = _count(record.get("max_nodes"))
        if minimum and maximum in (None, 0, minimum) and not _strings(record.get("job_size_str")):
            return count * minimum
    return None


def normalize_jobs(
    records: list[dict], config: SourceConfig, budget: NameBudget | None = None,
) -> tuple[list[dict], dict[str, dict[str, dict[str, list[int]]]]]:
    jobs = []
    assignments = {}
    for record in records:
        states = _strings(record.get("job_state"))
        state = "+".join(states) or "UNKNOWN"
        if TERMINAL_STATES.intersection(states) and "COMPLETING" not in states:
            continue
        job_id = _job_id(record)
        if job_id in assignments:
            raise SourceError("duplicate Slurm job identity")
        nodes = _hostlist(record.get("nodes"), budget)
        requested = _tres(record.get("tres_req_str"))
        allocated = _tres(record.get("tres_alloc_str"))
        req_gpus = _requested_gpus(record, requested, config.gres_names)
        alloc_gpus = _tres_gpus(allocated, config.gres_names) if allocated else None
        pending = "PENDING" in states and "CONFIGURING" not in states
        details_count, card_indices = _allocated_details(record, nodes, config.gres_names, budget)
        if not pending and details_count is not None and (details_count > 0 or alloc_gpus is None):
            alloc_gpus = details_count
        if not pending and not alloc_gpus and req_gpus != 0 and details_count is None:
            alloc_gpus = None
        assignments[job_id] = card_indices if not pending else {}
        jobs.append({
            "id": job_id,
            "name": _text(record.get("name")),
            "user": _text(record.get("user_name")),
            "account": _text(record.get("account")),
            "partition": _text(record.get("partition")),
            "qos": _text(record.get("qos")),
            "state": state,
            "reason": _text(record.get("state_reason")),
            "requested_gpus": req_gpus,
            "allocated_gpus": 0 if pending else alloc_gpus,
            "requested_cpus": (requested or {}).get("cpu", _count(record.get("cpus"))),
            "allocated_cpus": 0 if pending else (allocated or {}).get("cpu", _count(_object(record.get("job_resources")).get("cpus"))),
            "requested_memory_mib": _tres_memory(record.get("tres_req_str")),
            "allocated_memory_mib": 0 if pending else _tres_memory(record.get("tres_alloc_str")),
            "nodes": nodes,
            "submitted_at": _time(record.get("submit_time")),
            "started_at": None if pending else _time(record.get("start_time")),
            "assigned_cards": [],
        })
    return jobs, assignments


def _pci_address(value: str) -> str | None:
    if not PCI_BUS.fullmatch(value):
        return None
    domain, address = value.lower().split(":", 1)
    return f"{int(domain, 16):08x}:{address}"


def _metric(value: str, suffix: str, maximum: float) -> float | None:
    try:
        number = float(value.removesuffix(suffix).strip())
    except ValueError:
        return None
    return number if math.isfinite(number) and 0 <= number <= maximum else None


def _csv_rows(text: str, label: str) -> Iterator[list[str]]:
    # Both card queries print six columns per device.
    for row in csv.reader(text.splitlines(), skipinitialspace=True, strict=True):
        if not row:
            continue
        if len(row) != 6:
            raise SourceError(f"invalid {label} inventory row")
        yield [column.strip() for column in row]


def _cards(rows: Iterable[tuple[str, str, str, str, str, float | None]], label: str, sampled_at: int) -> list[dict]:
    """Validate one host's `(index, uuid, model, memory used, memory total, compute %)` rows."""
    cards: dict[int, dict] = {}
    uuids: set[str] = set()
    for index_text, uuid, model, used, total, compute_pct in rows:
        if not re.fullmatch(r"[0-9]{1,3}", index_text):
            raise SourceError(f"invalid {label} index")
        index = int(index_text)
        if index >= MAX_CARDS_PER_NODE or index in cards:
            raise SourceError(f"duplicate or invalid {label} identity")
        known_uuid = _node_name(uuid) if uuid.upper() not in {"NA", "N/A", "UNKNOWN"} else None
        if known_uuid:
            if known_uuid.lower() in uuids:
                raise SourceError(f"duplicate {label} UUID")
            uuids.add(known_uuid.lower())
        memory_used = _metric(used, "MiB", 10_000_000)
        memory_total = _metric(total, "MiB", 10_000_000)
        if memory_used is not None and memory_total is not None and memory_used > memory_total:
            memory_used = None
        cards[index] = {
            "index": index, "uuid": known_uuid, "model": _text(model),
            "compute_pct": compute_pct, "memory_used_mib": memory_used,
            "memory_total_mib": memory_total, "sampled_at": sampled_at,
        }
    return [cards[index] for index in sorted(cards)]


def parse_ppu_sample(output: str, sampled_at: int) -> list[dict]:
    inventory, separator, utilization = output.partition(f"\n{PPU_SEPARATOR}\n")
    if not separator:
        raise SourceError("PPU sample is incomplete")
    by_address = {}
    address = None
    for line in utilization.splitlines():
        if match := re.fullmatch(r"\s*PPU (\S+)\s*", line):
            address = _pci_address(match[1])
        elif address and (match := re.fullmatch(r"\s*Ppu\s*:\s*(.*?)\s*", line)):
            by_address[address] = _metric(match[1], "%", 100)
            address = None
    rows = []
    addresses = set()
    for index, uuid, model, bus, used, total in _csv_rows(inventory, "PPU"):
        address = _pci_address(bus)
        if not address or address in addresses:
            raise SourceError("duplicate or invalid PPU identity")
        addresses.add(address)
        rows.append((index, uuid, model, used, total, by_address.get(address)))
    return _cards(rows, "PPU", sampled_at)


def parse_nvidia_sample(output: str, sampled_at: int) -> list[dict]:
    # nvidia-smi prints `[N/A]` or `[Not Supported]` for a value it cannot read; those stay unknown.
    return _cards((
        (index, uuid, model, used, total, _metric(utilization, "%", 100))
        for index, uuid, model, used, total, utilization in _csv_rows(output, "NVIDIA")
    ), "NVIDIA", sampled_at)


class Adapter(NamedTuple):
    gres: str  # The Slurm GRES name whose device indices address this vendor's cards.
    command: str
    parse: Callable[[str, int], list[dict]]


ADAPTERS: dict[Vendor, Adapter] = {
    "nvidia": Adapter("gpu", NVIDIA_COMMAND, parse_nvidia_sample),
    "ppu": Adapter("ppu", PPU_COMMAND, parse_ppu_sample),
}


async def run_command(argv: tuple[str, ...], *, timeout: float, limit: int, env: dict[str, str]) -> str:
    try:
        process = await asyncio.create_subprocess_exec(
            *argv, stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, env=env, start_new_session=True,
        )
    except OSError:
        raise SourceError("could not start collection command") from None

    output = bytearray()
    try:
        async with asyncio.timeout(timeout):
            while chunk := await process.stdout.read(65536):
                output.extend(chunk)
                if len(output) > limit:
                    raise SourceError("collection command output exceeds the size limit")
            if await process.wait() != 0:
                raise SourceError("collection command failed")
        return output.decode("utf-8")
    except TimeoutError:
        raise SourceError("collection command timed out") from None
    except UnicodeError:
        raise SourceError("invalid collection command encoding") from None
    finally:
        if process.returncode is None:
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            await process.stdout.read()
            await process.wait()


def _command_env() -> dict[str, str]:
    env = {
        key: value for key, value in os.environ.items()
        if not key.startswith(("GPUMON_", "SQUEUE_", "SCONTROL_", "SACCT_")) and key != "SLURM_CLUSTERS"
    }
    env.update(LC_ALL="C", TZ="UTC", SLURM_JSON="compact", SLURM_TIME_FORMAT="standard")
    return env


def slurm_section(
    field: str, rows: object, cluster_id: str, *, data_parser: object = None, cluster: object = None,
    errors: object = None, warnings: Iterable[object] = (),
) -> tuple[list[dict], bool]:
    """Check one Slurm JSON result and say whether its warnings make it partial.

    The source service passes the fields of a command's own output; the push receiver passes the
    same fields as a cluster-side sender kept them. Warnings are their descriptions.
    """
    if errors:
        raise SourceError("Slurm JSON reports errors")
    if data_parser is not None and data_parser != f"data_parser/{PARSER}":
        raise SourceError("unexpected Slurm data parser")
    if cluster and cluster != cluster_id:
        raise SourceError("unexpected Slurm cluster")
    if not isinstance(rows, list) or len(rows) > MAX_ROWS[field] or any(not isinstance(row, dict) for row in rows):
        raise SourceError("invalid Slurm JSON records")
    # 26.05.6 emits this warning for a successful query against an empty queue.
    partial = any(not (field == "jobs" and not rows and warning == "Zero jobs to dump") for warning in warnings)
    return rows, partial


def _slurm_rows(output: str, field: str, cluster_id: str) -> tuple[list[dict], bool]:
    result = json.loads(output)
    if not isinstance(result, dict):
        raise SourceError("Slurm JSON reports errors")
    metadata = _object(result.get("meta"))
    warnings = result.get("warnings") or []
    return slurm_section(
        field, result.get(field), cluster_id, data_parser=_object(metadata.get("plugin")).get("data_parser"),
        cluster=_object(metadata.get("slurm")).get("cluster"), errors=result.get("errors"),
        # A warning list Slurm did not print as a list still counts as one warning.
        warnings=[_object(warning).get("description") for warning in warnings] if isinstance(warnings, list) else [None],
    )


def normalize_section(field: str, records: list[dict], config: SourceConfig,
                      budget: NameBudget | None = None) -> tuple[list[dict], dict]:
    """Normalize one core section; for jobs, also return the GRES device indices each job holds."""
    if field == "nodes":
        return normalize_nodes(records, config), {}
    if field == "jobs":
        return normalize_jobs(records, config, budget)
    return normalize_partitions(records), {}


def validate_rows(field: str, rows: list[dict]) -> list[dict]:
    if len(rows) > MAX_ROWS[field]:
        raise SourceError("normalized Slurm records exceed the limit")
    return [row.model_dump() for row in ROW_MODELS[field].validate_python(rows)]


def telemetry_state(samples: dict[str, list[dict]], nodes: list[dict], targets: Iterable[str],
                    required: Iterable[str]) -> str:
    """`error` without samples; `partial` when an expected node, a card or a required reading is missing."""
    if not samples:
        return "error"
    known = {node["name"]: node["total_gpus"] for node in nodes}
    required = tuple(required)
    incomplete = set(samples) != set(targets) or any(
        len(cards) != known.get(name) or any(any(card[key] is None for key in required) for card in cards)
        for name, cards in samples.items()
    )
    return "partial" if incomplete else "ok"


def claim_cards(places: dict[str, list[tuple[str, int]]]) -> dict[str, list[dict]]:
    """Keep each job's `(node, index)` cards that no other job also claims."""
    claimed = Counter(place for found in places.values() for place in found)
    return {
        job: [{"node": node, "index": index} for node, index in found if claimed[node, index] == 1]
        for job, found in places.items()
    }


def build_snapshot(
    cluster_id: str, collected_at: int, sources: dict[str, dict], rows: dict[str, list[dict]],
    samples: dict[str, list[dict]], locations: dict[str, list[dict]], *, jobs_complete: bool,
) -> tuple[Snapshot, bytes]:
    """Join normalized rows, card samples and placements into a bounded version-1 snapshot."""
    snapshot = Snapshot.model_validate({
        "version": 1, "cluster_id": cluster_id, "collected_at": collected_at,
        "sources": sources, "jobs_complete": jobs_complete and sources["jobs"]["state"] == "ok",
        "nodes": [{**node, "cards": samples.get(node["name"], [])} for node in rows["nodes"]],
        "jobs": [{**job, "assigned_cards": locations.get(job["id"], [])} for job in rows["jobs"]],
        "partitions": rows["partitions"], "finished": rows.get("accounting", []),
    })
    body = snapshot.model_dump_json().encode()
    if len(body) > MAX_SNAPSHOT_BYTES:
        raise SnapshotTooLarge("Slurm snapshot exceeded the size limit")
    return snapshot, body


def _telemetry_argv(node: ProbeNode, timeout_seconds: int) -> tuple[str, ...]:
    flags = (
        "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
        "-o", "CheckHostIP=yes", "-o", "ForwardAgent=no", "-o", "ForwardX11=no",
        "-o", "ClearAllForwardings=yes", "-o", "PermitLocalCommand=no", "-o", "ConnectionAttempts=1",
    )
    user = ("-l", node.user) if node.user else ()
    command = shlex.join((
        "bash", "-c", PROBE_SCRIPT, f"gpumon-{node.vendor}", f"{timeout_seconds}s", ADAPTERS[node.vendor].command,
    ))
    return ("ssh", *flags, *user, "--", node.host, command)


class SlurmSource:
    """Poll each Slurm source in one background loop and serialize for readers once."""

    def __init__(self, config: SourceConfig, *, command=run_command):
        self.config = config
        self.command = command
        self.body: bytes | None = None
        self.sources: dict[str, dict] = {}
        self._rows: dict[str, list[dict]] = {}
        self._last_accounting_poll = float("-inf")

    async def _slurm_query(self, field: str, env: dict[str, str]) -> tuple[list[dict], bool]:
        output = await self.command(
            SLURM_COMMANDS[field], timeout=self.config.command_timeout_seconds,
            limit=SLURM_OUTPUT_LIMIT, env=env,
        )
        return _slurm_rows(output, field, self.config.cluster_id)

    def _record(self, field: str, rows: list[dict], *, partial: bool = False, omitted: int = 0) -> None:
        self._rows[field] = validate_rows(field, rows)
        self.sources[field] = {"state": "partial" if partial else "ok", "at": int(time.time())}
        if omitted:
            self.sources[field]["omitted"] = omitted

    def _failed(self, field: str, error: Exception | None = None) -> None:
        self.sources[field] = {"state": "error", "at": self.sources.get(field, {}).get("at")}
        # A SourceError says what failed in fixed words; other errors may quote output, so only their type.
        reason = str(error) if isinstance(error, SourceError) else type(error).__name__ if error else "no readings"
        LOG.warning("Slurm %s collection failed (%s)", field, reason)

    async def _accounting(self, env: dict[str, str]) -> None:
        if not self.config.accounting_lookback_hours:
            self.sources["accounting"] = {"state": "disabled"}
            return
        now = time.monotonic()
        if now - self._last_accounting_poll < self.config.accounting_poll_seconds:
            return
        self._last_accounting_poll = now
        end = datetime.fromtimestamp(int(time.time()), timezone.utc)
        start = end - timedelta(hours=self.config.accounting_lookback_hours)
        args = (
            "sacct", "--local", "--allocations", "--allusers", "--duplicates", "--noheader", "--parsable2",
            "--starttime", start.replace(tzinfo=None).isoformat(), "--endtime", end.replace(tzinfo=None).isoformat(),
            f"--format={','.join(SACCT_FIELDS)}",
        )
        try:
            result = await self.command(args, timeout=self.config.command_timeout_seconds, limit=SLURM_OUTPUT_LIMIT, env=env)
            finished, omitted, card_rows = keep_finished(
                parse_sacct(result, gres_names=self.config.gres_names), MAX_ROWS["accounting"])
            self._record("accounting", finished, omitted=omitted)
            self.sources["accounting"].update(at=int(end.timestamp()), lookback_hours=self.config.accounting_lookback_hours)
            if omitted:
                self.sources["accounting"]["card_rows_omitted"] = card_rows
        except ValueError as exc:
            self._failed("accounting", exc)

    async def _telemetry(self, nodes: list[dict], env: dict[str, str]) -> dict[str, list[dict]]:
        enabled = self.config.telemetry_nodes
        if not enabled:
            self.sources["telemetry"] = {"state": "disabled"}
            return {}
        slots = asyncio.Semaphore(self.config.telemetry_concurrency)
        samples: dict[str, list[dict]] = {}

        async def sample(name: str, settings: ProbeNode) -> None:
            async with slots:
                try:
                    timeout = self.config.telemetry_timeout_seconds
                    output = await self.command(_telemetry_argv(settings, timeout), timeout=timeout,
                                                limit=TELEMETRY_OUTPUT_LIMIT, env=env)
                    cards = ADAPTERS[settings.vendor].parse(output, int(time.time()))
                except (ValueError, csv.Error):
                    return
                if cards:
                    samples[name] = cards

        known = {node["name"]: node["total_gpus"] for node in nodes}
        targets = {name for name, count in known.items() if count is None or count > 0}
        try:
            async with asyncio.timeout(self.config.poll_seconds):
                await asyncio.gather(*(sample(name, settings) for name, settings in enabled.items() if name in targets))
        except TimeoutError:
            pass  # Keep the samples completed before the round's deadline.

        if not samples:
            self._failed("telemetry")
            return samples
        state = telemetry_state(samples, nodes, targets, ("compute_pct", "memory_total_mib", "memory_used_mib"))
        self.sources["telemetry"] = {"state": state, "at": int(time.time())}
        return samples

    def _mapped_assignments(self, requested: dict, samples: dict[str, list[dict]]) -> dict[str, list[dict]]:
        card_index = {
            node: {card["uuid"].lower(): card["index"] for card in cards if card["uuid"]}
            for node, cards in samples.items()
        }
        places = {}
        for job, node_indices in requested.items():
            found = []
            for node, indices in node_indices.items():
                if node not in card_index:
                    continue
                settings = self.config.telemetry_nodes[node]
                for index in indices.get(ADAPTERS[settings.vendor].gres, ()):
                    live_index = card_index[node].get(settings.gres_uuids.get(index, "").lower())
                    if live_index is not None:
                        found.append((node, live_index))
            places[job] = found
        return claim_cards(places)

    async def poll(self) -> None:
        env = _command_env()
        assigned = {}
        samples = {}
        for section in SLURM_COMMANDS:
            if section == "jobs":
                # Read placement after telemetry so subsequently started jobs can be excluded by start time.
                samples = await self._telemetry(self._rows.get("nodes", []), env)
            try:
                records, partial = await self._slurm_query(section, env)
                rows, found = normalize_section(section, records, self.config)
                if section == "jobs":
                    assigned = found
                self._record(section, rows, partial=partial)
            except ValueError as exc:
                self._failed(section, exc)
        await self._accounting(env)
        if not all(section in self._rows for section in SLURM_COMMANDS):
            return
        locations = self._mapped_assignments(assigned, samples) if self.sources["jobs"]["state"] == "ok" and self.sources["nodes"]["state"] == "ok" else {}
        try:
            _, self.body = build_snapshot(
                self.config.cluster_id, int(time.time()), self.sources, self._rows, samples, locations,
                jobs_complete=self.config.jobs_complete,
            )
        except SnapshotTooLarge:
            LOG.warning("Slurm snapshot exceeded the size limit")
            # Keep the previous snapshot and its original timestamps.

    async def run(self) -> None:
        while True:
            try:
                await self.poll()
            except ValueError:
                LOG.warning("Slurm snapshot could not be published")
            await asyncio.sleep(self.config.poll_seconds)
