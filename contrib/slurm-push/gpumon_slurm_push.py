#!/usr/bin/env python3
"""Collect allowlisted Slurm CLI output on a cluster host and push it to GPU Monitor.

Standard library only, for Python 3.6 and later. `collect` runs the read-only Slurm queries and
writes the kept fields to a file; `send` signs that file, with optional per-card readings, and
posts it. GPU Monitor parses everything; this script only selects fields.
"""
import argparse
import codecs
import gzip
import hashlib
import heapq
import hmac
import io
import json
import math
import os
import re
import select
import signal
import ssl
import stat
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timedelta, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, HTTPSHandler, ProxyHandler, Request, build_opener

KIND = "gpumon-slurm-raw"
# Sent as the User-Agent: some CDNs refuse the default Python client name before the request arrives.
CLIENT_VERSION = 1
PARSER = "v0.0.45"
SLURM_QUERY = ("--all", "--local", "--json=" + PARSER)
# The same queries as GPU Monitor's source service, in the same order.
SLURM_COMMANDS = (
    ("nodes", ("scontrol",) + SLURM_QUERY + ("show", "nodes")),
    ("partitions", ("scontrol",) + SLURM_QUERY + ("show", "partitions")),
    ("jobs", ("squeue",) + SLURM_QUERY + ("--states=all",)),
)
# GPU Monitor skips a job record in these states (unless it is also COMPLETING) before reading anything else.
TERMINAL_STATES = frozenset((
    "BOOT_FAIL", "CANCELLED", "COMPLETED", "DEADLINE", "FAILED",
    "NODE_FAIL", "OUT_OF_MEMORY", "PREEMPTED", "REVOKED", "TIMEOUT",
))
STATE_WORD = re.compile(r"^[A-Z_]{1,64}$")
# GPU Monitor keeps this many finished allocations per snapshot.
MAX_ACCOUNTING_ROWS = 5000
ISO_TIME = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}$")
SACCT_FIELDS = (
    "JobID", "SLUID", "JobName", "User", "Account", "Partition", "QOS",
    "State", "Start", "End", "ElapsedRaw", "AllocTRES",
)
# Slurm prints a count or a time as a bare integer or as an object with these keys.
NUMBER = ("set", "infinite", "number")


def _numbers(*paths):
    return tuple(path + "." + key for path in paths for key in NUMBER)


# Exactly the raw fields GPU Monitor's normalizer reads. Everything else is dropped here,
# including command lines, working directories, scripts, environment and output paths.
ALLOWLIST = {
    "nodes": (
        "name", "features", "gres", "gres_used", "tres", "tres_used", "state", "reason", "partitions",
    ) + _numbers("real_memory", "alloc_memory", "cpus", "alloc_cpus"),
    "partitions": ("name", "partition.state", "nodes.configured"),
    "jobs": (
        "job_state", "nodes", "tres_req_str", "tres_alloc_str", "tres_per_job", "tres_per_node",
        "tres_per_socket", "tres_per_task", "job_size_str", "job_resources.nodes.list", "gres_detail",
        "name", "user_name", "account", "partition", "qos", "requeue", "state_reason",
    ) + _numbers(
        "job_id", "array_job_id", "array_task_id", "het_job_id", "het_job_offset", "tasks", "node_count",
        "max_nodes", "job_resources.cpus", "cpus", "submit_time", "start_time",
    ),
}
# The one warning GPU Monitor tells apart; any other is sent without its text.
EMPTY_QUEUE_WARNING = "Zero jobs to dump"
CARD_KEYS = ("index", "uuid", "model", "compute_pct", "memory_used_mib", "memory_total_mib", "sampled_at")
# A digest GPU Monitor accepts, and so the only kind sent as is; any other is sent as failed:
#   at: null or a time (an integer from 1 to 2**53 - 1); gres: null or a GRES name, required when ok;
#   nodes: at most 1024 names of at most 128 characters, each with at most 256 cards, 16384 in all;
#   a card: index an integer from 0 to 255; uuid null or text of at most 160 characters; model null or
#   text of at most 512; compute_pct, memory_used_mib, memory_total_mib null or a finite number;
#   sampled_at null or a time. Keys other than CARD_KEYS are dropped.
GRES_NAME = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
MAX_TIME = 2 ** 53 - 1
MAX_DIGEST_NODES = 1024
MAX_NODE_NAME = 128
MAX_CARDS_PER_NODE = 256
OUTPUT_LIMIT = 16 * 1024 * 1024
# squeue and sacct grow with the queue: at MaxJobCount 10,000 squeue prints about 80 MiB. Their output
# goes to a temporary file and is read a record or a line at a time, so memory does not grow with it.
LARGE_OUTPUT_LIMIT = 256 * 1024 * 1024
READ_CHUNK = 256 * 1024
MAX_JSON_BYTES = 8 * 1024 * 1024
MAX_WIRE_BYTES = 2 * 1024 * 1024
MAX_WARNINGS = 64
# GPU Monitor's limits: the cards of one digest, and the longest raw string it reads.
MAX_TELEMETRY_CARDS = 16384
MAX_FIELD_CHARS = 16384
# GPU Monitor's limits on one envelope and the snapshot it builds, mirrored here so that the sender
# never sends what the Monitor refuses (see MAX_JSON_CONTAINERS in GPU Monitor for the derivation).
MAX_ROWS = {"nodes": 1024, "jobs": 5000, "partitions": 128, "accounting": 5000}
MAX_NODES = 1024
MAX_JOB_NODE_NAMES = 64 * MAX_NODES
MAX_JSON_CONTAINERS = (8 * MAX_ROWS["nodes"] + 18 * MAX_ROWS["jobs"] + 4 * MAX_ROWS["partitions"]
                       + MAX_NODES + MAX_TELEMETRY_CARDS + 64)
