"""Opt-in in-memory API timings. Never use request paths or arguments as labels."""
from __future__ import annotations

from collections import defaultdict, deque
from math import ceil
from threading import Lock
from time import perf_counter

from fastapi import FastAPI, Response
from fastapi.routing import APIRoute

from .stats_cache import CACHES

SAMPLE_LIMIT = 256
PATH = "/api/query-stats"


class Timings:
    def __init__(self):
        self._lock = Lock()
        self._samples = defaultdict(lambda: deque(maxlen=SAMPLE_LIMIT))

    def observe(self, route: str, elapsed_ms: float, status: int) -> None:
        with self._lock:
            self._samples[route].append((elapsed_ms, status))

    def report(self) -> dict:
        with self._lock:
            samples = {key: list(window) for key, window in self._samples.items()}
        result = {}
        for route, window in samples.items():
            timings = sorted(ms for ms, _ in window)
            count = len(timings)
            result[route] = {
                "count": count, "errors_5xx": sum(code >= 500 for _, code in window),
                "mean_ms": round(sum(timings) / count, 3),
                "p95_ms": round(timings[ceil(0.95 * count) - 1], 3),
            }
        return result


class _TimingMiddleware:
    def __init__(self, app, timings: Timings):
        self.app, self.timings = app, timings

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or not scope["path"].startswith("/api/") or scope["path"] == PATH:
            return await self.app(scope, receive, send)
        started = perf_counter()
        status = 500

        async def send_response(message):
            nonlocal status
            if message["type"] == "http.response.start":
                status = message["status"]
            await send(message)

        try:
            await self.app(scope, receive, send_response)
        finally:
            route = scope.get("route")
            if isinstance(route, APIRoute):
                self.timings.observe(route.path, 1000 * (perf_counter() - started), status)


def install(app: FastAPI) -> None:
    timings = Timings()
    app.add_middleware(_TimingMiddleware, timings=timings)

    @app.get(PATH)
    def query_stats(response: Response):
        response.headers["Cache-Control"] = "no-store"
        return {"samples_per_route": SAMPLE_LIMIT, "routes": timings.report(),
                "caches": {key: cache.info() for key, cache in CACHES.items()}}
