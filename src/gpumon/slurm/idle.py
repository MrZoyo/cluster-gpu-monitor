"""Evaluate idle thresholds from successive observations of one allocation."""


def update_idle(
    previous: dict | None,
    *,
    started_at: int | None,
    ts: int,
    observed: bool | None,
    max_gap_s: int,
    evidence_at: int | None = None,
) -> dict:
    """Advance the status using tri-state observations for the same attempt.

    True means a mapped card is in use, False means every allocated card was
    observed idle, and None means coverage or attribution was incomplete.
    `evidence_at` is when the observation was sampled (default `ts`); the first
    valid observation of an attempt decides from it whether idleness counts
    from the start.
    """
    if max_gap_s <= 0:
        raise ValueError("The Slurm idle observation gap must be positive")
    if previous is not None and previous["_started_at"] != started_at:
        previous = None
    if previous is not None and ts <= previous["_last_ts"]:
        return dict(previous)

    if started_at is not None and ts < started_at:
        observed = None
    used_before = observed is True or (previous is not None and previous["_used_before"])
    # State stored before `_observed` was kept counts as observed, so it is never decided again.
    observed_before = previous is not None and previous.get("_observed", True)

    idle_since = None
    from_start = False
    seconds = None
    state = "unknown"
    if observed is True:
        state = "in_use"
        seconds = 0
    elif observed is False:
        idle_since = ts
        if not observed_before:
            evidence = ts if evidence_at is None else evidence_at
            from_start = started_at is not None and evidence - started_at <= max_gap_s
        elif previous["_idle_since"] is not None and ts - previous["_last_ts"] <= max_gap_s:
            idle_since = previous["_idle_since"]
            from_start = previous["_from_start"]

        seconds = ts - idle_since
        state = "observing"
        if used_before or from_start:
            warning_s, candidate_s = (3600, 7200) if used_before else (1800, 3600)
            if seconds >= candidate_s:
                state = "would_cancel"
            elif seconds >= warning_s:
                state = "warning"

    return {
        "state": state,
        "seconds": seconds,
        "_started_at": started_at,
        "_last_ts": ts,
        "_idle_since": idle_since,
        "_from_start": from_start,
        "_used_before": used_before,
        "_observed": observed_before or observed is not None,
    }