MAX_JSON_SEPARATORS = (128 * MAX_ROWS["nodes"] + 96 * MAX_ROWS["jobs"] + MAX_JOB_NODE_NAMES
                       + 16 * MAX_ROWS["partitions"] + 7 * MAX_TELEMETRY_CARDS + MAX_NODES + 512)
MAX_SNAPSHOT_BYTES = 8 * 1024 * 1024
MIN_SECRET_LENGTH = 32
# Kept in the sections file beside the sections, so a failed sacct also waits its interval; never sent.
ACCOUNTING_ATTEMPT = "accounting_attempted_at"
CLUSTER_ID = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$")
DEFAULTS = {
    "cluster_id": None,
    "url": None,
    "secret_file": None,
    "ca_file": None,
    "slurm_bin_dir": "/usr/bin",
    "command_timeout_seconds": 20,
    "accounting_lookback_hours": 0,
    "accounting_interval_seconds": 300,
    # Older receivers reject unknown fields. Enable only after upgrading the receiver.
    "report_accounting_window": False,
    "max_section_age_seconds": 180,
    "send_timeout_seconds": 20,
    "max_job_rows": 5000,
}
LIMITS = {
    "command_timeout_seconds": (1, 120),
    "accounting_lookback_hours": (0, 48),
    "accounting_interval_seconds": (60, 3600),
    "max_section_age_seconds": (30, 3600),
    "send_timeout_seconds": (1, 120),
    "max_job_rows": (1, 5000),
}


class PushError(Exception):
    """A failure reported by message only; no command output or response body is echoed."""


def _tree(paths):
    tree = {}
    for path in paths:
        node = tree
        parts = path.split(".")
        for part in parts[:-1]:
            node = node.setdefault(part, {})
        node[parts[-1]] = True
    return tree


TREES = dict((field, _tree(paths)) for field, paths in ALLOWLIST.items())


def _bare(value):
    # GPU Monitor reads only the type of an object or a list found where it expects a scalar, and
    # treats a string longer than MAX_FIELD_CHARS like such an object.
    if isinstance(value, dict) or (isinstance(value, str) and len(value) > MAX_FIELD_CHARS):
        return {}
    if isinstance(value, list):
        return []
    return value


def keep(value, tree):
    """Copy only the allowlisted keys of a record.

    A kept value is a scalar or a list of scalars; any object or list inside it is sent empty.
    A nested key is kept inside an object, and an integer in its place is kept as a bare number.
    """
    kept = {}
    for key, sub in tree.items():
        if key not in value:
            continue
        item = value[key]
        if key == "requeue" and not isinstance(item, bool):
            continue
        if sub is not True:
            if isinstance(item, dict):
                kept[key] = keep(item, sub)
            elif type(item) is int:
                kept[key] = item
        elif isinstance(item, list):
            kept[key] = [_bare(element) for element in item]
        else:
            kept[key] = _bare(item)
    return kept


def _no_constant(name):
    raise ValueError("JSON {} is not a number GPU Monitor accepts".format(name))


def loads(text):
    """Parse JSON as GPU Monitor does: NaN and Infinity are refused."""
    return json.loads(text, parse_constant=_no_constant)


def load_config(path):
    with open(path, "rb") as file:
        data = loads(file.read(1024 * 1024).decode("utf-8"))
    if not isinstance(data, dict):
        raise PushError("the configuration must be a JSON object")
    unknown = sorted(set(data) - set(DEFAULTS))
    if unknown:
        raise PushError("unknown configuration keys: " + ", ".join(unknown))
    config = dict(DEFAULTS)
    config.update(data)
    if not isinstance(config["cluster_id"], str) or not CLUSTER_ID.match(config["cluster_id"]):
        raise PushError("cluster_id is missing or invalid")
    for key in ("url", "secret_file", "ca_file"):
        if config[key] is not None and not isinstance(config[key], str):
            raise PushError("{} must be a string".format(key))
    if config["ca_file"] is not None and not os.path.isabs(config["ca_file"]):
        raise PushError("ca_file must be an absolute path")
    if type(config["report_accounting_window"]) is not bool:
        raise PushError("report_accounting_window must be a boolean")
    for key, (low, high) in LIMITS.items():
        value = config[key]
        if type(value) is not int or not low <= value <= high:
            raise PushError("{} must be an integer from {} to {}".format(key, low, high))
    if not isinstance(config["slurm_bin_dir"], str) or not os.path.isabs(config["slurm_bin_dir"]):
        raise PushError("slurm_bin_dir must be an absolute path")
    return config


def command_env():
    # The same scrubbing as the source service: no inherited filters or cluster selection.
    env = dict(
        (key, value) for key, value in os.environ.items()
        if not key.startswith(("GPUMON_", "SQUEUE_", "SCONTROL_", "SACCT_")) and key != "SLURM_CLUSTERS"
    )
    env.update(LC_ALL="C", TZ="UTC", SLURM_JSON="compact", SLURM_TIME_FORMAT="standard")
    return env


def run_command(argv, timeout, limit, env, sink=None):
    """Run one command with a deadline and an output cap; kill its process group on overrun.

    Return the output as text, or write it to the binary file `sink` and return None.
    """
    try:
        process = subprocess.Popen(
            argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=env, start_new_session=True, close_fds=True,
        )
    except OSError:
        raise PushError("could not start {}".format(os.path.basename(argv[0])))
    output = bytearray()
    written = 0
    deadline = time.monotonic() + timeout
    try:
        descriptor = process.stdout.fileno()
        while True:
            left = deadline - time.monotonic()
            if left <= 0:
                raise PushError("{} timed out".format(os.path.basename(argv[0])))
            ready = select.select([descriptor], [], [], left)[0]
            if not ready:
                continue
            chunk = os.read(descriptor, 65536)
            if not chunk:
                break
            written += len(chunk)
            if written > limit:
                raise PushError("{} output exceeds the size limit".format(os.path.basename(argv[0])))
            if sink is None:
                output.extend(chunk)
            else:
                sink.write(chunk)
        if process.wait(timeout=max(deadline - time.monotonic(), 0.01)) != 0:
            raise PushError("{} failed".format(os.path.basename(argv[0])))
    except subprocess.TimeoutExpired:
        raise PushError("{} timed out".format(os.path.basename(argv[0])))
    finally:
        if process.returncode is None:
            try:
                os.killpg(process.pid, signal.SIGKILL)
            except OSError:
                pass
            process.wait()
        process.stdout.close()
    if sink is not None:
        sink.seek(0)
        return None
    try:
        return output.decode("utf-8")
    except UnicodeError:
        raise PushError("{} printed invalid UTF-8".format(os.path.basename(argv[0])))


