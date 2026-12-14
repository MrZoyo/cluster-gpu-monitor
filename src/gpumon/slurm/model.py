"""Versioned, allowlisted snapshot contract shared by the two services."""
from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, Field, StringConstraints, model_serializer, model_validator

MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024

GresName = Annotated[str, StringConstraints(pattern=r"^[a-z][a-z0-9_]{0,31}$")]
ClusterID = Annotated[str, Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$")]
Identifier = Annotated[str, Field(min_length=1, max_length=160, pattern=r"^[^/\x00-\x1f\x7f]+$")]
Label = Annotated[str, Field(max_length=512)]
Count = Annotated[int, Field(ge=0, le=10_000_000)]
# Host memory in MiB; a job spanning many large nodes passes the count limit.
Memory = Annotated[int, Field(ge=0, le=2**40)]
Time = Annotated[int, Field(gt=0, le=2**53 - 1)]
Metric = Annotated[float, Field(ge=0, le=10_000_000, allow_inf_nan=False)]
Percent = Annotated[float, Field(ge=0, le=100, allow_inf_nan=False)]


class Source(BaseModel):
    state: Literal["ok", "partial", "error", "disabled"]
    at: Time | None = None
    # Records a push sender left out to stay within its row limit; a pulled snapshot has none.
    omitted: Count | None = None
    # With records left out, the jobs source's true running and pending totals, counted by the sender.
    running: Count | None = None
    pending: Count | None = None
    # Optional on older collectors. An accounting query ends at "at", even when cached.
    lookback_hours: int | None = Field(default=None, ge=1, le=48)
    card_rows_omitted: Count | None = None

    @model_serializer(mode="wrap")
    def _without_unset_counts(self, handler):
        data = handler(self)
        for key in ("omitted", "running", "pending", "lookback_hours", "card_rows_omitted"):
            if data.get(key) is None:
                data.pop(key, None)
        return data


class Card(BaseModel):
    index: Annotated[int, Field(ge=0, le=1023)]
    uuid: Identifier | None = None
    model: Label | None = None
    compute_pct: Percent | None = None
    memory_used_mib: Metric | None = None
    memory_total_mib: Metric | None = None
    sampled_at: Time | None = None


class Node(BaseModel):
    name: Identifier
    group: Label | None = None
    state: Label
    reason: Label | None = None
    partitions: list[Identifier] = Field(default_factory=list, max_length=128)
    total_gpus: Count | None = None
    allocated_gpus: Count | None = None
    total_cpus: Count | None = None
    allocated_cpus: Count | None = None
    total_memory_mib: Memory | None = None
    allocated_memory_mib: Memory | None = None
    cards: list[Card] = Field(default_factory=list, max_length=1024)


class Placement(BaseModel):
    node: Identifier
    index: Annotated[int, Field(ge=0, le=1023)]


class Job(BaseModel):
    id: Identifier
    name: Label | None = None
    user: Label | None = None
    account: Label | None = None
    partition: Label | None = None
    qos: Label | None = None
    requeue: bool | None = Field(default=None, strict=True)
    state: Label
    reason: Label | None = None
    requested_gpus: Count | None = None
    allocated_gpus: Count | None = None
    requested_cpus: Count | None = None
    allocated_cpus: Count | None = None
    requested_memory_mib: Memory | None = None
    allocated_memory_mib: Memory | None = None
    nodes: list[Identifier] = Field(default_factory=list, max_length=1024)
    submitted_at: Time | None = None
    started_at: Time | None = None
    assigned_cards: list[Placement] = Field(default_factory=list, max_length=2048)


class Partition(BaseModel):
    name: Identifier
    state: Label | None = None
    nodes: list[Identifier] = Field(default_factory=list, max_length=1024)


class FinishedJob(BaseModel):
    id: Identifier
    allocation_id: Identifier
    name: Label | None = None
    user: Label | None = None
    account: Label | None = None
    partition: Label | None = None
    qos: Label | None = None
    state: Label
    started_at: Time | None = None
    ended_at: Time
    elapsed_s: Count
    allocated_gpus: Count | None = None

    @model_validator(mode="after")
    def valid_interval(self):
        if self.started_at is not None and self.ended_at - self.started_at < self.elapsed_s:
            raise ValueError("elapsed time exceeds the allocation interval")
        return self


class Snapshot(BaseModel):
    version: Literal[1]
    cluster_id: ClusterID
    collected_at: Time
    sources: dict[Literal["nodes", "jobs", "partitions", "telemetry", "accounting"], Source]
    jobs_complete: bool = False
    nodes: list[Node] = Field(default_factory=list, max_length=1024)
    jobs: list[Job] = Field(default_factory=list, max_length=5000)
    partitions: list[Partition] = Field(default_factory=list, max_length=128)
    finished: list[FinishedJob] = Field(default_factory=list, max_length=5000)

    @model_validator(mode="after")
    def consistent_identifiers(self):
        for rows, key in ((self.nodes, "name"), (self.jobs, "id"), (self.partitions, "name")):
            if len({getattr(row, key) for row in rows}) != len(rows):
                raise ValueError("duplicate Slurm record identifier")
        for node in self.nodes:
            if len({card.index for card in node.cards}) != len(node.cards):
                raise ValueError("duplicate card index on a Slurm node")
        return self
