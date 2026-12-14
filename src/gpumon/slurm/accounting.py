"""Slurm allocation accounting and GPU-hour aggregation."""

from collections import defaultdict
from collections.abc import Callable, Iterable
from datetime import UTC, datetime
import re
from typing import TypedDict


SACCT_FIELDS = (
    "JobID", "SLUID", "JobName", "User", "Account", "Partition", "QOS",
    "State", "Start", "End", "ElapsedRaw", "AllocTRES",
)
TERMINAL_STATES = frozenset({
    "BOOT_FAIL", "CANCELLED", "COMPLETED", "DEADLINE", "FAILED",
    "NODE_FAIL", "OUT_OF_MEMORY", "PREEMPTED", "REVOKED", "TIMEOUT",
})
_CLOSED_ATTEMPT_STATES = TERMINAL_STATES | {"REQUEUED", "RESIZING"}
_DISPLAY_ID = re.compile(r"[0-9]+(?:_[0-9]+)?(?:\+[0-9]+)?")
_UNAVAILABLE = frozenset({"", "Unknown", "None", "N/A"})


class FinishedJob(TypedDict):
    id: str
    allocation_id: str
    name: str | None
    user: str | None
    account: str | None
    partition: str | None
    qos: str | None
    state: str
    started_at: int | None
    ended_at: int
    elapsed_s: int
    allocated_gpus: int | None


def _utc_timestamp(value: str) -> int | None:
    if value in _UNAVAILABLE:
        return None
    return int(datetime.strptime(value, "%Y-%m-%dT%H:%M:%S").replace(tzinfo=UTC).timestamp())


def _allocated_gpus(value: str, gres_names: tuple[str, ...]) -> int | None:
    if value in _UNAVAILABLE:
        return None

    resources = {}
    for item in value.split(","):
        key, separator, count = item.partition("=")
        if not (key and separator and count) or key in resources:
            return None
        resources[key] = count

    total = 0
    for name in dict.fromkeys(gres_names):
        generic = f"gres/{name}"
        typed = f"{generic}:"
        if generic in resources:
            counts = [resources[generic]]
        else:
            counts = [count for key, count in resources.items() if key.startswith(typed)]
        if any(not (count.isascii() and count.isdecimal()) for count in counts):
            return None
        total += sum(int(count) for count in counts)
    return total


def parse_sacct(text: str, *, gres_names: tuple[str, ...] = ("gpu", "ppu")) -> list[FinishedJob]:
    """Parse allocation-only parsable2 output with standard timestamps in UTC.

    Only closed allocations are returned. The SLUID identifies each accounting
    allocation, including previous runs of the same Slurm job ID.
    """
    jobs: dict[str, FinishedJob] = {}
    for line_no, line in enumerate(text.split("\n"), start=1):
        if not line.strip():
            continue
        try:
            job_id, allocation_id, values = line.removesuffix("\r").split("|", 2)
            # JobName is user-supplied and may itself contain a pipe.
            name, user, account, partition, qos, state, start, end, elapsed, tres = values.rsplit("|", 9)
            state = state.split(maxsplit=1)[0].rstrip("+")
            if not _DISPLAY_ID.fullmatch(job_id) or state not in _CLOSED_ATTEMPT_STATES:
                continue
            ended_at = _utc_timestamp(end)
            if ended_at is None:
                continue
            started_at = _utc_timestamp(start)
            if state not in TERMINAL_STATES and started_at is None:
                continue
            if not allocation_id or not elapsed.isascii() or not elapsed.isdecimal():
                raise ValueError("Missing allocation identity or elapsed seconds")

            job: FinishedJob = {
                "id": job_id, "allocation_id": allocation_id, "name": name or None,
                "user": user or None, "account": account or None, "partition": partition or None,
                "qos": None if qos in _UNAVAILABLE else qos, "state": state,
                "started_at": started_at, "ended_at": ended_at, "elapsed_s": int(elapsed),
                "allocated_gpus": 0 if started_at is None and not tres else _allocated_gpus(tres, gres_names),
            }
            if allocation_id in jobs and jobs[allocation_id] != job:
                raise ValueError("Conflicting allocation records")
            jobs[allocation_id] = job
        except (IndexError, ValueError) as exc:
            raise ValueError(f"Invalid Slurm accounting row {line_no}") from exc
    return list(jobs.values())