def _text(value):
    # Metadata GPU Monitor compares; anything unexpected stays visibly unexpected.
    if value is None or isinstance(value, str):
        return None if value is None else value[:64]
    return "unexpected"


def _warning(description):
    return EMPTY_QUEUE_WARNING if description == EMPTY_QUEUE_WARNING else None


class _JSONStream(object):
    """Decode one JSON document from a binary file a value at a time, holding only what one value needs."""

    def __init__(self, source):
        self.file = source
        self.decoder = codecs.getincrementaldecoder("utf-8")()
        self.json = json.JSONDecoder(parse_constant=_no_constant)
        self.text = ""
        self.at = 0
        self.eof = False

    def _more(self):
        if self.eof:
            return False
        # Grow the read with the value being decoded, so a long value is not decoded again and again.
        chunk = self.file.read(max(READ_CHUNK, len(self.text) - self.at))
        self.text = self.text[self.at:] + self.decoder.decode(chunk, final=not chunk)
        self.at = 0
        self.eof = not chunk
        return True

    def peek(self):
        """The next character that is not white space, or "" at the end."""
        while True:
            while self.at < len(self.text) and self.text[self.at] in " \t\r\n":
                self.at += 1
            if self.at < len(self.text):
                return self.text[self.at]
            if not self._more():
                return ""

    def take(self, expected):
        found = self.peek()
        if found not in expected:
            raise ValueError("unexpected JSON")
        self.at += 1
        return found

    def value(self):
        self.peek()
        while True:
            try:
                value, end = self.json.raw_decode(self.text, self.at)
            except ValueError:
                if self._more():
                    continue
                raise
            if end == len(self.text) and self._more():
                continue  # A number may go on in the next chunk.
            self.at = end
            return value


def read_result(source, field, record):
    """Read a Slurm JSON result from a binary file, passing each element of `field` to `record`.

    Return the other top-level members, with `field` set to True when it was a list.
    """
    stream = _JSONStream(source)
    stream.take("{")
    members = {}
    if stream.peek() == "}":
        stream.take("}")
    else:
        while True:
            key = stream.value()
            if not isinstance(key, str):
                raise ValueError("unexpected JSON")
            stream.take(":")
            if key == field and stream.peek() == "[":
                stream.take("[")
                if stream.peek() == "]":
                    stream.take("]")
                else:
                    while True:
                        record(stream.value())
                        if stream.take(",]") == "]":
                            break
                members[key] = True
            else:
                members[key] = stream.value()
            if stream.take(",}") == "}":
                break
    if stream.peek():
        raise ValueError("unexpected JSON")
    return members


def _states(row):
    """A job's states as GPU Monitor reads them, or None when they are not plain state words."""
    states = row.get("job_state")
    if isinstance(states, list) and states and all(isinstance(state, str) and STATE_WORD.match(state)
                                                   for state in states):
        return frozenset(states)
    return None


def _gres_in(tres):
    """Whether a TRES string names a nonzero amount of any GRES."""
    if not isinstance(tres, str):
        return False
    for item in tres.split(","):
        key, _, amount = item.strip().partition("=")
        if key.startswith("gres/") and amount.strip() not in ("", "0"):
            return True
    return False


def holds_devices(row):
    """A job record holds devices when it lists GRES details or allocated GRES; any GRES counts."""
    details = row.get("gres_detail")
    return (isinstance(details, list) and any(isinstance(item, str) and item.strip() for item in details)) \
        or _gres_in(row.get("tres_alloc_str"))


def job_class(row):
    """The order in which job records are kept when the queue is longer than max_job_rows.

    0: not pending and holding devices (always kept); 1: pending and asking for devices;
    2: other jobs that are not pending; 3: other pending jobs. Records whose states are not plain
    state words count as not pending, so they are never ranked down for being pending.
    """
    states = _states(row)
    pending = states is not None and "PENDING" in states and "CONFIGURING" not in states
    if not pending:
        return 0 if holds_devices(row) else 2
    requests = _gres_in(row.get("tres_req_str")) or any(
        isinstance(row.get(key), str) and "gres" in row[key]
        for key in ("tres_per_job", "tres_per_node", "tres_per_socket", "tres_per_task"))
    return 1 if requests else 3


def _job_number(row):
    value = row.get("job_id")
    if isinstance(value, dict) and value.get("set") is True:
        value = value.get("number")
    return value if type(value) is int else 2 ** 63


def state_counts(row):
    """(running, pending) for one record, as GPU Monitor counts its states (`RUNNING`, `PENDING`)."""
    states = row.get("job_state")
    words = []
    for state in states if isinstance(states, list) else []:
        if isinstance(state, str):
            # The same cleaning GPU Monitor applies before it joins and splits the states.
            words.extend("".join(char for char in state.strip()[:240] if char.isprintable()).upper().replace("+", ",").split(","))
    return int("RUNNING" in words), int("PENDING" in words)


def queue_totals(rows):
    running = pending = 0
    for row in rows:
        counts = state_counts(row)
        running += counts[0]
        pending += counts[1]
    return running, pending


