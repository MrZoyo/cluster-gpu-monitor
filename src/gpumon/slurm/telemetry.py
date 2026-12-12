"""Device output adapters and card validation shared by pull and push collection."""
from __future__ import annotations

import csv
import math
import re
from collections import Counter
from collections.abc import Callable, Iterable, Iterator
from typing import Literal, NamedTuple

from .parsing import MAX_CARDS_PER_NODE, SourceError, _node_name, _text

Vendor = Literal["nvidia", "ppu"]
PCI_BUS = re.compile(r"(?:[\da-f]{4}|[\da-f]{8}):[\da-f]{2}:[\da-f]{2}\.[0-7]", re.IGNORECASE)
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
