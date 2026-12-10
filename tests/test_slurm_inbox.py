"""Push mode: the collector's signed loopback receiver and its watchdog."""
import gzip
import hashlib
import hmac
import http.client
import json
import math
import time
import zlib

import pytest

from gpumon.slurm import collector
from gpumon.slurm import source as source_module
from gpumon.slurm.collector import Inbox, main
from gpumon.slurm.config import ClusterSettings, SlurmSettings
from gpumon.slurm.store import SlurmStore
from test_slurm_envelope import CLUSTER, SHARED_KEY, _assigned, _cards, _inbox_cluster, _raw, _telemetry
from test_slurm_source import _job
from test_slurm_monitor import example_snapshot


# ── Receiver ────────────────────────────────────────────────────────────────


@pytest.fixture
def inbox(tmp_path, monkeypatch):
    monkeypatch.setenv("GPUMON_TEST_PUSH_SECRET", SHARED_KEY)
    settings = SlurmSettings(enabled=True, db_path=tmp_path / "slurm.db", clusters=[
        _inbox_cluster(card_memory=False),
        ClusterSettings(id="pulled", name="Pulled", replay_file=tmp_path / "pulled.json"),
    ])
    store = SlurmStore(settings.db_path)
    store.init()
    receiver = Inbox(store, settings, port=0)
    port = receiver.start()
    yield receiver, store, port
    receiver.close()


def _post(port, body, *, cluster=CLUSTER, timestamp=None, key=SHARED_KEY, gzip_body=True, headers=None,
          path=None, method="POST", sign_cluster=None):
    payload = gzip.compress(body) if gzip_body else body
    timestamp = str(int(time.time()) if timestamp is None else timestamp)
    message = f"{timestamp}\n{sign_cluster or cluster}\n{hashlib.sha256(payload).hexdigest()}".encode()
    sent = {"X-Gpumon-Timestamp": timestamp,
            "X-Gpumon-Signature": hmac.new(key.encode(), message, hashlib.sha256).hexdigest(),
            "Content-Type": "application/json", **({"Content-Encoding": "gzip"} if gzip_body else {})}
    sent.update(headers or {})
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        connection.request(method, path or f"/ingest/slurm/{cluster}", body=payload, headers=sent)
        response = connection.getresponse()
        return response.status, response.read()
    finally:
        connection.close()


def _live(**kwargs):
    now = int(time.time())
    raw = _raw(collected_at=now, telemetry=_telemetry({"node001": _cards(4, memory=False, sampled_at=now)}, at=now),
               **kwargs)
    for section in raw["sections"].values():
        section["at"] = now
    return raw


def test_receiver_accepts_a_signed_envelope_and_rejects_its_replay(inbox):
    receiver, store, port = inbox
    raw = _live()
    body = json.dumps(raw).encode()
    assert _post(port, body) == (204, b"")
    snapshot, failed, _ = store.latest(CLUSTER)
    assert snapshot.collected_at == raw["collected_at"] and not failed
    assert snapshot.sources["telemetry"].state == "ok" and _assigned(snapshot) == {"41": [("node001", 0), ("node001", 3)]}
    assert _post(port, body) == (409, b"")
    older = dict(raw, collected_at=raw["collected_at"] - 5)
    assert _post(port, json.dumps(older).encode())[0] == 409
    assert _post(port, json.dumps(dict(raw, collected_at=raw["collected_at"] + 1)).encode(), gzip_body=False)[0] == 204


@pytest.mark.parametrize(("kwargs", "status"), [
    ({"key": "another-shared-key-of-enough-length-0000000"}, 401),
    ({"timestamp": int(time.time()) - 121}, 401),
    ({"timestamp": int(time.time()) + 600}, 401),
    ({"headers": {"X-Gpumon-Signature": "abc"}}, 401),
    ({"headers": {"X-Gpumon-Timestamp": "soon"}}, 401),
    ({"cluster": "pulled"}, 404),
    ({"cluster": "unknown"}, 404),
    ({"path": f"/ingest/slurm/{CLUSTER}?x=1"}, 404),
    ({"path": "/v1/snapshot"}, 404),
    ({"method": "GET"}, 405),
    ({"method": "PUT"}, 405),
    ({"headers": {"Content-Encoding": "br"}}, 415),
])
def test_receiver_rejects_bad_requests(inbox, kwargs, status):
    receiver, store, port = inbox
    assert _post(port, json.dumps(_live()).encode(), **kwargs) == (status, b"")
    assert store.latest(CLUSTER)[0] is None


