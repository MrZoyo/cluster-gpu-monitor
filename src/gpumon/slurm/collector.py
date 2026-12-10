"""Pull controller snapshots, or receive pushed raw envelopes, into the monitoring host's local database."""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import hmac
import ipaddress
import logging
import os
import re
import socket
import threading
import time
import zlib
from collections import Counter
from contextlib import nullcontext
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import ThreadingMixIn
from urllib.error import URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from .config import ClusterSettings, SlurmSettings, load_slurm_settings
from .envelope import normalize, parse_envelope
from .model import MAX_SNAPSHOT_BYTES, Snapshot
from .source import SnapshotTooLarge
from .store import SlurmStore

log = logging.getLogger(__name__)

MAX_WIRE_BYTES = 2 * 1024 * 1024
MAX_CLOCK_SKEW_S = 120
MIN_SECRET_LENGTH = 32
REQUEST_DEADLINE_S = 30
# Connections whose requests are read at once; more are answered 503 and closed without a thread.
MAX_CONNECTIONS = 4
BUSY = b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
INGEST_PATH = re.compile(r"/ingest/slurm/([A-Za-z0-9][A-Za-z0-9_.-]{0,63})")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def _read(stream) -> bytes:
    data = stream.read(MAX_SNAPSHOT_BYTES + 1)
    if len(data) > MAX_SNAPSHOT_BYTES:
        raise ValueError("Slurm snapshot exceeded size limit")
    return data


def fetch(cluster: ClusterSettings, timeout: int, now: int) -> Snapshot:
    if cluster.replay_file is not None:
        with cluster.replay_file.open("rb") as file:
            data = _read(file)
    else:
        raw_url = cluster.source_url.rstrip("/")
        url = raw_url if raw_url.endswith("/v1/snapshot") else raw_url + "/v1/snapshot"
        headers = {"Accept": "application/json"}
        if cluster.token_env:
            bearer = os.environ.get(cluster.token_env)
            if not bearer or len(bearer) > 1024 or any(ch.isspace() for ch in bearer):
                raise ValueError("invalid or missing Slurm source token")
            headers["Authorization"] = "Bearer " + bearer
        # A redirect or ambient proxy must not forward the controller credential.
        with build_opener(ProxyHandler({}), NoRedirect()).open(Request(url, headers=headers), timeout=timeout) as response:
            data = _read(response)
    snapshot = Snapshot.model_validate_json(data)
    if snapshot.cluster_id != cluster.id or snapshot.collected_at > now + timeout + 30:
        raise ValueError("unexpected Slurm cluster or snapshot time")
    return snapshot


def collect_once(store, settings, *, lock=None) -> bool:
    """Pull every source_url and replay_file cluster once; inbox clusters are left to the receiver."""
    lock = lock or nullcontext()
    success = True
    for cluster in settings.clusters:
        if cluster.inbox:
            continue
        try:
            snapshot = fetch(cluster, settings.request_timeout_s, int(time.time()))
        except (OSError, ValueError, URLError) as exc:
            log.warning("Slurm snapshot fetch failed for %s (%s)", cluster.id, type(exc).__name__)
            with lock:
                store.mark_failure(cluster.id)
            success = False
        else:
            with lock:
                store.ingest(snapshot, cluster, settings)
    return success


class Rejected(Exception):
    def __init__(self, status: int):
        super().__init__(status)
        self.status = status


class Refused(Rejected):
    """Rejected before the signature held: counted, not logged per request, since anyone can send it."""


def signature(key: bytes, timestamp: str, cluster_id: str, body: bytes) -> str:
    """HMAC-SHA256 over the timestamp, the cluster ID and the SHA-256 of the body exactly as sent."""
    message = f"{timestamp}\n{cluster_id}\n{hashlib.sha256(body).hexdigest()}".encode()
    return hmac.new(key, message, hashlib.sha256).hexdigest()


def _secret(cluster: ClusterSettings) -> bytes | None:
    value = os.environ.get(cluster.secret_env or "", "")
    return value.encode() if len(value) >= MIN_SECRET_LENGTH else None