def keep_finished(jobs: list[FinishedJob], limit: int) -> tuple[list[FinishedJob], int, int]:
    """Keep at most `limit` rows, those that may hold accelerators first, then the newest.

    Return the kept rows in their order, total omissions and possible accelerator omissions.
    Unknown card counts cannot certify complete coverage.
    """
    if len(jobs) <= limit:
        return jobs, 0, 0
    ranked = sorted(range(len(jobs)), key=lambda i: (jobs[i]["allocated_gpus"] != 0, jobs[i]["ended_at"], -i),
                    reverse=True)
    possible_cards = sum(jobs[i]["allocated_gpus"] != 0 for i in ranked[limit:])
    return [jobs[i] for i in sorted(ranked[:limit])], len(jobs) - limit, possible_cards


def _overlapping_attempts(jobs: Iterable[FinishedJob]) -> set[str]:
    by_id: dict[str, list[FinishedJob]] = defaultdict(list)
    for job in jobs:
        started = job["started_at"]
        if started is not None and started < job["ended_at"]:
            by_id[job["id"]].append(job)

    conflicts = set()
    for attempts in by_id.values():
        furthest_end, furthest_id = 0, ""
        for job in sorted(attempts, key=lambda attempt: attempt["started_at"]):
            allocation_id = job["allocation_id"]
            if job["started_at"] < furthest_end:
                conflicts.update((furthest_id, allocation_id))
            if job["ended_at"] > furthest_end:
                furthest_end, furthest_id = job["ended_at"], allocation_id
    return conflicts


def _hours(seconds_by_name: dict[str, int], idle_seconds: dict[str, int] | None) -> list[dict]:
    result = []
    for name, seconds in sorted(seconds_by_name.items(), key=lambda item: (-item[1], item[0])):
        row = {"name": name, "gpu_hours": seconds / 3600}
        if idle_seconds is not None:
            idle = idle_seconds.get(name, 0)
            row.update(idle_time_gpu_hours=idle / 3600, gpu_hours_excluding_idle_time=(seconds - idle) / 3600)
        result.append(row)
    return result


def usage_ranking(jobs: Iterable[FinishedJob], *, since: int, until: int,
                  service_for_qos: Callable[[str | None], str] | None = None) -> dict:
    """Rank accounted accelerator hours in the half-open interval [since, until)."""
    if until < since:
        raise ValueError("Invalid Slurm accounting time window")

    by_allocation: dict[str, FinishedJob] = {}
    conflicts = set()
    for job in jobs:
        allocation_id = job["allocation_id"]
        if allocation_id in by_allocation and by_allocation[allocation_id] != job:
            conflicts.add(allocation_id)
        by_allocation.setdefault(allocation_id, job)
    conflicts.update(_overlapping_attempts(by_allocation.values()))

    users: dict[str, int] = defaultdict(int)
    accounts: dict[str, int] = defaultdict(int)
    idle_users: dict[str, int] = defaultdict(int)
    idle_accounts: dict[str, int] = defaultdict(int)
    unknown_service = False
    omitted = 0
    for job in by_allocation.values():
        started, ended = job["started_at"], job["ended_at"]
        cards, elapsed = job["allocated_gpus"], job["elapsed_s"]
        if started is None or cards == 0:
            continue
        overlap = min(ended, until) - max(started, since)
        if overlap <= 0 or elapsed == 0:
            continue
        wall_time = ended - started
        if (job["allocation_id"] in conflicts or cards is None or not 0 < elapsed <= wall_time
                or (overlap < wall_time and elapsed != wall_time)):
            omitted += 1
            continue

        gpu_seconds = min(overlap, elapsed) * cards
        # Split only accepted, clipped allocations. Filtering earlier could hide a conflict
        # between two attempts of the same job that used different QoS.
        service = service_for_qos(job.get("qos")) if service_for_qos else None
        if service == "unknown":
            unknown_service = True
        if job["user"]:
            users[job["user"]] += gpu_seconds
            if service == "idle_time":
                idle_users[job["user"]] += gpu_seconds
        if job["account"]:
            accounts[job["account"]] += gpu_seconds
            if service == "idle_time":
                idle_accounts[job["account"]] += gpu_seconds
        if not job["user"] or not job["account"]:
            omitted += 1

    result = {"users": _hours(users, idle_users if service_for_qos else None),
              "accounts": _hours(accounts, idle_accounts if service_for_qos else None),
              "since": since, "until": until, "omitted": omitted}
    if service_for_qos:
        result["unknown_service"] = unknown_service
    return result
