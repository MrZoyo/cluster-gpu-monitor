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
from gpumon.models import Settings, WebSettings


def wait_for(predicate):
    deadline = time.monotonic() + 3
    while not predicate():
        assert time.monotonic() < deadline
        time.sleep(0.005)


def test_single_flight_leaves_capacity_for_other_queries(monkeypatch):
    settings = Settings(web={"max_query_concurrency": 2, "query_queue_timeout_s": 0})
    cache = StatsCache(2)
    release = Event()
    calls = []

    class Store:
        def get_avg(self, window, scope, metric, now):
            calls.append(window)
            if window != "24h":
                assert release.wait(5)
            return [{"avg": 70}]

    store = Store()
    monkeypatch.setattr(routes, "get_store", lambda: store)
    monkeypatch.setattr(routes, "load_settings", lambda: settings)
    monkeypatch.setitem(routes.CACHES, "avg", cache)
    monkeypatch.setattr(routes.time, "time", lambda: 100)
    with ThreadPoolExecutor(max_workers=3) as pool:
        first = pool.submit(routes.metrics_avg, "12h", "host", "util_gpu")
        joined = pool.submit(routes.metrics_avg, "12h", "host", "util_gpu")
        try:
            wait_for(lambda: cache.info()["coalesced"] == 1)
            assert routes.metrics_avg("24h", "host", "util_gpu")["items"] == [{"avg": 70}]
            assert calls == ["12h", "24h"]
            other = pool.submit(routes.metrics_avg, "1w", "host", "util_gpu")
            wait_for(lambda: "1w" in calls)
            with pytest.raises(HTTPException) as busy:
                routes.metrics_avg("1m", "host", "util_gpu")
            assert busy.value.status_code == 503 and "Retry-After" in busy.value.headers
        finally:
            release.set()
        assert first.result() == joined.result()
        assert other.result()["items"] == first.result()["items"]


def test_failed_read_is_retryable_and_success_expires_at_bucket_boundary():
    calls = []
    cache = StatsCache(2)

    def load(*, now):
        calls.append(now)
        if len(calls) == 1:
            raise ValueError("unavailable")
        return now

    web = WebSettings(stats_cache_ttl_s=15)
    with pytest.raises(ValueError):
        cache.get(web, load, now=100)
    assert cache.get(web, load, now=101) == cache.get(web, load, now=104) == 90
    assert cache.get(web, load, now=105) == 105
    assert calls == [90, 90, 105]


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
