"""Normalize Slurm controller JSON, resource strings and hostlists without invoking a command."""
from __future__ import annotations

import json
import re
from collections.abc import Iterable
from typing import Protocol

from pydantic import TypeAdapter

from .accounting import TERMINAL_STATES
from .model import FinishedJob, Job, Node, Partition

PARSER = "v0.0.45"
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
SAFE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")
ROW_MODELS = {
    "nodes": TypeAdapter(list[Node]), "jobs": TypeAdapter(list[Job]),
    "partitions": TypeAdapter(list[Partition]), "accounting": TypeAdapter(list[FinishedJob]),
}


class NormalizationConfig(Protocol):
    gres_names: tuple[str, ...]
    group_feature_prefix: str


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


def normalize_nodes(records: list[dict], config: NormalizationConfig) -> list[dict]:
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
    records: list[dict], config: NormalizationConfig, budget: NameBudget | None = None,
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
            "requeue": record["requeue"] if isinstance(record.get("requeue"), bool) else None,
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


def normalize_section(field: str, records: list[dict], config: NormalizationConfig,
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