def discarded(row):
    """GPU Monitor skips this record before reading anything else, so it is not sent."""
    states = _states(row)
    return states is not None and bool(states & TERMINAL_STATES) and "COMPLETING" not in states


class _JobRows(object):
    """Keep at most `limit` job records while reading them, by job_class, then job ID, then output order."""

    def __init__(self, limit):
        self.limit = limit
        self.devices = []
        self.device_count = 0
        self.others = []  # A heap whose top is the record to leave out first.
        self.seen = 0
        self.running = self.pending = 0
        self.position = 0

    def add(self, row):
        position = self.position
        self.position += 1
        if discarded(row):
            return
        self.seen += 1
        running, pending = state_counts(row)
        self.running += running
        self.pending += pending
        rank = job_class(row)
        if rank == 0:
            self.device_count += 1
            if len(self.devices) < self.limit:
                self.devices.append((position, row))
            return
        heapq.heappush(self.others, ((-rank, -_job_number(row), -position), position, row))
        if len(self.others) > self.limit:
            heapq.heappop(self.others)

    def rows(self):
        """The kept records in Slurm's order, and how many were left out."""
        if self.device_count > self.limit:
            raise PushError("{} jobs hold devices, more than max_job_rows ({}); raise max_job_rows".format(
                self.device_count, self.limit))
        chosen = self.devices + [(position, row) for _, position, row in
                                 heapq.nlargest(self.limit - len(self.devices), self.others)]
        chosen.sort(key=lambda item: item[0])
        return [row for _, row in chosen], self.seen - len(chosen)


def slurm_section(field, output, now, max_rows=None):
    """Keep a result's metadata, its warnings (only the empty-queue one with its text) and allowlisted records.

    `output` is the result as text or as a binary file. With `max_rows`, job records GPU Monitor
    would skip are dropped and at most `max_rows` are kept, by job_class; the section says how many
    were left out.
    """
    rows = []
    selected = _JobRows(max_rows) if max_rows is not None else None

    def record(row):
        if not isinstance(row, dict):
            raise PushError("{} output has no records".format(field))
        if selected is None:
            rows.append(keep(row, TREES[field]))
        else:
            selected.add(keep(row, TREES[field]))

    source = io.BytesIO(output.encode("utf-8")) if isinstance(output, str) else output
    result = read_result(source, field, record)
    # GPU Monitor rejects a result with errors, so it counts as a failed query, even after exit status 0.
    if result.get("errors"):
        raise PushError("{} output reports errors".format(field))
    if result.get(field) is not True:
        raise PushError("{} output has no records".format(field))
    meta = result.get("meta") if isinstance(result.get("meta"), dict) else {}
    plugin = meta.get("plugin") if isinstance(meta.get("plugin"), dict) else {}
    slurm = meta.get("slurm") if isinstance(meta.get("slurm"), dict) else {}
    warnings = result.get("warnings") or []
    if isinstance(warnings, list):
        descriptions = [_warning(warning.get("description") if isinstance(warning, dict) else None)
                        for warning in warnings[:MAX_WARNINGS]]
    else:
        descriptions = [None]
    section = {
        "at": now, "ok": True, "data_parser": _text(plugin.get("data_parser")), "cluster": _text(slurm.get("cluster")),
        "warnings": descriptions, "errors": 0, "rows": rows,
    }
    if selected is not None:
        section["rows"], section["omitted"] = selected.rows()
        if section["omitted"]:
            # The true totals of the whole queue, since the rows no longer show them.
            section["running_total"], section["pending_total"] = selected.running, selected.pending
    return section


def _failed(previous):
    # Like the source service, keep the last good records and their time, marked as failed.
    if isinstance(previous, dict) and isinstance(previous.get("rows"), list):
        kept = dict(previous)
        kept["ok"] = False
        return kept
    at = previous.get("at") if isinstance(previous, dict) else None
    return {"at": at if type(at) is int else None, "ok": False}


def read_limited(path, limit):
    with open(path, "rb") as file:
        data = file.read(limit + 1)
    if len(data) > limit:
        raise PushError("{} exceeds the size limit".format(os.path.basename(path)))
    return data


def read_json(path, limit):
    try:
        return loads(read_limited(path, limit).decode("utf-8"))
    except (OSError, ValueError):
        raise PushError("{} is missing or not valid JSON".format(os.path.basename(path)))


def write_atomic(path, data, mode=0o640):
    directory = os.path.dirname(os.path.abspath(path))
    descriptor, temporary = tempfile.mkstemp(prefix=".gpumon-slurm-", dir=directory)
    try:
        os.fchmod(descriptor, mode)
        with os.fdopen(descriptor, "wb") as file:
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
        os.replace(temporary, path)
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def _uncertain_tres(tres):
    """Malformed or duplicate fields cannot certify that a dropped row was CPU-only."""
    seen = set()
    for item in tres.split(","):
        key, _, amount = item.strip().partition("=")
        if not key or not amount.strip() or key in seen:
            return True
        seen.add(key)
    return False


def keep_sacct(source):
    """Keep at most MAX_ACCOUNTING_ROWS lines of `sacct --parsable2` output read from a binary file.

    Lines with an allocated GRES come first, then those that ended last, as GPU Monitor keeps rows.
    Trimming here, on lines, needs only the last three fields of each (End, ElapsedRaw, AllocTRES;
    JobName may itself hold a pipe) and keeps at most the kept lines in memory. Return the kept lines
    in their order, total omissions and omissions that could include devices.
    """
    kept = []
    seen = 0
    card_rows = 0
    for position, raw in enumerate(source):
        line = raw.decode("utf-8").rstrip("\n")
        if not line.strip():
            continue
        seen += 1
        fields = line.rsplit("|", 3)
        ended = fields[1] if len(fields) == 4 and ISO_TIME.match(fields[1]) else ""
        heapq.heappush(kept, ((_gres_in(fields[-1]), ended, -position), line))
        if len(kept) > MAX_ACCOUNTING_ROWS:
            (has_gres, _, _), dropped = heapq.heappop(kept)
            # The sender does not know the receiver's GRES allowlist. Be conservative
            # about any GRES or a row whose resources are unavailable.
            tres = dropped.rsplit("|", 1)[-1].strip()
            if has_gres or _uncertain_tres(tres):
                card_rows += 1
    kept.sort(key=lambda item: -item[0][2])
    return "".join(line + "\n" for _, line in kept), seen - len(kept), card_rows