def test_unauthenticated_requests_are_summarized_not_logged_each(inbox, caplog):
    import logging

    receiver, _, port = inbox
    caplog.set_level(logging.DEBUG, logger="gpumon.slurm.collector")
    body = json.dumps(_live()).encode()
    assert _post(port, body, key="another-shared-key-of-enough-length-0000000")[0] == 401
    assert _post(port, body, cluster="made-up-name")[0] == 404
    assert _post(port, body, path="/elsewhere")[0] == 404
    assert not [record for record in caplog.records if record.levelno >= logging.WARNING]
    assert "made-up-name" not in caplog.text
    receiver.report_refused()
    summary = [record.getMessage() for record in caplog.records if record.levelno >= logging.WARNING]
    assert summary == ["Refused 3 unauthenticated Slurm push requests (401: 1, 404: 2)"]
    receiver.report_refused()
    assert len([record for record in caplog.records if record.levelno >= logging.WARNING]) == 1
    # Once the signature holds, a rejection is logged with its cluster.
    assert _post(port, json.dumps(dict(_live(), cluster_id="pulled")).encode())[0] == 422
    assert f"Slurm envelope for {CLUSTER} rejected with 422" in caplog.text


def test_receiver_rejects_a_missing_secret(inbox, monkeypatch):
    _, store, port = inbox
    monkeypatch.setenv("GPUMON_TEST_PUSH_SECRET", "short")
    assert _post(port, json.dumps(_live()).encode(), key="short")[0] == 401
    monkeypatch.delenv("GPUMON_TEST_PUSH_SECRET")
    assert _post(port, json.dumps(_live()).encode())[0] == 401


def test_receiver_checks_the_envelope_cluster_and_content(inbox):
    _, store, port = inbox
    other = dict(_live(), cluster_id="pulled")
    assert _post(port, json.dumps(other).encode())[0] == 422
    assert _post(port, b"{not json")[0] == 422
    assert _post(port, b"[" * 100_000 + b"]" * 100_000)[0] == 422
    assert _post(port, json.dumps(dict(_live(), collected_at=int(time.time()) + 600)).encode())[0] == 422
    broken = _live()
    del broken["sections"]["jobs"]
    assert _post(port, json.dumps(broken).encode())[0] == 422
    # A truncated gzip stream, signed as sent, is still unreadable.
    payload = gzip.compress(json.dumps(_live()).encode())[:-12]
    assert _post(port, payload, gzip_body=False, headers={"Content-Encoding": "gzip"})[0] == 422
    assert store.latest(CLUSTER)[0] is None


def test_receiver_bounds_wire_and_decompressed_size(inbox, monkeypatch):
    _, store, port = inbox
    bomb = b'{"kind":"' + b" " * (64 * 1024 * 1024) + b'"}'
    assert len(gzip.compress(bomb)) < collector.MAX_WIRE_BYTES
    assert _post(port, bomb)[0] == 413
    # The declared length is checked before the body is read, so an oversized body is never received.
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    connection.putrequest("POST", f"/ingest/slurm/{CLUSTER}")
    connection.putheader("Content-Length", str(collector.MAX_WIRE_BYTES + 1))
    connection.endheaders()
    assert connection.getresponse().status == 413
    connection.close()
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    connection.putrequest("POST", f"/ingest/slurm/{CLUSTER}", skip_accept_encoding=True)
    connection.putheader("Transfer-Encoding", "chunked")
    connection.endheaders()
    assert connection.getresponse().status == 411
    connection.close()
    monkeypatch.setattr(source_module, "MAX_SNAPSHOT_BYTES", 256)
    assert _post(port, json.dumps(_live()).encode())[0] == 413
    assert store.latest(CLUSTER)[0] is None


