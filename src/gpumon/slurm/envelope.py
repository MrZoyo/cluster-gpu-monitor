"""Raw Slurm envelopes pushed from a cluster host, and their normalization into a snapshot.

A sender on the cluster keeps an allowlist of the raw `scontrol`, `squeue` and `sacct` fields and
may add a per-card digest. All parsing happens here, with the functions the source service uses.
"""
from __future__ import annotations

import csv
import re
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .accounting import keep_finished, parse_sacct
from .config import ClusterSettings
from .model import ClusterID, GresName, Snapshot, Time
from .parsing import (
    MAX_CARDS_PER_NODE, MAX_JOB_NODE_NAMES, MAX_NODES, MAX_ROWS, NameBudget, SnapshotTooLarge,
    SourceError, normalize_section, slurm_section, validate_rows,
)
from .source import SLURM_COMMANDS, SLURM_OUTPUT_LIMIT, SourceConfig, build_snapshot
from .telemetry import _cards, _metric, telemetry_state

ENVELOPE_KIND = "gpumon-slurm-raw"
MAX_FUTURE_S = 150
# Clock skew allowed between the card digest and the queue query, which may run on different hosts.
ATTRIBUTION_SKEW_S = 5
# Cards in one digest: 1024 nodes of 16. The sender sends a larger digest as failed.
MAX_TELEMETRY_CARDS = 16_384
# What the largest legitimate envelope can hold, counted outside strings before any JSON parsing,
# from the fields the sender keeps. Containers: a node record with 3 lists and 4 count objects (8),
# a job record with 3 lists, 2 resource objects and 12 count objects (18), a partition record (4),
# a list per telemetry node and an object per card, and the frame. Separators: per node up to 128
# keys and list items (20 for keys, the rest for partitions, features and states), per job 96 (53 for
# keys, the rest for states and sizes) plus one gres_detail entry per job node name, per partition
# 16, per card 7, per telemetry node 1, and the frame with its warnings.
MAX_JSON_CONTAINERS = (8 * MAX_ROWS["nodes"] + 18 * MAX_ROWS["jobs"] + 4 * MAX_ROWS["partitions"]
                       + MAX_NODES + MAX_TELEMETRY_CARDS + 64)
MAX_JSON_SEPARATORS = (128 * MAX_ROWS["nodes"] + 96 * MAX_ROWS["jobs"] + MAX_JOB_NODE_NAMES
                       + 16 * MAX_ROWS["partitions"] + 7 * MAX_TELEMETRY_CARDS + MAX_NODES + 512)