def _accounting_section(source, now, hours=None):
    text, omitted, card_rows = keep_sacct(source)
    section = {"at": now, "ok": True, "text": text}
    if omitted:
        section["omitted"] = omitted
    if hours:
        section["lookback_hours"] = hours
        if omitted:
            section["card_rows_omitted"] = card_rows
    return section


def _accounting(config, previous, attempted, now, env, from_dir, scratch):
    """Return the accounting section, when sacct last ran, and whether it failed in this round."""
    if from_dir is not None:
        path = os.path.join(from_dir, "sacct.txt")
        if not os.path.exists(path):
            return None, None, False
        try:
            if os.path.getsize(path) > LARGE_OUTPUT_LIMIT:
                raise PushError("sacct.txt exceeds the size limit")
            with open(path, "rb") as source:
                return _accounting_section(source, now), None, False
        except (OSError, UnicodeError, PushError) as error:
            detail = str(error) if isinstance(error, PushError) else type(error).__name__
            sys.stderr.write("gpumon-slurm-push: accounting collection failed: {}\n".format(detail))
            return {"at": None, "ok": False}, None, True
    hours = config["accounting_lookback_hours"]
    if not hours:
        return None, None, False
    if type(attempted) is not int and isinstance(previous, dict) and previous.get("ok") is True:
        attempted = previous.get("at")  # A sections file from before attempts were recorded.
    if (isinstance(previous, dict) and type(attempted) is int
            and 0 <= now - attempted < config["accounting_interval_seconds"]):
        return previous, attempted, False  # sacct is heavier than the queue queries, even when it failed.
    end = datetime.fromtimestamp(now, timezone.utc).replace(tzinfo=None)
    start = end - timedelta(hours=hours)
    argv = (
        os.path.join(config["slurm_bin_dir"], "sacct"), "--local", "--allocations", "--allusers", "--duplicates",
        "--noheader", "--parsable2", "--starttime", start.isoformat(), "--endtime", end.isoformat(),
        "--format=" + ",".join(SACCT_FIELDS),
    )
    try:
        with tempfile.TemporaryFile(prefix=".gpumon-slurm-", dir=scratch) as source:
            run_command(argv, config["command_timeout_seconds"], LARGE_OUTPUT_LIMIT, env, sink=source)
            report_hours = hours if config["report_accounting_window"] else None
            return _accounting_section(source, now, report_hours), now, False
    except (PushError, OSError, UnicodeError) as error:
        detail = str(error) if isinstance(error, PushError) else type(error).__name__
        sys.stderr.write("gpumon-slurm-push: accounting collection failed: {}\n".format(detail))
        at = previous.get("at") if isinstance(previous, dict) else None
        return {"at": at if type(at) is int else None, "ok": False}, now, True


def collect(config, output, from_dir=None):
    try:
        previous = read_json(output, 4 * OUTPUT_LIMIT) if os.path.exists(output) else {}
    except PushError:
        previous = {}
    if not isinstance(previous, dict):
        previous = {}
    env = command_env()
    now = int(time.time())
    sections = {}
    failures = 0
    scratch = os.path.dirname(os.path.abspath(output))
    for field, argv in SLURM_COMMANDS:
        limit = LARGE_OUTPUT_LIMIT if field == "jobs" else OUTPUT_LIMIT
        max_rows = config["max_job_rows"] if field == "jobs" else None
        try:
            if from_dir is not None:
                path = os.path.join(from_dir, field + ".json")
                if os.path.getsize(path) > limit:
                    raise PushError("{} exceeds the size limit".format(os.path.basename(path)))
                with open(path, "rb") as source:
                    sections[field] = slurm_section(field, source, now, max_rows)
            else:
                command = (os.path.join(config["slurm_bin_dir"], argv[0]),) + argv[1:]
                with tempfile.TemporaryFile(prefix=".gpumon-slurm-", dir=scratch) as source:
                    run_command(command, config["command_timeout_seconds"], limit, env, sink=source)
                    sections[field] = slurm_section(field, source, now, max_rows)
        except (PushError, OSError, ValueError) as error:
            detail = str(error) if isinstance(error, PushError) else type(error).__name__
            sys.stderr.write("gpumon-slurm-push: {} collection failed: {}\n".format(field, detail))
            sections[field] = _failed(previous.get(field))
            failures += 1
    # Timed when sacct would run, not when the round started, so slow queue queries do not shorten its interval.
    accounting, attempted, failed = _accounting(
        config, previous.get("accounting"), previous.get(ACCOUNTING_ATTEMPT), int(time.time()), env, from_dir, scratch)
    if accounting is not None:
        sections["accounting"] = accounting
    if attempted is not None:
        sections[ACCOUNTING_ATTEMPT] = attempted
    failures += failed
    write_atomic(output, json.dumps(sections, separators=(",", ":"), allow_nan=False).encode("utf-8"))
    return 1 if failures else 0


def _expire(section, now, max_age):
    section = dict(section)
    at = section.get("at")
    if section.get("ok") is True and (type(at) is not int or not -60 <= now - at <= max_age):
        section["ok"] = False
    return section


def _time(value):
    return type(value) is int and 0 < value <= MAX_TIME


