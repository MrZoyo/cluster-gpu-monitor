"""Concurrency, error recovery and privacy of the optional query diagnostics."""
from concurrent.futures import ThreadPoolExecutor
from threading import Event
import time

import pytest
from fastapi import FastAPI, HTTPException
from fastapi.testclient import TestClient

from gpumon.api import diagnostics, routes
from gpumon.api.app import create_app
from gpumon.api.stats_cache import StatsCache
from gpumon.models import WebSettings


def wait_for(predicate):
    deadline = time.monotonic() + 3
    while not predicate():
        assert time.monotonic() < deadline
        time.sleep(0.005)


@pytest.mark.parametrize("fail", [False, True])
def test_one_query_for_concurrent_misses_and_no_sticky_failure(fail):
    cache = StatsCache(2)
    web = WebSettings()
    calls = []
    unblock = Event()

    def load(key, *, now):
        calls.append((key, now))
        if key == "slow":
            assert unblock.wait(5)
            if fail:
                raise ValueError("failure")
        return key

    with ThreadPoolExecutor(max_workers=5) as pool:
        futures = [pool.submit(cache.get, web, load, "slow", now=100) for _ in range(4)]
        try:
            wait_for(lambda: cache.info()["coalesced"] == 3)
            assert pool.submit(cache.get, web, load, "fast", now=100).result(timeout=1) == "fast"
            assert calls == [("slow", 90), ("fast", 90)]
        finally:
            unblock.set()
        for result in futures:
            if fail:
                with pytest.raises(ValueError):
                    result.result(timeout=2)
            else:
                assert result.result(timeout=2) == "slow"

    assert cache.info()["pending"] == 0
    failed = fail
    fail = False
    assert cache.get(web, load, "slow", now=104) == "slow"
    assert calls.count(("slow", 90)) == (2 if failed else 1)
    assert cache.info()["hits"] == (0 if failed else 1)
    assert cache.info()["entries"] == 2


def test_wait_timeout_does_not_cancel_or_replace_the_original_query():
    web = WebSettings(query_timeout_s=1)
    cache = StatsCache(1)
    release = Event()

    def load(*, now):
        assert release.wait(5)
        return now

    with ThreadPoolExecutor(max_workers=1) as pool:
        future = pool.submit(cache.get, web, load, now=100)
        try:
            wait_for(lambda: cache.info()["pending"] == 1)
            with pytest.raises(HTTPException) as exc:
                cache.get(web, load, now=102)
            assert exc.value.status_code == 503
        finally:
            release.set()
        assert future.result() == cache.get(web, load, now=103) == 90
        assert cache.info()["misses"] == 1


def test_disable_cache_and_evict_least_recently_used():
    cache = StatsCache(2)
    calls = []

    def load(name, *, now):
        calls.append((name, now))
        return 0

    web = WebSettings(stats_cache_ttl_s=0)
    for _ in range(2):
        cache.get(web, load, "uncached", now=100)
    assert calls == [("uncached", 100)] * 2
    assert not cache.info()["entries"]
    for key in ("a", "b", "a", "c", "b"):
        cache.get(WebSettings(), load, key, now=100)
    assert calls[-4:] == [(k, 90) for k in ("a", "b", "c", "b")]
    assert cache.info()["hit_rate"] == .2
    assert cache.info()["entries"] == 2


def test_response_masking_does_not_mutate_shared_results(monkeypatch):
    class Store:
        def get_users_top(self, *args, **kwargs):
            return [{"username": "alice"}]

    store = Store()
    monkeypatch.setattr(routes, "get_store", lambda: store)
    monkeypatch.setattr(routes, "_inactive_host_keys", set)
    monkeypatch.setattr(routes, "mask_username", lambda s: s + "*")
    monkeypatch.setattr(routes.time, "time", lambda: 100)
    for _ in range(2):
        assert routes.users_top("24h", "gpu_hours", 10, None)["items"] == [{"username": "alice*"}]


def test_opt_in_and_template_names_only():
    assert not WebSettings().enable_query_stats
    assert TestClient(create_app()).get(diagnostics.PATH).status_code == 404
    client = TestClient(create_app(enable_query_stats=True))
    assert client.get("/api/live").status_code == 200
    assert "/api/live" in client.get(diagnostics.PATH).json()["routes"]

    app = FastAPI()
    diagnostics.install(app)

    @app.get("/api/resource/{name}")
    def resource(name: str):
        raise HTTPException(503, name)

    client = TestClient(app)
    assert client.get("/api/resource/private-label?job=private-id").status_code == 503
    assert client.get("/api/not-found").status_code == 404
    response = client.get(diagnostics.PATH)
    assert response.headers["cache-control"] == "no-store"
    assert "private" not in response.text
    report = response.json()
    assert set(report["routes"]) == {"/api/resource/{name}"}
    assert report["routes"]["/api/resource/{name}"]["errors_5xx"] == 1
    assert "hit_rate" in report["caches"]["series"]


def test_timing_window_is_bounded_and_p95_uses_nearest_rank():
    timings = diagnostics.Timings()
    timings.observe("/api/path", 9000, 500)
    for i in range(1, 257):
        timings.observe("/api/path", i, 200)
    assert timings.report()["/api/path"] == {
        "count": 256, "errors_5xx": 0, "p95_ms": 244, "mean_ms": 128.5,
    }