def _inflate(body: bytes, limit: int) -> bytes:
    """Decompress one gzip member without ever holding more than `limit` + 1 bytes of output."""
    inflater = zlib.decompressobj(16 + zlib.MAX_WBITS)
    output = bytearray()
    pending = body
    try:
        while pending and not inflater.eof:
            chunk = inflater.decompress(pending, limit + 1 - len(output))
            output += chunk
            if len(output) > limit:
                raise Rejected(413)
            if not chunk and inflater.unconsumed_tail == pending:
                break  # No progress: the stream is malformed, and the checks below reject it.
            pending = inflater.unconsumed_tail
        output += inflater.flush(limit + 1 - len(output)) if not inflater.eof else b""
    except zlib.error:
        raise Rejected(422) from None
    if len(output) > limit:
        raise Rejected(413)
    if not inflater.eof or inflater.unused_data:
        raise Rejected(422)
    return bytes(output)


class Inbox:
    """Receive signed raw envelopes for inbox clusters on a loopback port.

    Up to MAX_CONNECTIONS requests are read at once, each on its own thread, so a slow client
    holds only its own slot. Only one envelope at a time is decompressed, parsed, normalized and
    stored, and every database write, including those of the pull loop, takes `lock`, so the
    store keeps a single writer.
    """

    def __init__(self, store: SlurmStore, settings: SlurmSettings, *, lock=None, port: int | None = None):
        self.store = store
        self.settings = settings
        # Lock order wherever several are held: _work, then lock (the store's writer), then _state.
        self.lock = lock or threading.Lock()
        self.clusters = {cluster.id: cluster for cluster in settings.clusters if cluster.inbox}
        self.port = settings.inbox_port if port is None else port
        started = time.monotonic()
        self._accepted = dict.fromkeys(self.clusters, started)
        self._marked = dict.fromkeys(self.clusters, started)
        self._state = threading.Lock()
        self._work = threading.Lock()
        self._refused: Counter[int] = Counter()
        self.server: HTTPServer | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> int:
        """Bind and serve in a background thread; return the bound port."""
        for cluster in self.clusters.values():
            if _secret(cluster) is None:
                log.warning("Slurm inbox %s has no usable secret in %s", cluster.id, cluster.secret_env)
        handler = type("Handler", (InboxHandler,), {"inbox": self})
        family = socket.AF_INET6 if ipaddress.ip_address(self.settings.inbox_host).version == 6 else socket.AF_INET
        self.server = InboxServer((self.settings.inbox_host, self.port), handler, family=family)
        self._thread = threading.Thread(target=self.server.serve_forever, name="slurm-inbox", daemon=True)
        self._thread.start()
        return self.server.server_address[1]

    def close(self) -> None:
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
            self._thread.join(timeout=5)

    def accepted(self, cluster_id: str) -> None:
        with self._state:
            self._accepted[cluster_id] = time.monotonic()

    def check_stale(self, now: float | None = None) -> list[str]:
        """Mark each inbox cluster without an accepted envelope for stale_after_s, once per period.

        Return the clusters marked; one whose mark could not be stored is tried again at the next check.
        """
        period = self.settings.stale_after_s
        marked = []
        # Under the writer lock, which an accepted push holds until its acceptance is recorded, the
        # decision cannot go stale before the mark is written.
        with self.lock:
            now = time.monotonic() if now is None else now
            with self._state:
                due = [cluster_id for cluster_id, at in self._accepted.items()
                       if now - at >= period and now - self._marked[cluster_id] >= period]
            for cluster_id in due:
                log.warning("No Slurm envelope accepted for %s in %s s", cluster_id, period)
                try:
                    self.store.mark_failure(cluster_id)
                except Exception as exc:  # noqa: BLE001 - the collector loop must go on
                    log.error("Slurm inbox %s could not be marked failed (%s)", cluster_id, type(exc).__name__)
                    continue
                with self._state:
                    self._marked[cluster_id] = now
                marked.append(cluster_id)
        return marked

    def refused(self, status: int) -> None:
        log.debug("Slurm push refused before authentication with %s", status)
        with self._state:
            self._refused[status] += 1

    def report_refused(self) -> None:
        """Log one line for the requests refused before authentication since the last report."""
        with self._state:
            counts, self._refused = self._refused, Counter()
        if counts:
            log.warning("Refused %s unauthenticated Slurm push requests (%s)", counts.total(),
                        ", ".join(f"{status}: {count}" for status, count in sorted(counts.items())))

    def receive(self, cluster_id: str, headers, read_body) -> int:
        """Check, verify, normalize and store one request; return the HTTP status.

        Raises Refused for a request refused before its signature holds.
        """
        cluster = self.clusters.get(cluster_id)
        if cluster is None:
            raise Refused(404)
        length = headers.get("Content-Length", "")
        if headers.get("Transfer-Encoding") or not re.fullmatch(r"[0-9]{1,9}", length):
            raise Refused(411)
        if int(length) > MAX_WIRE_BYTES:
            raise Refused(413)
        timestamp = headers.get("X-Gpumon-Timestamp", "")
        supplied = headers.get("X-Gpumon-Signature", "")
        key = _secret(cluster)
        # A clock off by more than MAX_CLOCK_SKEW_S and a wrong key both give 401.
        if (key is None or not re.fullmatch(r"[0-9]{1,12}", timestamp)
                or not re.fullmatch(r"[0-9a-fA-F]{64}", supplied)
                or abs(time.time() - int(timestamp)) > MAX_CLOCK_SKEW_S):
            raise Refused(401)
        body = read_body(int(length))
        # Nothing in the body is decompressed or parsed before the signature holds.
        if not hmac.compare_digest(signature(key, timestamp, cluster_id, body), supplied.lower()):
            raise Refused(401)
        encoding = headers.get("Content-Encoding", "identity").strip().lower()
        if encoding not in ("gzip", "identity"):
            return 415
        # Bounded here: MAX_CONNECTIONS wire bodies of MAX_WIRE_BYTES being read, and one envelope at a
        # time beyond that. Its JSON is at most MAX_SNAPSHOT_BYTES with at most MAX_JSON_CONTAINERS and
        # MAX_JSON_SEPARATORS (checked before parsing) and MAX_TELEMETRY_CARDS; raw strings over
        # MAX_FIELD_CHARS are not split; job hostlists and cards stay within their budgets. No total in
        # bytes is enforced. Measured on macOS for the largest accepted envelopes (1024 nodes with 5000
        # jobs and 8192 cards, or 3500 jobs and 16384 cards), parse to storage: about 250 MiB peak RSS,
        # of which about 45 MiB is the idle process, and about 115 MiB traced by tracemalloc.
        with self._work:
            return self._store(cluster, body, encoding == "gzip")

    def _store(self, cluster: ClusterSettings, body: bytes, compressed: bool) -> int:
        if compressed:
            body = _inflate(body, MAX_SNAPSHOT_BYTES)
        elif len(body) > MAX_SNAPSHOT_BYTES:
            return 413
        try:
            envelope = parse_envelope(body)
            if envelope.cluster_id != cluster.id:
                return 422
            snapshot = normalize(envelope, cluster, int(time.time()))
        except SnapshotTooLarge as exc:
            log.warning("Slurm envelope for %s is too large: %s", cluster.id, exc)  # Fixed text, no content.
            return 413
        except (ValueError, RecursionError):
            return 422
        with self.lock:
            stored = self.store.ingest(snapshot, cluster, self.settings)
            if stored:
                self.accepted(cluster.id)
        return 204 if stored else 409


class InboxServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True
    block_on_close = False

    def __init__(self, address, handler, *, family: int):
        self.address_family = family
        self._slots = threading.BoundedSemaphore(MAX_CONNECTIONS)
        super().__init__(address, handler)

    def process_request(self, request, client_address):
        if not self._slots.acquire(blocking=False):
            try:
                request.setblocking(False)
                request.send(BUSY)
            except OSError:
                pass
            self.shutdown_request(request)
            return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self._slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._slots.release()

    def handle_error(self, request, client_address):
        log.warning("Slurm inbox connection failed")


class InboxHandler(BaseHTTPRequestHandler):
    inbox: Inbox
    timeout = 10  # Per socket operation; the deadline below bounds the whole connection.

    def version_string(self) -> str:
        return "gpumon"

    def setup(self):
        super().setup()
        self._deadline = threading.Timer(REQUEST_DEADLINE_S, self._expire)
        self._deadline.daemon = True
        self._deadline.start()

    def finish(self):
        self._deadline.cancel()
        super().finish()

    def _expire(self):
        try:
            self.connection.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def log_message(self, format, *args):  # noqa: A002 - the base class names it so
        pass  # Requests are logged below by cluster and outcome only.

    def _reply(self, status: int) -> None:
        self.close_connection = True
        self.send_response(status)
        if status == 401:
            self.send_header("WWW-Authenticate", "HMAC-SHA256")
        self.send_header("Content-Length", "0")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Connection", "close")
        self.end_headers()

    def _read_body(self, length: int) -> bytes:
        data = self.rfile.read(length)
        if len(data) != length:
            raise Refused(400)
        return data

    def do_POST(self):
        match = INGEST_PATH.fullmatch(self.path)
        if not match:
            self.inbox.refused(404)
            self._reply(404)
            return
        cluster_id = match[1]
        try:
            status = self.inbox.receive(cluster_id, self.headers, self._read_body)
        except Refused as refused:
            self.inbox.refused(refused.status)
            self._reply(refused.status)
            return
        except Rejected as rejected:
            status = rejected.status
        except (OSError, TimeoutError):
            self.inbox.refused(0)  # The body was never read whole, so its signature never held.
            return
        except Exception as exc:  # noqa: BLE001 - never echo request content, only the failure type
            log.error("Slurm envelope for %s failed (%s)", cluster_id, type(exc).__name__)
            status = 500
        if status != 204:
            log.warning("Slurm envelope for %s rejected with %s", cluster_id, status)
        self._reply(status)

    def _not_allowed(self):
        status = 405 if INGEST_PATH.fullmatch(self.path) else 404
        self.inbox.refused(status)
        self._reply(status)

    do_GET = do_HEAD = do_PUT = do_PATCH = do_DELETE = do_OPTIONS = _not_allowed


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--once", action="store_true", help="pull source_url and replay_file clusters once")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO)
    settings = load_slurm_settings()
    if not settings.enabled:
        log.error("Slurm monitoring is disabled")
        return 2
    store = SlurmStore(settings.db_path)
    store.path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = store.path.with_name(store.path.name + ".lock")
    pulled = [cluster for cluster in settings.clusters if not cluster.inbox]
    with lock_path.open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            log.error("Another Slurm collector is running for this database")
            return 2
        store.init()
        if args.once:
            if not pulled:
                log.error("--once only pulls source_url and replay_file clusters; "
                          "inbox clusters need the long-running collector to receive envelopes")
                return 2
            return 0 if collect_once(store, settings) else 1
        writes = threading.Lock()
        inbox = None
        if len(pulled) < len(settings.clusters):
            inbox = Inbox(store, settings, lock=writes)
            try:
                port = inbox.start()
            except OSError as exc:
                log.error("Slurm inbox could not listen on %s (%s)", settings.inbox_host, type(exc).__name__)
                return 2
            log.info("Slurm inbox listening on %s port %s", settings.inbox_host, port)
        while True:
            started = time.monotonic()
            if pulled:
                collect_once(store, settings, lock=writes)
            if inbox is not None:
                inbox.check_stale()
                inbox.report_refused()
            time.sleep(max(1, settings.poll_interval_s - (time.monotonic() - started)))


if __name__ == "__main__":
    raise SystemExit(main())