def _text_or_none(value, limit):
    return value is None or (isinstance(value, str) and len(value) <= limit)


def _reading(value):
    return value is None or (type(value) in (int, float) and math.isfinite(value))


def _check_card(card):
    """Raise PushError unless the kept card is one GPU Monitor accepts."""
    index = card.get("index")
    if type(index) is not int or not 0 <= index < MAX_CARDS_PER_NODE:
        raise PushError("telemetry card index must be an integer from 0 to {}".format(MAX_CARDS_PER_NODE - 1))
    if not (_text_or_none(card.get("uuid"), 160) and _text_or_none(card.get("model"), 512)):
        raise PushError("telemetry uuid and model must be short text or null")
    if not all(_reading(card.get(key)) for key in ("compute_pct", "memory_used_mib", "memory_total_mib")):
        raise PushError("telemetry readings must be finite numbers or null")
    if card.get("sampled_at") is not None and not _time(card["sampled_at"]):
        raise PushError("telemetry sampled_at must be an integer time or null")


def load_telemetry(path, now, max_age):
    """Keep the documented keys of a per-card digest; a digest GPU Monitor would refuse is sent as failed."""
    try:
        data = read_json(path, MAX_JSON_BYTES)
        if not isinstance(data, dict) or not isinstance(data.get("nodes"), dict):
            raise PushError("telemetry is not an object with nodes")
        if len(data["nodes"]) > MAX_DIGEST_NODES:
            raise PushError("telemetry has more than {} nodes".format(MAX_DIGEST_NODES))
        nodes = {}
        for name, cards in data["nodes"].items():
            if len(name) > MAX_NODE_NAME:
                raise PushError("telemetry node names must have at most {} characters".format(MAX_NODE_NAME))
            if not isinstance(cards, list) or any(not isinstance(card, dict) for card in cards):
                raise PushError("telemetry cards must be lists of objects")
            if len(cards) > MAX_CARDS_PER_NODE:
                raise PushError("telemetry has more than {} cards on one node".format(MAX_CARDS_PER_NODE))
            nodes[name] = [dict((key, card[key]) for key in CARD_KEYS if key in card) for card in cards]
            for card in nodes[name]:
                _check_card(card)
        if sum(len(cards) for cards in nodes.values()) > MAX_TELEMETRY_CARDS:
            raise PushError("telemetry has more than {} cards".format(MAX_TELEMETRY_CARDS))
        gres = data.get("gres")
        if gres is not None and not (isinstance(gres, str) and GRES_NAME.match(gres)):
            raise PushError("telemetry gres must be a GRES name")
        if data.get("ok") is True and gres is None:
            raise PushError("successful telemetry names its GRES")
        if data.get("at") is not None and not _time(data["at"]):
            raise PushError("telemetry at must be an integer time or null")
    except PushError as error:
        sys.stderr.write("gpumon-slurm-push: telemetry not used: {}\n".format(error))
        return {"at": None, "ok": False, "nodes": {}}
    telemetry = {"at": data.get("at"), "ok": data.get("ok") is True, "gres": gres, "nodes": nodes}
    return _expire(telemetry, now, max_age)


def _clean(field, section):
    """Apply the allowlist and the warning filter again to a stored section, whoever wrote it."""
    at = section.get("at")
    clean = {"at": at if type(at) is int else None, "ok": section.get("ok") is True}
    omitted = section.get("omitted")
    if type(omitted) is int and omitted > 0:
        clean["omitted"] = omitted
        for key in ("running_total", "pending_total"):
            if field == "jobs" and type(section.get(key)) is int and section[key] >= 0:
                clean[key] = section[key]
    if field == "accounting":
        if isinstance(section.get("text"), str):
            clean["text"] = section["text"]
        return clean
    warnings = section.get("warnings", [])
    rows = section.get("rows")
    clean.update(
        data_parser=_text(section.get("data_parser")), cluster=_text(section.get("cluster")),
        warnings=[_warning(warning) for warning in warnings[:MAX_WARNINGS]] if isinstance(warnings, list) else [None],
        errors=1 if section.get("errors") else 0,
    )
    if isinstance(rows, list) and all(isinstance(row, dict) for row in rows):
        clean["rows"] = [keep(row, TREES[field]) for row in rows]
    return clean


def _structure(value):
    """Containers and separators of `value` as compact JSON, outside strings, as GPU Monitor counts them."""
    containers = separators = 0
    pending = [value]
    while pending:
        item = pending.pop()
        if isinstance(item, (dict, list)):
            containers += 1
            separators += max(len(item) - 1, 0)
            pending.extend(item.values() if isinstance(item, dict) else item)
    return containers, separators


def _json_size(value):
    return len(json.dumps(value, separators=(",", ":"), ensure_ascii=False, allow_nan=False).encode("utf-8"))


def _names_bound(hostlist):
    """Bytes the node names of a hostlist take as a JSON list once expanded, at most."""
    if not isinstance(hostlist, str) or len(hostlist) > MAX_FIELD_CHARS:
        return 0
    tokens = []
    depth = start = 0
    for at, char in enumerate(hostlist):
        depth += {"[": 1, "]": -1}.get(char, 0)
        if char == "," and depth == 0:
            tokens.append(hostlist[start:at])
            start = at + 1
    tokens.append(hostlist[start:])
    total = 0
    for token in tokens:
        count, length = 1, len(re.sub(r"\[[^\[\]]*\]", "", token))
        for group in re.findall(r"\[([^\[\]]*)\]", token):
            size = width = 0
            for item in group.split(","):
                bounds = re.match(r"^([0-9]{1,8})-([0-9]{1,8})$", item)
                size += max(int(bounds.group(2)) - int(bounds.group(1)) + 1, 1) if bounds else 1
                width = max(width, len(bounds.group(1)), len(bounds.group(2))) if bounds else max(width, len(item))
            count *= size
            length += width
        total += min(count, MAX_NODES) * (length + 3)
    return total