# In valid JSON every string is a key or a value, so there are at most two per separator or container.
MAX_JSON_STRINGS = 2 * (MAX_JSON_CONTAINERS + MAX_JSON_SEPARATORS) + 2
# A JSON string, ended by its closing quote or by the end of the input. Possessive, so the scan keeps
# no state per character and never backtracks.
JSON_STRING = re.compile(rb'"[^"\\]*+(?:\\.[^"\\]*+)*+(?:"|\\?\Z)')
Text = Annotated[str, Field(max_length=512)]
Reading = Annotated[float, Field(allow_inf_nan=False)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class _Timed(_Strict):
    at: Time | None = None
    ok: bool = False
    # Records the sender left out to stay within its row limit.
    omitted: int = Field(default=0, ge=0, le=10_000_000)

    @model_validator(mode="after")
    def ok_needs_time(self):
        if self.ok and self.at is None:
            raise ValueError("a successful section needs its collection time")
        return self


class SlurmSection(_Timed):
    """One `scontrol`/`squeue` result: its metadata and allowlisted raw records."""

    # With records left out, the queue's true totals; GPU Monitor counts the rest from the records.
    running_total: int | None = Field(default=None, ge=0, le=10_000_000)
    pending_total: int | None = Field(default=None, ge=0, le=10_000_000)

    data_parser: Annotated[str, Field(max_length=64)] | None = None
    cluster: Annotated[str, Field(max_length=128)] | None = None
    warnings: list[Text | None] = Field(default_factory=list, max_length=64)
    errors: int = Field(default=0, ge=0, le=1_000_000)
    rows: list[dict] | None = Field(default=None, max_length=max(MAX_ROWS.values()))


class AccountingSection(_Timed):
    text: Annotated[str, Field(max_length=SLURM_OUTPUT_LIMIT)] | None = None
    lookback_hours: int | None = Field(default=None, ge=1, le=48)
    card_rows_omitted: int | None = Field(default=None, ge=0, le=10_000_000)

    @model_validator(mode="after")
    def valid_omissions(self):
        if self.card_rows_omitted is not None and self.card_rows_omitted > self.omitted:
            raise ValueError("card row omissions exceed accounting omissions")
        return self


class Sections(_Strict):
    nodes: SlurmSection | None = None
    partitions: SlurmSection | None = None
    jobs: SlurmSection | None = None
    accounting: AccountingSection | None = None


class TelemetryCard(_Strict):
    index: int = Field(ge=0, lt=MAX_CARDS_PER_NODE)
    uuid: Annotated[str, Field(max_length=160)] | None = None
    model: Text | None = None
    compute_pct: Reading | None = None
    memory_used_mib: Reading | None = None
    memory_total_mib: Reading | None = None
    sampled_at: Time | None = None


class Telemetry(_Timed):
    """Per-card readings whose `index` is the Slurm device index of the GRES named in `gres`."""

    gres: GresName | None = None
    nodes: dict[Annotated[str, Field(max_length=128)], list[TelemetryCard]] = Field(
        default_factory=dict, max_length=MAX_NODES)

    @model_validator(mode="after")
    def bounded_nodes(self):
        if any(len(cards) > MAX_CARDS_PER_NODE for cards in self.nodes.values()):
            raise ValueError("too many cards on one node")
        if sum(len(cards) for cards in self.nodes.values()) > MAX_TELEMETRY_CARDS:
            raise ValueError("too many cards in the digest")
        if self.ok and self.gres is None:
            raise ValueError("successful telemetry names its GRES")
        return self


class Envelope(_Strict):
    kind: Literal["gpumon-slurm-raw"]
    version: Literal[1]
    cluster_id: ClusterID
    collected_at: Time
    sections: Sections
    telemetry: Telemetry | None = None


def parse_envelope(data: bytes) -> Envelope:
    """Validate an envelope's JSON after refusing, unparsed, a structure no cluster needs.

    Raises SnapshotTooLarge for such a structure and ValueError for an invalid envelope.
    """
    if not _structure_fits(data):
        raise SnapshotTooLarge("Slurm envelope structure exceeds what a cluster needs")
    return Envelope.model_validate_json(data)


def _structure_fits(data: bytes) -> bool:
    containers = data.count(b"[") + data.count(b"{")
    separators = data.count(b",")
    if containers <= MAX_JSON_CONTAINERS and separators <= MAX_JSON_SEPARATORS:
        return True  # These counts include string contents, so they bound the structure from above.
    containers = separators = strings = end = 0
    for match in JSON_STRING.finditer(data):
        start = match.start()
        containers += data.count(b"[", end, start) + data.count(b"{", end, start)
        separators += data.count(b",", end, start)
        strings += 1
        end = match.end()
        if containers > MAX_JSON_CONTAINERS or separators > MAX_JSON_SEPARATORS or strings > MAX_JSON_STRINGS:
            return False
    containers += data.count(b"[", end) + data.count(b"{", end)
    separators += data.count(b",", end)
    return containers <= MAX_JSON_CONTAINERS and separators <= MAX_JSON_SEPARATORS


def source_config(cluster: ClusterSettings) -> SourceConfig:
    """The normalization settings of an inbox cluster, in the shape the source service uses."""
    return SourceConfig(cluster_id=cluster.id, gres_names=cluster.gres_names,
                        group_feature_prefix=cluster.group_feature_prefix, jobs_complete=cluster.jobs_complete)


def _reading(value: float | None) -> str:
    # `_cards` reads the text columns of a card query; it maps "N/A" and out-of-range values to unknown.
    return "N/A" if value is None else repr(float(value))


def _node_cards(cards: list[TelemetryCard]) -> list[dict]:
    """Validate one node's cards with the source service's rules, keeping each card's own sample time."""
    rows = [(str(card.index), card.uuid or "N/A", card.model or "", _reading(card.memory_used_mib),
             _reading(card.memory_total_mib), _metric(_reading(card.compute_pct), "%", 100))
            for card in cards]
    sampled = {card.index: card.sampled_at for card in cards}
    return [{**card, "sampled_at": sampled[card["index"]]} for card in _cards(rows, "telemetry", 0)]


def _telemetry(telemetry: Telemetry | None, nodes: list[dict], config: SourceConfig,
               card_memory: bool) -> tuple[dict, dict[str, list[dict]]]:
    if telemetry is None:
        return {"state": "disabled"}, {}
    failed = {"state": "error", "at": telemetry.at}
    if not telemetry.ok or telemetry.gres not in config.gres_names:
        return failed, {}
    known = {node["name"]: node["total_gpus"] for node in nodes}
    samples = {}
    for name, cards in telemetry.nodes.items():
        if name not in known:
            continue
        try:
            parsed = _node_cards(cards)
        except (SourceError, csv.Error):
            continue  # Like an unreadable probe, the node counts as missing.
        if parsed:
            samples[name] = parsed
    if not samples:
        return failed, {}
    targets = {name for name, count in known.items() if count is None or count > 0}
    required = ("compute_pct", "memory_used_mib", "memory_total_mib") if card_memory else ("compute_pct",)
    state = telemetry_state(samples, nodes, targets, required)
    if state == "ok" and set(telemetry.nodes) - set(known):
        state = "partial"  # Readings for a node Slurm does not list cannot be placed.
    return {"state": state, "at": telemetry.at}, samples


def _claimed_places(requested: dict, samples: dict[str, list[dict]], gres: str, jobs_at: int) -> dict[str, list[dict]]:
    """Each job's sampled cards that no other claim names, as `claim_cards` keeps them.

    Ownership is kept per sampled card, so memory follows the cards read, not the claims made.
    """
    # The telemetry index is the Slurm device index, so a job's GRES indices name the cards directly.
    # A reading taken after the queue query may already belong to a job the queue does not show yet.
    present = {node: {card["index"] for card in cards
                      if card["sampled_at"] is None or card["sampled_at"] <= jobs_at + ATTRIBUTION_SKEW_S}
               for node, cards in samples.items()}
    owners: dict[tuple[str, int], str | None] = {}
    for job, node_indices in requested.items():
        for node, by_name in node_indices.items():
            for index in by_name.get(gres, ()) if node in present else ():
                if index in present[node]:
                    owners[node, index] = None if (node, index) in owners else job  # None: claimed twice
    locations: dict[str, list[dict]] = {job: [] for job in requested}
    # A job's first claims come in its own order, so each job's cards keep the order it listed them.
    for (node, index), job in owners.items():
        if job is not None:
            locations[job].append({"node": node, "index": index})
    return locations


def normalize(envelope: Envelope, cluster: ClusterSettings, now: int) -> Snapshot:
    """Build the snapshot the source service would have built from the same raw outputs.

    Raises ValueError when the envelope belongs elsewhere, lies in the future, or lacks usable
    node, job or partition records. SnapshotTooLarge (a ValueError) means the result is too big, or
    the job hostlists name more nodes than the expansion budget; the latter stops before any output.
    """
    if envelope.cluster_id != cluster.id:
        raise ValueError("unexpected Slurm cluster")
    if envelope.collected_at > now + MAX_FUTURE_S:
        raise ValueError("Slurm envelope time lies in the future")
    config = source_config(cluster)
    sources: dict[str, dict] = {}
    rows: dict[str, list[dict]] = {}
    assigned: dict = {}
    for field in SLURM_COMMANDS:
        section = getattr(envelope.sections, field)
        if section is None or (section.rows is None and section.ok):
            raise ValueError(f"Slurm {field} records are missing")
        try:
            records, partial = slurm_section(
                field, section.rows or [], cluster.id, data_parser=section.data_parser, cluster=section.cluster,
                errors=section.errors, warnings=section.warnings)
            normalized, found = normalize_section(field, records, config, NameBudget())
            rows[field] = validate_rows(field, normalized)
        except SnapshotTooLarge:
            raise
        except ValueError:
            raise ValueError(f"unusable Slurm {field} records") from None
        if field == "jobs":
            assigned = found
        # Records a sender marked failed are its last good ones, as the source service keeps them.
        # A failed section without records, such as a queue holding more device jobs than the sender
        # may send, leaves that part empty and marked failed.
        sources[field] = {"state": "partial" if partial else "ok", "at": section.at} if section.ok else {
            "state": "error", "at": section.at}
        if section.omitted:
            sources[field]["omitted"] = section.omitted
            if field == "jobs" and section.running_total is not None and section.pending_total is not None:
                sources[field].update(running=section.running_total, pending=section.pending_total)

    accounting = envelope.sections.accounting
    if accounting is None:
        sources["accounting"] = {"state": "disabled"}
    else:
        sources["accounting"] = {"state": "error", "at": accounting.at}
        if accounting.ok and accounting.text is not None:
            try:
                finished, left_out, card_rows = keep_finished(
                    parse_sacct(accounting.text, gres_names=config.gres_names), MAX_ROWS["accounting"])
                rows["accounting"] = validate_rows("accounting", finished)
                sources["accounting"].update(state="ok", lookback_hours=accounting.lookback_hours)
                if accounting.omitted + left_out:
                    sources["accounting"]["omitted"] = accounting.omitted + left_out
                    # The count from a legacy sender may include both CPU and accelerator records.
                    if not accounting.omitted or accounting.card_rows_omitted is not None:
                        sources["accounting"]["card_rows_omitted"] = (accounting.card_rows_omitted or 0) + card_rows
            except ValueError:
                pass

    sources["telemetry"], samples = _telemetry(envelope.telemetry, rows["nodes"], config, cluster.card_memory)
    locations = {}
    if sources["jobs"]["state"] == "ok" and sources["nodes"]["state"] == "ok" and samples:
        locations = _claimed_places(assigned, samples, envelope.telemetry.gres, envelope.sections.jobs.at)
    snapshot, _ = build_snapshot(cluster.id, envelope.collected_at, sources, rows, samples, locations,
                                 jobs_complete=config.jobs_complete)
    return snapshot
