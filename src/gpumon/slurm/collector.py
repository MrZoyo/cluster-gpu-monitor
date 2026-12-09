"""Pull controller snapshots into the monitoring host's independent local database."""
from __future__ import annotations

import argparse
import fcntl
import logging
import os
import time
from urllib.error import URLError
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

from .config import ClusterSettings, load_slurm_settings
from .model import MAX_SNAPSHOT_BYTES, Snapshot
from .store import SlurmStore

log = logging.getLogger(__name__)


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


def collect_once(store, settings) -> bool:
    success = True
    for cluster in settings.clusters:
        try:
            snapshot = fetch(cluster, settings.request_timeout_s, int(time.time()))
        except (OSError, ValueError, URLError) as exc:
            log.warning("Slurm snapshot fetch failed for %s (%s)", cluster.id, type(exc).__name__)
            store.mark_failure(cluster.id)
            success = False
        else:
            store.ingest(snapshot, cluster, settings)
    return success


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--once", action="store_true")
    args = parser.parse_args(argv)
    logging.basicConfig(level=logging.INFO)
    settings = load_slurm_settings()
    if not settings.enabled:
        log.error("Slurm monitoring is disabled")
        return 2
    store = SlurmStore(settings.db_path)
    store.path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = store.path.with_name(store.path.name + ".lock")
    with lock_path.open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            log.error("Another Slurm collector is running for this database")
            return 2
        store.init()
        if args.once:
            return 0 if collect_once(store, settings) else 1
        while True:
            started = time.monotonic()
            collect_once(store, settings)
            time.sleep(max(1, settings.poll_interval_s - (time.monotonic() - started)))


if __name__ == "__main__":
    raise SystemExit(main())
