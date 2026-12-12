"""Small process-local caches for historical reads, shared by synchronous routes."""
from __future__ import annotations

from collections import OrderedDict
from concurrent.futures import Future
from threading import Lock
import time

from fastapi import HTTPException


class StatsCache:
    """One reader per key and time bucket. Other keys never wait for its SQL."""

    def __init__(self, limit: int):
        self._limit = limit
        self._lock = Lock()
        self._entries = OrderedDict()
        self._pending: dict[tuple, Future] = {}
        self._hits = self._misses = self._joined = 0

    def get(self, web, load, *args, now: int | None = None, **kwargs):
        now = int(time.time()) if now is None else now
        ttl = web.stats_cache_ttl_s
        if not ttl:
            return load(*args, now=now, **kwargs)
        as_of = now - now % ttl
        key = (load, as_of, args, tuple(sorted(kwargs.items())))
        with self._lock:
            if key in self._entries:
                self._hits += 1
                self._entries.move_to_end(key)
                return self._entries[key]
            pending = self._pending.get(key)
            leader = pending is None
            if leader:
                self._misses += 1
                pending = self._pending[key] = Future()
            else:
                self._joined += 1

        if not leader:
            try:
                return pending.result(timeout=web.query_timeout_s)
            except TimeoutError:
                raise HTTPException(503, "查询等待超时，请稍后重试", headers={"Retry-After": "1"}) from None

        try:
            value = load(*args, now=as_of, **kwargs)
        except BaseException as exc:
            with self._lock:
                del self._pending[key]
                pending.set_exception(exc)
            raise
        with self._lock:
            del self._pending[key]
            self._entries[key] = value
            if len(self._entries) > self._limit:
                self._entries.popitem(last=False)
            pending.set_result(value)
        return value

    def info(self):
        with self._lock:
            requests = self._hits + self._misses + self._joined
            return {"hits": self._hits, "misses": self._misses, "coalesced": self._joined,
                    "hit_rate": round(self._hits / requests, 4) if requests else None,
                    "entries": len(self._entries), "pending": len(self._pending)}

    def clear(self):
        with self._lock:
            self._entries.clear()
            self._hits = self._misses = self._joined = 0


# Separate limits prevent series requests from evicting large, expensive rankings.
CACHES = {key: StatsCache(limit) for key, limit in {
    "avg": 64, "overview_averages": 16, "avg_multi": 32, "series": 128,
    "users_top": 64, "users_ranking": 32,
}.items()}
