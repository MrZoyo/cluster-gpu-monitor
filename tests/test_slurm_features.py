from datetime import UTC, datetime

import pytest

from gpumon.slurm.accounting import SACCT_FIELDS, parse_sacct, usage_ranking
from gpumon.slurm.idle import update_idle


def _row(**fields):
    values = dict(zip(SACCT_FIELDS, (
        "31_4", "s0001ABC123002", "train", "alice", "research", "general", "normal",
        "COMPLETED", "2026-11-30T00:00:00", "2026-11-30T01:00:00", "3600",
        "billing=8,cpu=8,gres/ppu=2,gres/ppu:a1=2,mem=4G,node=1",
    ), strict=True))
    values.update(fields)
    return "|".join(values[field] for field in SACCT_FIELDS)


def _ts(hour):
    return int(datetime(2026, 11, 30, hour, tzinfo=UTC).timestamp())


def test_sacct_parsable2_preserves_cpu_and_cancelled_jobs_without_start():
    completed = _row(JobName="train|resume 🌱")
    cpu_only = _row(JobID="32+1", SLUID="s0001ABC123003", AllocTRES="cpu=2,mem=4G,node=1,gres/gpumem=77")
    cancelled = _row(JobID="33", SLUID="s0001ABC123004", State="CANCELLED by 1020",
                     Start="None", ElapsedRaw="0", AllocTRES="")
    step = _row(JobID="31_4.batch")
    running = _row(JobID="34", State="RUNNING", End="Unknown")
    jobs = parse_sacct("\n".join((completed, completed, cpu_only, cancelled, step, running)))
    assert [job["id"] for job in jobs] == ["31_4", "32+1", "33"]
    assert jobs[0] == {
        "id": "31_4", "allocation_id": "s0001ABC123002", "name": "train|resume 🌱",
        "user": "alice", "account": "research", "partition": "general", "qos": "normal",
        "state": "COMPLETED", "started_at": _ts(0), "ended_at": _ts(1),
        "elapsed_s": 3600, "allocated_gpus": 2,
    }
    assert jobs[1]["allocated_gpus"] == 0
    assert jobs[2]["state"] == "CANCELLED" and jobs[2]["started_at"] is None
    assert jobs[2]["allocated_gpus"] == 0


@pytest.mark.parametrize(("tres", "expected"), [
    ("cpu=4,gres/gpu:a100=2,gres/gpu:h100=3,gres/ppu=1,gres/pputil=4", 6),
    ("cpu=4,gres/gpu=5,gres/gpu:a100=2,gres/gpumem=30G", 5),
    ("cpu=4,gres/ppu=2,gres/ppu=3", None),
    ("cpu=4,gres/gpu=Unknown", None),
    ("cpu=4,gres/ppux=8,gres/gpuutil=700", 0),
    ("", None),
])
def test_sacct_tres_counts_only_configured_physical_accelerators(tres, expected):
    assert parse_sacct(_row(AllocTRES=tres))[0]["allocated_gpus"] == expected


def test_sacct_tres_supports_an_explicit_gres_allowlist():
    jobs = parse_sacct(_row(AllocTRES="cpu=4,gres/gpu=1,gres/custom=2"), gres_names=("custom",))
    assert jobs[0]["allocated_gpus"] == 2


def test_sacct_rejects_conflicting_allocation_identity():
    with pytest.raises(ValueError, match="accounting row 2"):
        parse_sacct(_row() + "\n" + _row(AllocTRES="cpu=2,gres/ppu=1"))


def test_ranking_clips_wall_time_and_deduplicates_distinct_requeue_attempts():
    previous = _row(State="PREEMPTED", Start="2026-11-30T00:00:00", End="2026-11-30T01:00:00")
    resumed = _row(SLUID="s0001ABC123003", Start="2026-11-30T01:00:00", End="2026-11-30T03:00:00",
                   ElapsedRaw="7200")
    other = _row(JobID="34", SLUID="s0001ABC123004", User="robin", Account="general",
                 AllocTRES="cpu=8,gres/gpu=3")
    jobs = parse_sacct("\n".join((previous, resumed, other)))
    ranking = usage_ranking(jobs + jobs, since=_ts(0) + 1800, until=_ts(2))
    assert ranking == {
        "users": [{"name": "alice", "gpu_hours": 3.0}, {"name": "robin", "gpu_hours": 1.5}],
        "accounts": [{"name": "research", "gpu_hours": 3.0}, {"name": "general", "gpu_hours": 1.5}],
        "since": _ts(0) + 1800, "until": _ts(2), "omitted": 0,
    }


