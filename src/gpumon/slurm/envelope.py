"""Raw Slurm envelopes pushed from a cluster host, and their normalization into a snapshot.

A sender on the cluster keeps an allowlist of the raw `scontrol`, `squeue` and `sacct` fields and
may add a per-card digest. All parsing happens here, with the functions the source service uses.
"""
from __future__ import annotations

import csv
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .accounting import parse_sacct
from .config import ClusterSettings
from .model import ClusterID, Snapshot, Time
from .source import (
    MAX_CARDS_PER_NODE, MAX_NODES, MAX_ROWS, SLURM_COMMANDS, SLURM_OUTPUT_LIMIT, GresName, SourceConfig,
    NameBudget, SnapshotTooLarge, SourceError, _cards, _metric, build_snapshot, normalize_section, slurm_section, telemetry_state,
    validate_rows,
)

ENVELOPE_KIND = "gpumon-slurm-raw"
MAX_FUTURE_S = 150
# Clock skew allowed between the card digest and the queue query, which may run on different hosts.
ATTRIBUTION_SKEW_S = 5
Text = Annotated[str, Field(max_length=512)]
Reading = Annotated[float, Field(allow_inf_nan=False)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)


class _Timed(_Strict):
    at: Time | None = None
    ok: bool = False

    @model_validator(mode="after")
    def ok_needs_time(self):
        if self.ok and self.at is None:
            raise ValueError("a successful section needs its collection time")
        return self


class SlurmSection(_Timed):
    """One `scontrol`/`squeue` result: its metadata and allowlisted raw records."""

    data_parser: Annotated[str, Field(max_length=64)] | None = None
    cluster: Annotated[str, Field(max_length=128)] | None = None
    warnings: list[Text | None] = Field(default_factory=list, max_length=64)
    errors: int = Field(default=0, ge=0, le=1_000_000)
    rows: list[dict] | None = Field(default=None, max_length=max(MAX_ROWS.values()))


class AccountingSection(_Timed):
    text: Annotated[str, Field(max_length=SLURM_OUTPUT_LIMIT)] | None = None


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
        if section is None or section.rows is None:
            raise ValueError(f"Slurm {field} records are missing")
        try:
            records, partial = slurm_section(
                field, section.rows, cluster.id, data_parser=section.data_parser, cluster=section.cluster,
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
        sources[field] = {"state": "partial" if partial else "ok", "at": section.at} if section.ok else {
            "state": "error", "at": section.at}

    accounting = envelope.sections.accounting
    if accounting is None:
        sources["accounting"] = {"state": "disabled"}
    else:
        sources["accounting"] = {"state": "error", "at": accounting.at}
        if accounting.ok and accounting.text is not None:
            try:
                rows["accounting"] = validate_rows("accounting", parse_sacct(accounting.text, gres_names=config.gres_names))
                sources["accounting"]["state"] = "ok"
            except ValueError:
                pass

    sources["telemetry"], samples = _telemetry(envelope.telemetry, rows["nodes"], config, cluster.card_memory)
    locations = {}
    if sources["jobs"]["state"] == "ok" and sources["nodes"]["state"] == "ok" and samples:
        locations = _claimed_places(assigned, samples, envelope.telemetry.gres, envelope.sections.jobs.at)
    snapshot, _ = build_snapshot(cluster.id, envelope.collected_at, sources, rows, samples, locations,
                                 jobs_complete=config.jobs_complete)
    return snapshot