# Bytes of one snapshot record with every number at its widest and no text, measured on GPU Monitor's
# models (job 452, node 243, card 175, partition 36, finished 213, placement 25, frame 567), rounded up.
SNAPSHOT_FIXED = {"job": 464, "node": 256, "card": 184, "partition": 48, "finished": 224, "placement": 32, "frame": 1024}


def _rows(sections, field):
    section = sections.get(field)
    rows = section.get("rows") if isinstance(section, dict) else None
    return rows if isinstance(rows, list) else []


def _texts(row, *keys):
    # A snapshot holds at most these values, each a cleaned prefix of the raw one, escaped the same way.
    return sum(_json_size(row.get(key)) for key in keys if isinstance(row.get(key), (str, list)))


def snapshot_bound(envelope):
    """An upper bound, in bytes, of the snapshot GPU Monitor builds from this envelope.

    Each record costs its fixed part plus the raw text it is built from plus its expanded node names;
    each card its fixed part plus its uuid, model and one placement on its node.
    """
    sections = envelope["sections"]
    total = SNAPSHOT_FIXED["frame"]
    total += sum(SNAPSHOT_FIXED["node"] + _texts(row, "name", "features", "state", "reason", "partitions")
                 for row in _rows(sections, "nodes"))
    total += sum(SNAPSHOT_FIXED["partition"] + _texts(row, "name")
                 + _texts(row.get("partition") if isinstance(row.get("partition"), dict) else {}, "state")
                 + _names_bound(row["nodes"].get("configured") if isinstance(row.get("nodes"), dict) else None)
                 for row in _rows(sections, "partitions"))
    total += sum(SNAPSHOT_FIXED["job"] + _names_bound(row.get("nodes"))
                 + _texts(row, "name", "user_name", "account", "partition", "qos", "state_reason", "job_state")
                 for row in _rows(sections, "jobs"))
    telemetry = envelope.get("telemetry") or {}
    total += sum(len(cards) * (SNAPSHOT_FIXED["card"] + SNAPSHOT_FIXED["placement"] + 2 * _json_size(name))
                 + sum(_texts(card, "uuid", "model") for card in cards)
                 for name, cards in telemetry.get("nodes", {}).items())
    accounting = sections.get("accounting") or {}
    text = accounting.get("text") if isinstance(accounting.get("text"), str) else ""
    total += sum(SNAPSHOT_FIXED["finished"] + _json_size(line) for line in text.split("\n") if line.strip())
    return total


def _limit_problem(envelope):
    """Why GPU Monitor would refuse this envelope, cheapest check first, or None."""
    body = json.dumps(envelope, separators=(",", ":"), allow_nan=False).encode("utf-8")
    if len(body) > MAX_JSON_BYTES:
        return "the envelope exceeds {} bytes".format(MAX_JSON_BYTES)
    containers, separators = _structure(envelope)
    if containers > MAX_JSON_CONTAINERS or separators > MAX_JSON_SEPARATORS:
        return "the envelope holds more JSON values than GPU Monitor accepts"
    if snapshot_bound(envelope) > MAX_SNAPSHOT_BYTES:
        return "the snapshot could exceed {} bytes".format(MAX_SNAPSHOT_BYTES)
    if len(gzip_bytes(body)) > MAX_WIRE_BYTES:
        return "the compressed envelope exceeds {} bytes".format(MAX_WIRE_BYTES)
    return None


def fit(envelope):
    """Leave out the lowest-ranked job records until GPU Monitor accepts the envelope.

    Jobs holding devices are never left out; if the envelope does not fit even with only those,
    sending fails with the reason.
    """
    problem = _limit_problem(envelope)
    jobs = envelope["sections"].get("jobs")
    rows = _rows(envelope["sections"], "jobs")
    if problem is None:
        return envelope
    order = sorted(range(len(rows)), key=lambda i: (job_class(rows[i]), _job_number(rows[i]), i))
    devices = sum(1 for row in rows if job_class(row) == 0)

    def keep_first(count):
        jobs["rows"] = [rows[i] for i in sorted(order[:count])]
        return _limit_problem(envelope)

    if not rows or keep_first(devices) is not None:
        jobs["rows"] = rows
        raise PushError(problem + ", even with only the jobs holding devices")
    low, high = devices, len(rows) - 1  # `low` fits, `high + 1` does not.
    while low < high:
        middle = (low + high + 1) // 2
        if keep_first(middle) is None:
            low = middle
        else:
            high = middle - 1
    keep_first(low)
    if not jobs.get("omitted"):
        jobs["running_total"], jobs["pending_total"] = queue_totals(rows)
    jobs["omitted"] = jobs.get("omitted", 0) + len(rows) - low
    sys.stderr.write("gpumon-slurm-push: left out {} more job records: {}\n".format(len(rows) - low, problem))
    return envelope


def build_envelope(config, sections, telemetry_path, now):
    if not isinstance(sections, dict):
        raise PushError("the sections file must be a JSON object")
    max_age = config["max_section_age_seconds"]
    kept = {}
    for field, _ in SLURM_COMMANDS:
        if isinstance(sections.get(field), dict):
            kept[field] = _expire(_clean(field, sections[field]), now, max_age)
    if isinstance(sections.get("accounting"), dict):
        stored = sections["accounting"]
        accounting = _expire(_clean("accounting", stored), now, max_age + config["accounting_interval_seconds"])
        # Always honor the send-time switch, including a cached section on rollback.
        if config["report_accounting_window"] and accounting["ok"]:
            hours = stored.get("lookback_hours")
            dropped = stored.get("card_rows_omitted")
            if type(hours) is int and 1 <= hours <= 48:
                accounting["lookback_hours"] = hours
            if type(dropped) is int and 0 <= dropped <= accounting.get("omitted", 0):
                accounting["card_rows_omitted"] = dropped
        kept["accounting"] = accounting
    envelope = {"kind": KIND, "version": 1, "cluster_id": config["cluster_id"], "collected_at": now,
                "sections": kept}
    if telemetry_path is not None:
        envelope["telemetry"] = load_telemetry(telemetry_path, now, max_age)
    return fit(envelope)