def test_ranking_uses_recorded_active_elapsed_only_when_suspend_overlap_is_known():
    suspended = parse_sacct(_row(ElapsedRaw="1800"))
    full_window = usage_ranking(suspended, since=_ts(0), until=_ts(1))
    assert full_window["users"] == [{"name": "alice", "gpu_hours": 1.0}]
    assert full_window["omitted"] == 0

    partial_window = usage_ranking(suspended, since=_ts(0) + 1800, until=_ts(1))
    assert partial_window["users"] == []
    assert partial_window["omitted"] == 1


def test_ranking_excludes_conflicting_overlapping_attempts():
    jobs = parse_sacct(_row() + "\n" + _row(SLUID="s0001ABC123003", State="RESIZING"))
    assert len(jobs) == 2
    ranking = usage_ranking(jobs, since=_ts(0), until=_ts(1))
    assert ranking["users"] == []
    assert ranking["omitted"] == 2


def _idle(previous, ts, observed=False, started_at=100):
    return update_idle(previous, started_at=started_at, ts=ts, observed=observed, max_gap_s=60)


def test_never_used_alerts_require_continuous_complete_samples_from_startup():
    state = _idle(None, 110)
    assert (state["state"], state["seconds"]) == ("observing", 0)
    for ts in range(170, 1910, 60):
        state = _idle(state, ts)
    state = _idle(state, 1909)
    assert (state["state"], state["seconds"]) == ("observing", 1799)
    state = _idle(state, 1910)
    assert (state["state"], state["seconds"]) == ("warning", 1800)
    for ts in range(1970, 3711, 60):
        state = _idle(state, ts)
    assert (state["state"], state["seconds"]) == ("would_cancel", 3600)
    assert _idle(state, 3710) == state


@pytest.mark.parametrize("unknown_sample", [False, True])
def test_never_used_alerts_cannot_reconstruct_unobserved_history(unknown_sample):
    state = _idle(None, 100)
    if unknown_sample:
        state = _idle(state, 130, None)
        assert (state["state"], state["seconds"]) == ("unknown", None)
    state = _idle(state, 161)
    assert (state["state"], state["seconds"]) == ("observing", 0)
    for ts in range(221, 7422, 60):
        state = _idle(state, ts)
    assert (state["state"], state["seconds"]) == ("observing", 7260)


def test_current_attempt_use_resets_idle_and_changes_both_thresholds():
    state = _idle(None, 4000, True)
    assert (state["state"], state["seconds"]) == ("in_use", 0)
    state = _idle(state, 4060)
    for ts in range(4120, 7661, 60):
        state = _idle(state, ts)
    assert (state["state"], state["seconds"]) == ("warning", 3600)
    for ts in range(7720, 11261, 60):
        state = _idle(state, ts)
    assert (state["state"], state["seconds"]) == ("would_cancel", 7200)

    state = _idle(state, 11320, None)
    assert (state["state"], state["seconds"]) == ("unknown", None)
    state = _idle(state, 11380)
    assert (state["state"], state["seconds"]) == ("observing", 0)
    state = _idle(state, 11440, True)
    assert (state["state"], state["seconds"]) == ("in_use", 0)
    state = _idle(state, 11500, started_at=11450)
    assert (state["state"], state["seconds"]) == ("observing", 0)


def test_the_first_valid_observation_decides_from_start_by_its_sample_time():
    unknown = update_idle(None, started_at=100, ts=150, observed=None, max_gap_s=60)
    assert unknown["state"] == "unknown" and unknown["_observed"] is False
    # Observed at 300 from a sample taken at 140: within the gap of the start, so the short branch applies.
    first = update_idle(unknown, started_at=100, ts=300, observed=False, max_gap_s=60, evidence_at=140)
    assert first["_from_start"] is True and first["_observed"] is True
    late = update_idle(unknown, started_at=100, ts=300, observed=False, max_gap_s=60, evidence_at=200)
    assert late["_from_start"] is False
    # Without a sample time the observation dates from the snapshot, as before.
    assert update_idle(None, started_at=100, ts=150, observed=False, max_gap_s=60)["_from_start"] is True
    assert update_idle(None, started_at=100, ts=170, observed=False, max_gap_s=60)["_from_start"] is False


def test_state_stored_before_observations_were_recorded_is_not_decided_again():
    legacy = {"state": "unknown", "seconds": None, "_started_at": 100, "_last_ts": 150, "_idle_since": None,
              "_from_start": False, "_used_before": False}
    assert update_idle(legacy, started_at=100, ts=200, observed=False, max_gap_s=60, evidence_at=140)["_from_start"] is False
