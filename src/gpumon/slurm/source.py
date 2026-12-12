"""Read-only controller-side collection for Slurm 26.05 (data_parser/v0.0.45)."""

from __future__ import annotations

import asyncio
import csv
import logging
import os
import shlex
import signal
import time
from contextlib import suppress
from datetime import datetime, timedelta, timezone
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator

from .accounting import SACCT_FIELDS, keep_finished, parse_sacct
from .model import MAX_SNAPSHOT_BYTES, ClusterID, GresName, Snapshot
from .parsing import (
    MAX_CARDS_PER_NODE, MAX_NODES, MAX_ROWS, PARSER, SnapshotTooLarge, SourceError,
    _slurm_rows, normalize_section, validate_rows,
)
from .telemetry import ADAPTERS, Vendor, claim_cards, telemetry_state

# Keep existing source imports available to external callers and deployment tools.
from .accounting import TERMINAL_STATES as TERMINAL_STATES
from .model import FinishedJob as FinishedJob, Job as Job, Node as Node, Partition as Partition
from .parsing import (
    MAX_FIELD_CHARS as MAX_FIELD_CHARS, MAX_JOB_CARDS as MAX_JOB_CARDS,
    MAX_JOB_NODE_NAMES as MAX_JOB_NODE_NAMES, MEMORY_UNITS as MEMORY_UNITS, NameBudget as NameBudget,
    ROW_MODELS as ROW_MODELS, SAFE_NAME as SAFE_NAME, normalize_jobs as normalize_jobs,
    normalize_nodes as normalize_nodes, normalize_partitions as normalize_partitions, slurm_section as slurm_section,
)
from .telemetry import (
    NVIDIA_COMMAND as NVIDIA_COMMAND, PCI_BUS as PCI_BUS, PPU_COMMAND as PPU_COMMAND, PPU_SEPARATOR as PPU_SEPARATOR,
    Adapter as Adapter, parse_nvidia_sample as parse_nvidia_sample, parse_ppu_sample as parse_ppu_sample,
)

SLURM_OUTPUT_LIMIT = 16 * 1024 * 1024
TELEMETRY_OUTPUT_LIMIT = 128 * 1024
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
SAFE_NODE = Annotated[str, StringConstraints(pattern=r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$")]
SLURM_QUERY = ("--all", "--local", f"--json={PARSER}")
SLURM_COMMANDS = {
    "nodes": ("scontrol", *SLURM_QUERY, "show", "nodes"),
    "partitions": ("scontrol", *SLURM_QUERY, "show", "partitions"),
    "jobs": ("squeue", *SLURM_QUERY, "--states=all"),
}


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