def read_secret(path):
    if not isinstance(path, str) or not os.path.isabs(path):
        raise PushError("secret_file must be an absolute path")
    try:
        descriptor = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_CLOEXEC", 0))
    except OSError:
        raise PushError("secret_file cannot be opened")
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
            raise PushError("secret_file must be a regular file without group or other access")
        data = os.read(descriptor, 4097)
    finally:
        os.close(descriptor)
    shared = data.strip()
    if len(data) > 4096 or len(shared) < MIN_SECRET_LENGTH:
        raise PushError("secret_file must hold {} to 4096 bytes".format(MIN_SECRET_LENGTH))
    return shared


def signature(key, timestamp, cluster_id, body):
    message = "{}\n{}\n{}".format(timestamp, cluster_id, hashlib.sha256(body).hexdigest()).encode("ascii")
    return hmac.new(key, message, hashlib.sha256).hexdigest()


def gzip_bytes(data):
    buffer = io.BytesIO()
    with gzip.GzipFile(fileobj=buffer, mode="wb", mtime=0) as file:
        file.write(data)
    return buffer.getvalue()


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _check_url(url):
    if not isinstance(url, str):
        raise PushError("url is missing")
    parts = urlsplit(url)
    loopback = parts.hostname in ("127.0.0.1", "::1", "localhost")
    if (not parts.hostname or parts.username is not None or parts.password is not None or parts.fragment
            or not (parts.scheme == "https" or (parts.scheme == "http" and loopback))):
        raise PushError("url must be https:// (or http:// on loopback) without credentials")


def post(config, body):
    _check_url(config["url"])
    key = read_secret(config["secret_file"])
    payload = gzip_bytes(body)
    if len(payload) > MAX_WIRE_BYTES:
        raise PushError("the compressed envelope exceeds the size limit")
    timestamp = str(int(time.time()))
    headers = {
        "Content-Type": "application/json", "Content-Encoding": "gzip",
        "X-Gpumon-Timestamp": timestamp,
        "X-Gpumon-Signature": signature(key, timestamp, config["cluster_id"], payload),
        "User-Agent": "gpumon-slurm-push/{}".format(CLIENT_VERSION),
    }
    context = ssl.create_default_context(cafile=config["ca_file"])
    # No ambient proxy and no redirects: the signed body goes only to the configured address.
    opener = build_opener(ProxyHandler({}), NoRedirect(), HTTPSHandler(context=context))
    request = Request(config["url"], data=payload, headers=headers, method="POST")
    try:
        with opener.open(request, timeout=config["send_timeout_seconds"]) as response:
            status, server = response.getcode(), response.headers.get("Server")
    except HTTPError as error:
        raise PushError(_answered(error.code, error.headers.get("Server") if error.headers else None))
    except (URLError, OSError, ValueError) as error:
        raise PushError("the request failed ({})".format(type(error).__name__))
    if status != 204:
        raise PushError(_answered(status, server))


def _answered(status, server):
    """Name the status and, if given, the answering server, so a proxy's refusal is told apart."""
    name = "".join(char for char in (server or "")[:40] if " " <= char <= "~").strip()
    return "GPU Monitor answered {}{}".format(status, " (server: {})".format(name) if name else "")


def send(config, sections_path, telemetry_path=None, dry_run=False, output=None):
    sections = read_json(sections_path, 4 * OUTPUT_LIMIT)
    envelope = build_envelope(config, sections, telemetry_path, int(time.time()))
    body = json.dumps(envelope, separators=(",", ":"), allow_nan=False).encode("utf-8")
    if len(body) > MAX_JSON_BYTES:
        raise PushError("the envelope exceeds the size limit")
    if dry_run:
        if output is None:
            sys.stdout.write(body.decode("utf-8") + "\n")
        else:
            write_atomic(output, body)
        return 0
    post(config, body)
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    commands = parser.add_subparsers(dest="command")
    collect_parser = commands.add_parser("collect", help="run the Slurm queries and write the kept fields")
    collect_parser.add_argument("--config", required=True)
    collect_parser.add_argument("--output", required=True, help="sections file to write")
    collect_parser.add_argument("--from-dir", help="read nodes.json, partitions.json, jobs.json and sacct.txt here")
    send_parser = commands.add_parser("send", help="sign and post the sections file")
    send_parser.add_argument("--config", required=True)
    send_parser.add_argument("--sections", required=True)
    send_parser.add_argument("--telemetry", help="per-card digest JSON")
    send_parser.add_argument("--dry-run", action="store_true", help="write the envelope instead of posting it")
    send_parser.add_argument("--output", help="with --dry-run, write here instead of standard output")
    args = parser.parse_args(argv)
    if args.command is None:
        parser.error("choose collect or send")
    try:
        config = load_config(args.config)
    except (OSError, ValueError, PushError) as error:
        detail = str(error) if isinstance(error, PushError) else type(error).__name__
        sys.stderr.write("gpumon-slurm-push: invalid configuration: {}\n".format(detail))
        return 2
    try:
        if args.command == "collect":
            return collect(config, args.output, args.from_dir)
        return send(config, args.sections, args.telemetry, args.dry_run, args.output)
    except (PushError, OSError, ValueError) as error:
        detail = str(error) if isinstance(error, PushError) else type(error).__name__
        sys.stderr.write("gpumon-slurm-push: {} failed: {}\n".format(args.command, detail))
        return 1


if __name__ == "__main__":
    sys.exit(main())