def test_receiver_rejects_job_hostlists_beyond_the_expansion_budget(inbox):
    _, store, port = inbox
    every_node = "n" * 100 + "[0001-1024]"
    jobs = [_job(job_id, nodes=every_node, gres_detail=[],
                 job_resources={"nodes": {"list": every_node, "count": 1024}, "cpus": 16}) for job_id in range(1, 5001)]
    body = json.dumps(_live(jobs=jobs)).encode()
    assert len(gzip.compress(body)) < collector.MAX_WIRE_BYTES
    assert _post(port, body)[0] == 413
    assert store.latest(CLUSTER)[0] is None


def test_receiver_refuses_a_hostile_structure_with_413(inbox):
    from gpumon.slurm.envelope import MAX_JSON_CONTAINERS
    from test_slurm_envelope import _hostile

    _, store, port = inbox
    assert _post(port, _hostile(b"[]", MAX_JSON_CONTAINERS + 1))[0] == 413
    assert store.latest(CLUSTER)[0] is None


def test_inflate_never_exceeds_the_limit():
    data = gzip.compress(b"\0" * 10_000_000)
    with pytest.raises(collector.Rejected) as rejected:
        collector._inflate(data, 1000)
    assert rejected.value.status == 413
    assert collector._inflate(gzip.compress(b"x" * 1000), 1000) == b"x" * 1000
    for broken in (b"not gzip", gzip.compress(b"x") + b"trailing", zlib.compress(b"x")):
        with pytest.raises(collector.Rejected):
            collector._inflate(broken, 1000)


def test_stalled_client_does_not_hold_the_receiver(inbox, monkeypatch):
    import socket

    _, _, port = inbox
    monkeypatch.setattr(collector.InboxHandler, "timeout", 0.5)
    stalled = socket.create_connection(("127.0.0.1", port))
    try:
        stalled.sendall(b"POST /ingest/slurm/example-slurm HTTP/1.1\r\nContent-Length: 100\r\n")
        time.sleep(1)
        assert _post(port, json.dumps(_live()).encode())[0] == 204
    finally:
        stalled.close()


def _dripping(port):
    """A connection that passes the header checks with any signature, then stops sending its body."""
    import socket

    stalled = socket.create_connection(("127.0.0.1", port))
    stalled.sendall(f"POST /ingest/slurm/{CLUSTER} HTTP/1.1\r\nContent-Length: 100\r\n"
                    f"X-Gpumon-Timestamp: {int(time.time())}\r\nX-Gpumon-Signature: {'0' * 64}\r\n\r\n"
                    "0123456789".encode())
    return stalled


def test_a_dripping_body_does_not_delay_a_request_on_another_connection(inbox):
    _, _, port = inbox
    stalled = _dripping(port)
    try:
        time.sleep(0.3)
        started = time.monotonic()
        assert _post(port, json.dumps(_live()).encode())[0] == 204
        assert time.monotonic() - started < 3
    finally:
        stalled.close()


def test_connections_beyond_the_limit_are_refused_at_once(inbox):
    _, _, port = inbox
    stalled = [_dripping(port) for _ in range(collector.MAX_CONNECTIONS)]
    try:
        time.sleep(0.3)
        extra = __import__("socket").create_connection(("127.0.0.1", port), timeout=3)
        started = time.monotonic()
        try:
            reply = extra.recv(1024)
        except ConnectionResetError:
            reply = b""
        finally:
            extra.close()
        assert time.monotonic() - started < 2
        assert reply == b"" or reply.startswith(b"HTTP/1.1 503 ")
    finally:
        for connection in stalled:
            connection.close()
    # Closed connections give their slots back.
    deadline = time.monotonic() + 3
    while (status := _post(port, json.dumps(_live()).encode())[0]) != 204 and time.monotonic() < deadline:
        time.sleep(0.1)
    assert status == 204


# A clock reading for which (reading + 600) - reading is 599.9999999999999 in floating point.
UNLUCKY_CLOCK = 686.2866638113579


