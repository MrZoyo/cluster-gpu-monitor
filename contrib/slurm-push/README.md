# Slurm push sender

`gpumon_slurm_push.py` sends a cluster's Slurm state to GPU Monitor when the Monitor cannot reach
into the cluster and the cluster cannot run the source service. It is one file, uses only the
Python standard library, and runs on Python 3.6 and later. It parses nothing: it keeps an
allowlist of raw fields and GPU Monitor normalizes them. See [push mode](../../docs/SLURM.en.md#push-mode).

The jobs allowlist includes `qos` and the boolean `requeue` from the existing `squeue` query.
Older senders omit the requeue setting. Configure the idle-time QoS names on Monitor as
described in [Idle-time allocation and automatic requeue](../../docs/SLURM.en.md#idle-time-allocation-and-automatic-requeue).

## Steps

`collect` runs the same read-only queries as the source service (`scontrol show nodes`,
`scontrol show partitions`, `squeue --states=all`, all with `--json=v0.0.45`, and an optional
bounded `sacct`), each with a timeout and an output cap and a scrubbed environment. It keeps only
the fields GPU Monitor reads; command lines, working directories, scripts, environment and output
paths are dropped. `squeue` and `sacct` may print up to 256 MiB (a queue at MaxJobCount 10,000 is
about 80 MiB); their output goes to a temporary file beside the sections file and is read one record
at a time, so memory does not grow with the queue. A count or time keeps only `set`, `infinite` and `number`, an object or list
found inside a kept field is sent empty, and every warning text except Slurm's `Zero jobs to dump`
is sent as `null`, so only the number of warnings goes out. A string longer than 16,384 characters,
which GPU Monitor would not read, is sent as an empty object. It writes the result atomically with mode 0640. A query that fails, including
one that exits 0 but whose JSON lists errors, keeps its last good records and their time, marked
failed, and `collect` exits non-zero.

A queue longer than `max_job_rows` (default 5000, GPU Monitor's limit; lower it to bound the
Monitor's work) does not fail. Records GPU Monitor skips anyway (finished states that are not also
COMPLETING) are dropped first. Then the records are kept in this order, lower job ID first within each
class: every job that is not pending and holds devices (lists GRES details or allocated GRES; any
GRES counts), pending jobs asking for GRES, other jobs that are not pending, other pending jobs. The
section says how many records were left out (`omitted`) and, since the rows no longer show them, the
whole queue's running and pending totals (`running_total`, `pending_total`). Every job holding devices is always sent,
so card attribution and idle tracking stay complete; only when those jobs alone exceed
`max_job_rows` is the jobs section sent as failed, with a message naming both numbers.

```sh
python3 gpumon_slurm_push.py collect --config push.json --output /var/lib/gpumon-slurm-push/sections.json
```

`send` builds the envelope, gzips it, signs it with the shared secret and posts it. Sites behind a
CDN may reject Python's default client name, so the sender names itself (`User-Agent:
gpumon-slurm-push/1`); a refusal names the answering server when it gives one (`GPU Monitor answered
403 (server: …)`). TLS is
verified, redirects and ambient proxies are not followed, and any failure exits non-zero. A
section older than `max_section_age_seconds` (accounting: plus `accounting_interval_seconds`) is
sent marked failed. Before sending, `send` checks the envelope against GPU Monitor's limits, mirrored
in the script: 8 MiB of JSON, 2 MiB compressed, the number of JSON values, and an upper bound of the
snapshot the Monitor builds from it (8 MiB). If it is over, it leaves out more job records, lowest
rank first and never one holding devices, adds them to `omitted` and says so on standard error. Every section read from the sections file passes the allowlist and the warning
filter again first, so a file written by an older version or edited by hand sends nothing more.

```sh
python3 gpumon_slurm_push.py send --config push.json --sections /var/lib/gpumon-slurm-push/sections.json \
    [--telemetry telemetry.json] [--dry-run [--output envelope.json]]
```

`collect --from-dir DIR` reads saved `nodes.json`, `partitions.json`, `jobs.json` and an optional
`sacct.txt` instead of running commands, and `send --dry-run` writes the envelope instead of
posting it. Together they let you check a cluster's output offline.

## Configuration

Copy [push.example.json](push.example.json). `url` is the Monitor's `/ingest/slurm/<cluster_id>`
address behind its reverse proxy; `https://` is required except on loopback. `secret_file` is an
absolute path to a regular file of at least 32 bytes with no group or other access, holding the
same value as the Monitor's `secret_env` variable (for example `openssl rand -hex 32`). `ca_file`
names a private CA bundle if needed. `accounting_lookback_hours = 0` leaves accounting off;
otherwise `sacct` runs at most once per `accounting_interval_seconds`, counted from its last
run, also when that run failed. A failed `sacct` makes `collect` exit non-zero in that round. More
than 5,000 finished allocations (GPU Monitor's limit) do not fail either: `collect` keeps the lines
with an allocated GRES first, then those that ended last, reading only the last three fields of
each line, and the section says how many it left out.

To report [weekly ranking coverage](../../docs/SLURM.en.md#weekly-ranking-coverage), upgrade the
receiver to 0.8.0 or later first. Then set `"report_accounting_window": true`. The next live
`sacct` query includes `lookback_hours` and, on truncation, `card_rows_omitted`. The latter
counts rows that may hold devices. Offline fixtures do not establish query coverage. The default
omits both fields for older receivers. Remove the setting before rolling back the receiver.

## Per-card digest

`--telemetry FILE` adds per-card readings that the site already has. `index` must be the Slurm
GRES device index of the GRES named in `gres`, so GPU Monitor attributes cards to jobs directly.
Unknown readings are `null`; keys other than these are dropped. An unreadable digest is sent as
failed and the rest still goes out. So is any digest GPU Monitor's model would refuse; the rules are
listed once, above `GRES_NAME` in the script: `at` and `sampled_at` are integer Unix times or `null`,
`gres` is a lowercase GRES name (required when `ok` is true), `index` is an integer from 0 to 255,
readings are finite numbers or `null`, `uuid` and `model` are text of at most 160 and 512 characters,
and there are at most 1,024 nodes with names of at most 128 characters, 256 cards per node and 16,384
cards in all. JSON `NaN` and `Infinity` are refused wherever the script reads JSON.

Take the digest BEFORE the queue query of each cycle, that is before `collect` starts (for example
from a unit ordered `Before=gpumon-slurm-collect.service`). A card read after the queue was read
may already belong to a job that queue does not show, so a card whose `sampled_at` is more than
5 seconds after the jobs section's time is still shown with its reading but not attributed to
any job.

```json
{"at": 1796000000, "ok": true, "gres": "ppu",
 "nodes": {"node01": [{"index": 0, "uuid": null, "model": null, "compute_pct": 12.5,
                       "memory_used_mib": null, "memory_total_mib": null, "sampled_at": 1796000000}]}}
```

## systemd

[systemd/](systemd/) splits the work: `gpumon-slurm-collect.service` runs privileged with no route
outside the cluster, and `gpumon-slurm-send.service` runs as an unprivileged `gpumon-push` user that
can read the sections file and the secret but not Slurm. The timer starts the send unit every two
minutes, which runs the collect unit first. The send unit only `Wants=` the collect unit, so a
failed collect still lets it send the last good sections, marked failed.
