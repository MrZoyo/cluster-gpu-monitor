#!/usr/bin/env python3
"""Collect allowlisted Slurm CLI output on a cluster host and push it to GPU Monitor.

Standard library only, for Python 3.6 and later. `collect` runs the read-only Slurm queries and
writes the kept fields to a file; `send` signs that file, with optional per-card readings, and
posts it. GPU Monitor parses everything; this script only selects fields.
"""
import argparse
import gzip
import hashlib
import hmac
import io
import json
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
PARSER = "v0.0.45"
SLURM_QUERY = ("--all", "--local", "--json=" + PARSER)
# The same queries as GPU Monitor's source service, in the same order.
SLURM_COMMANDS = (
    ("nodes", ("scontrol",) + SLURM_QUERY + ("show", "nodes")),
    ("partitions", ("scontrol",) + SLURM_QUERY + ("show", "partitions")),
    ("jobs", ("squeue",) + SLURM_QUERY + ("--states=all",)),
)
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
        "name", "user_name", "account", "partition", "qos", "state_reason",
    ) + _numbers(
        "job_id", "array_job_id", "array_task_id", "het_job_id", "het_job_offset", "tasks", "node_count",
        "max_nodes", "job_resources.cpus", "cpus", "submit_time", "start_time",
    ),
}
# The one warning GPU Monitor tells apart; any other is sent without its text.
EMPTY_QUEUE_WARNING = "Zero jobs to dump"
CARD_KEYS = ("index", "uuid", "model", "compute_pct", "memory_used_mib", "memory_total_mib", "sampled_at")
OUTPUT_LIMIT = 16 * 1024 * 1024
MAX_JSON_BYTES = 8 * 1024 * 1024
MAX_WIRE_BYTES = 2 * 1024 * 1024
MAX_WARNINGS = 64
# GPU Monitor's limits: the cards of one digest, and the longest raw string it reads.
MAX_TELEMETRY_CARDS = 16384
MAX_FIELD_CHARS = 16384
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
    "max_section_age_seconds": 180,
    "send_timeout_seconds": 20,
}
LIMITS = {
    "command_timeout_seconds": (1, 120),
    "accounting_lookback_hours": (0, 48),
    "accounting_interval_seconds": (60, 3600),
    "max_section_age_seconds": (30, 3600),
    "send_timeout_seconds": (1, 120),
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


def load_config(path):
    with open(path, "rb") as file:
        data = json.loads(file.read(1024 * 1024).decode("utf-8"))
    if not isinstance(data, dict):
        raise PushError("the configuration must be a JSON object")
    unknown = sorted(set(data) - set(DEFAULTS))
    if unknown:
        raise PushError("unknown configuration keys: " + ", ".join(unknown))
    config = dict(DEFAULTS)
    config.update(data)
    if not isinstance(config["cluster_id"], str) or not CLUSTER_ID.match(config["cluster_id"]):
        raise PushError("cluster_id is missing or invalid")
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


def run_command(argv, timeout, limit, env):
    """Run one command with a deadline and an output cap; kill its process group on overrun."""
    try:
        process = subprocess.Popen(
            argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            env=env, start_new_session=True, close_fds=True,
        )
    except OSError:
        raise PushError("could not start {}".format(os.path.basename(argv[0])))
    output = bytearray()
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
            output.extend(chunk)
            if len(output) > limit:
                raise PushError("{} output exceeds the size limit".format(os.path.basename(argv[0])))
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


def slurm_section(field, output, now):
    """Keep a result's metadata, its warnings (only the empty-queue one with its text) and allowlisted records."""
    result = json.loads(output)
    if not isinstance(result, dict):
        raise PushError("{} output is not a JSON object".format(field))
    # GPU Monitor rejects a result with errors, so it counts as a failed query, even after exit status 0.
    if result.get("errors"):
        raise PushError("{} output reports errors".format(field))
    rows = result.get(field)
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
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
    return {
        "at": now, "ok": True, "data_parser": _text(plugin.get("data_parser")), "cluster": _text(slurm.get("cluster")),
        "warnings": descriptions, "errors": 0, "rows": [keep(row, TREES[field]) for row in rows],
    }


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
        return json.loads(read_limited(path, limit).decode("utf-8"))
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


def _accounting(config, previous, attempted, now, env, from_dir):
    """Return the accounting section, when sacct last ran, and whether it failed in this round."""
    if from_dir is not None:
        path = os.path.join(from_dir, "sacct.txt")
        if not os.path.exists(path):
            return None, None, False
        return {"at": now, "ok": True, "text": read_limited(path, OUTPUT_LIMIT).decode("utf-8")}, None, False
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
        text = run_command(argv, config["command_timeout_seconds"], OUTPUT_LIMIT, env)
    except PushError as error:
        sys.stderr.write("gpumon-slurm-push: accounting collection failed: {}\n".format(error))
        at = previous.get("at") if isinstance(previous, dict) else None
        return {"at": at if type(at) is int else None, "ok": False}, now, True
    return {"at": now, "ok": True, "text": text}, now, False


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
    for field, argv in SLURM_COMMANDS:
        try:
            if from_dir is not None:
                text = read_limited(os.path.join(from_dir, field + ".json"), OUTPUT_LIMIT).decode("utf-8")
            else:
                command = (os.path.join(config["slurm_bin_dir"], argv[0]),) + argv[1:]
                text = run_command(command, config["command_timeout_seconds"], OUTPUT_LIMIT, env)
            sections[field] = slurm_section(field, text, now)
        except (PushError, OSError, ValueError) as error:
            detail = str(error) if isinstance(error, PushError) else type(error).__name__
            sys.stderr.write("gpumon-slurm-push: {} collection failed: {}\n".format(field, detail))
            sections[field] = _failed(previous.get(field))
            failures += 1
    # Timed when sacct would run, not when the round started, so slow queue queries do not shorten its interval.
    accounting, attempted, failed = _accounting(
        config, previous.get("accounting"), previous.get(ACCOUNTING_ATTEMPT), int(time.time()), env, from_dir)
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


def load_telemetry(path, now, max_age):
    """Keep the documented keys of a per-card digest; an unreadable digest is sent as failed."""
    try:
        data = read_json(path, MAX_JSON_BYTES)
        if not isinstance(data, dict) or not isinstance(data.get("nodes"), dict):
            raise PushError("telemetry is not an object with nodes")
        nodes = {}
        for name, cards in data["nodes"].items():
            if not isinstance(cards, list) or any(not isinstance(card, dict) for card in cards):
                raise PushError("telemetry cards must be lists of objects")
            nodes[name] = [dict((key, card[key]) for key in CARD_KEYS if key in card) for card in cards]
            if any(isinstance(item, (dict, list)) for card in nodes[name] for item in card.values()):
                raise PushError("telemetry card readings must be plain values")
        if sum(len(cards) for cards in nodes.values()) > MAX_TELEMETRY_CARDS:
            raise PushError("telemetry has more than {} cards".format(MAX_TELEMETRY_CARDS))
        if data.get("gres") is not None and not isinstance(data["gres"], str):
            raise PushError("telemetry gres must be a name")
    except PushError as error:
        sys.stderr.write("gpumon-slurm-push: telemetry not used: {}\n".format(error))
        return {"at": None, "ok": False, "nodes": {}}
    at = data.get("at") if type(data.get("at")) is int else None
    telemetry = {"at": at, "ok": data.get("ok") is True, "gres": data.get("gres"), "nodes": nodes}
    return _expire(telemetry, now, max_age)


def _clean(field, section):
    """Apply the allowlist and the warning filter again to a stored section, whoever wrote it."""
    at = section.get("at")
    clean = {"at": at if type(at) is int else None, "ok": section.get("ok") is True}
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


def build_envelope(config, sections, telemetry_path, now):
    if not isinstance(sections, dict):
        raise PushError("the sections file must be a JSON object")
    max_age = config["max_section_age_seconds"]
    kept = {}
    for field, _ in SLURM_COMMANDS:
        if isinstance(sections.get(field), dict):
            kept[field] = _expire(_clean(field, sections[field]), now, max_age)
    if isinstance(sections.get("accounting"), dict):
        kept["accounting"] = _expire(_clean("accounting", sections["accounting"]), now,
                                     max_age + config["accounting_interval_seconds"])
    envelope = {"kind": KIND, "version": 1, "cluster_id": config["cluster_id"], "collected_at": now,
                "sections": kept}
    if telemetry_path is not None:
        envelope["telemetry"] = load_telemetry(telemetry_path, now, max_age)
    return envelope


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
    }
    context = ssl.create_default_context(cafile=config["ca_file"])
    # No ambient proxy and no redirects: the signed body goes only to the configured address.
    opener = build_opener(ProxyHandler({}), NoRedirect(), HTTPSHandler(context=context))
    request = Request(config["url"], data=payload, headers=headers, method="POST")
    try:
        with opener.open(request, timeout=config["send_timeout_seconds"]) as response:
            status = response.getcode()
    except HTTPError as error:
        raise PushError("GPU Monitor answered {}".format(error.code))
    except (URLError, OSError, ValueError) as error:
        raise PushError("the request failed ({})".format(type(error).__name__))
    if status != 204:
        raise PushError("GPU Monitor answered {}".format(status))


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
    except (PushError, OSError) as error:
        detail = str(error) if isinstance(error, PushError) else type(error).__name__
        sys.stderr.write("gpumon-slurm-push: {} failed: {}\n".format(args.command, detail))
        return 1


if __name__ == "__main__":
    sys.exit(main())