def _settle(receiver):
    """Set the receiver's clocks to a whole second just behind now, so `start + period` is exact.

    A raw monotonic reading plus the period, minus the reading, can come out just under the period;
    being behind now keeps a later real acceptance newer than `start`.
    """
    start = float(math.floor(time.monotonic()) - 1)
    for cluster_id in receiver._accepted:
        receiver._accepted[cluster_id] = receiver._marked[cluster_id] = start
    return start


def test_watchdog_marks_an_inbox_cluster_once_per_stale_period(tmp_path, monkeypatch):
    monkeypatch.setattr(time, "monotonic", lambda: UNLUCKY_CLOCK)
    settings = SlurmSettings(enabled=True, db_path=tmp_path / "slurm.db", clusters=[_inbox_cluster()])
    store = SlurmStore(settings.db_path)
    store.init()
    receiver = Inbox(store, settings, port=0)
    start = _settle(receiver)
    assert receiver.check_stale(start + 10) == []
    assert receiver.check_stale(start + settings.stale_after_s - 1) == []
    assert receiver.check_stale(start + settings.stale_after_s) == [CLUSTER]
    assert receiver.check_stale(start + settings.stale_after_s + 10) == []
    assert receiver.check_stale(start + 2 * settings.stale_after_s) == [CLUSTER]
    assert store.latest(CLUSTER)[1] is True
    receiver.accepted(CLUSTER)
    assert receiver.check_stale(time.monotonic() + 10) == []


def test_watchdog_survives_a_storage_error_and_retries(tmp_path, monkeypatch, caplog):
    import sqlite3

    settings = SlurmSettings(enabled=True, db_path=tmp_path / "slurm.db", clusters=[_inbox_cluster()])
    store = SlurmStore(settings.db_path)
    store.init()
    receiver = Inbox(store, settings, port=0)
    stale = _settle(receiver) + settings.stale_after_s
    original = store.mark_failure

    def locked(cluster_id):
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(store, "mark_failure", locked)
    assert receiver.check_stale(stale) == []
    assert "OperationalError" in caplog.text
    monkeypatch.setattr(store, "mark_failure", original)
    # The failed mark is retried at the next check, not a whole period later.
    assert receiver.check_stale(stale + 1) == [CLUSTER]
    assert store.latest(CLUSTER)[1] is True


class _Gate:
    """A write lock that signals once a second caller is waiting for it."""

    def __init__(self):
        import threading

        self._lock = threading.Lock()
        self._entries = 0
        self.contended = threading.Event()

    def __enter__(self):
        self._entries += 1
        if self._entries >= 2:
            self.contended.set()
        self._lock.acquire()

    def __exit__(self, *exc):
        self._lock.release()


def test_watchdog_does_not_mark_a_cluster_whose_push_is_being_stored(tmp_path, monkeypatch):
    import threading

    monkeypatch.setenv("GPUMON_TEST_PUSH_SECRET", SHARED_KEY)
    settings = SlurmSettings(enabled=True, db_path=tmp_path / "slurm.db", clusters=[_inbox_cluster(card_memory=False)])
    store = SlurmStore(settings.db_path)
    store.init()
    gate = _Gate()
    receiver = Inbox(store, settings, lock=gate, port=0)
    _settle(receiver)
    port = receiver.start()
    ingesting = threading.Event()
    original = store.ingest

    def ingest(*args):
        ingesting.set()
        assert gate.contended.wait(5)  # The watchdog now waits for the write lock this push holds.
        return original(*args)

    monkeypatch.setattr(store, "ingest", ingest)
    marked = []

    def watchdog():
        assert ingesting.wait(5)
        marked.extend(receiver.check_stale(receiver._accepted[CLUSTER] + settings.stale_after_s))

    thread = threading.Thread(target=watchdog)
    thread.start()
    try:
        assert _post(port, json.dumps(_live()).encode())[0] == 204
        thread.join(5)
    finally:
        receiver.close()
    assert not thread.is_alive() and marked == []
    assert store.latest(CLUSTER)[1] is False


def test_once_refuses_inbox_only_configuration(tmp_path, monkeypatch, caplog):
    path = tmp_path / "slurm.toml"
    path.write_text(f'enabled = true\ndb_path = "{tmp_path / "slurm.db"}"\n[[clusters]]\nid = "pilot"\n'
                    'name = "Pilot"\ninbox = true\nsecret_env = "SHARED_KEY"\n')
    monkeypatch.setenv("GPUMON_SLURM_CONFIG", str(path))
    assert main(["--once"]) == 2
    assert "inbox clusters need the long-running collector" in caplog.text


def test_pull_loop_skips_inbox_clusters(tmp_path):
    from gpumon.slurm.collector import collect_once

    ts = int(time.time())
    replay = tmp_path / "pulled.json"
    replay.write_text(json.dumps(example_snapshot(ts, "pulled")))
    settings = SlurmSettings(enabled=True, db_path=tmp_path / "slurm.db", clusters=[
        _inbox_cluster(), ClusterSettings(id="pulled", name="Pulled", replay_file=replay)])
    store = SlurmStore(settings.db_path)
    store.init()
    assert collect_once(store, settings)
    assert store.latest("pulled")[0] is not None and store.latest(CLUSTER) == (None, False, {})


# ── Guards for receiver properties ──────────────────────────────────────────


def test_the_signature_holds_before_anything_is_decompressed(inbox, monkeypatch):
    _, _, port = inbox
    inflated = []
    original = collector._inflate
    monkeypatch.setattr(collector, "_inflate", lambda body, limit: inflated.append(1) or original(body, limit))
    body = json.dumps(_live()).encode()
    assert _post(port, body, key="another-shared-key-of-enough-length-0000000")[0] == 401
    assert inflated == []
    assert _post(port, body)[0] == 204 and inflated == [1]


def test_one_envelope_is_processed_at_a_time(inbox, monkeypatch):
    import threading

    _, _, port = inbox
    active, most = [0], [0]
    original = collector.normalize

    def slow(*args):
        active[0] += 1
        most[0] = max(most[0], active[0])
        time.sleep(0.3)
        active[0] -= 1
        return original(*args)

    monkeypatch.setattr(collector, "normalize", slow)
    first = _live()
    second = dict(_live(), collected_at=first["collected_at"] + 1)
    results = []
    threads = [threading.Thread(target=lambda raw=raw: results.append(_post(port, json.dumps(raw).encode())[0]))
               for raw in (first, second)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(5)
    # Whichever arrives second is 409 if it is the older one; either way they never overlap.
    assert len(results) == 2 and 204 in results and set(results) <= {204, 409} and most[0] == 1


def test_a_replay_is_not_counted_as_accepted(inbox):
    receiver, _, port = inbox
    body = json.dumps(_live()).encode()
    assert _post(port, body)[0] == 204
    receiver._accepted[CLUSTER] = 0.0
    assert _post(port, body)[0] == 409
    assert receiver._accepted[CLUSTER] == 0.0


def test_a_storage_error_answers_500_and_releases_the_lock_and_slot(inbox, monkeypatch):
    receiver, store, port = inbox
    original = store.ingest

    def broken(*args):
        raise RuntimeError("disk")

    monkeypatch.setattr(store, "ingest", broken)
    for _ in range(collector.MAX_CONNECTIONS + 1):
        assert _post(port, json.dumps(_live()).encode())[0] == 500
    assert receiver.lock.acquire(blocking=False)
    receiver.lock.release()
    monkeypatch.setattr(store, "ingest", original)
    assert _post(port, json.dumps(_live()).encode())[0] == 204


def test_a_signature_for_another_cluster_is_refused(tmp_path, monkeypatch):
    monkeypatch.setenv("GPUMON_TEST_PUSH_SECRET", SHARED_KEY)
    settings = SlurmSettings(enabled=True, db_path=tmp_path / "slurm.db", clusters=[
        _inbox_cluster(card_memory=False), _inbox_cluster(id="second", card_memory=False)])
    store = SlurmStore(settings.db_path)
    store.init()
    receiver = Inbox(store, settings, port=0)
    port = receiver.start()
    try:
        # Both clusters share the secret, so only the signed cluster ID tells the requests apart.
        body = json.dumps(_live()).encode()
        assert _post(port, body, cluster="second", sign_cluster=CLUSTER)[0] == 401
        assert store.latest("second")[0] is None
    finally:
        receiver.close()
