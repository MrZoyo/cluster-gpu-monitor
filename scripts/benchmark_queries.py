"""Compare seven independent history reads with one batch on disposable synthetic data."""
from __future__ import annotations

import argparse
import json
import math
import os
from pathlib import Path
import sqlite3
import statistics
import tempfile
import time


def populate(db: sqlite3.Connection, cards: int, now: int) -> int:
    with db:
        db.executemany("INSERT INTO gpu_card(id,host_id,gpu_index,uuid) VALUES(?,?,?,?)", (
            (i + 1, 1 + i // 8, i % 8, f"synthetic-{i}") for i in range(cards)
        ))
        for table, count, step in (("5m", 288, 300), ("1h", 720, 3600)):
            db.executemany(f"""
                INSERT INTO rollup_gpu_{table}
                    (gpu_id, bucket_ts, n, util_gpu_avg, util_gpu_max, weight_s, util_gpu_weight_s)
                VALUES (?,?,?,?,?,?,?)
            """, ((gid, now - i * step, step // 30,
                   None if (gid + i) % 37 == 0 else (i * 3 + gid) % 95 + .125,
                   None if (gid + i) % 37 == 0 else (i * 3 + gid) % 95 + 5,
                   step, 0 if (gid + i) % 37 == 0 else step - 30 * ((gid * i) % 3))
                  for gid in range(1, cards + 1) for i in range(1, count + 1)))
    return cards * (288 + 720)


def run(root: Path, cards: int, repeats: int):
    # Import the configuration layer only after selecting the disposable root.
    from gpumon.db.store import Store, WINDOWS

    config = root / "config"
    config.mkdir()
    (config / "settings.toml").write_text("", encoding="utf-8")
    (config / "inventory.yaml").write_text(
        "clusters:\n  - key: example\n    name: Example\n    hosts:\n" +
        "".join(f"      - {{key: h{i}, display_name: Host{i}, ssh_alias: h{i}, gpu_count: 8}}\n"
                for i in range(cards // 8)), encoding="utf-8")
    path = root / "synthetic.db"
    writer = Store(path)
    writer.init_schema()
    try:
        writer.sync_topology()
        now = 1_800_000_000
        rows = populate(writer.write_conn(), cards, now)
        store = Store(path, read_only=True, query_timeout_s=12)

        def separate():
            return {w: store.get_avg(w, "host", "util_gpu", now) for w in WINDOWS}

        def batch():
            return store.get_avg_multi("host", "util_gpu", now)

        def global_1m():
            return store.get_avg("1m", "global", "util_gpu", now)

        # A speed-up for nested windows must not mask a slower single aggregate.
        queries = (separate, batch, global_1m)
        timings = {q.__name__: [] for q in queries}
        expected = separate()
        reference = {separate: expected, batch: expected, global_1m: store.get_avg_multi("global", "util_gpu", now)["1m"]}
        if sum(map(len, expected.values())) != cards // 8 * len(WINDOWS) or batch() != expected:
            raise RuntimeError("Missing or unequal results in the warm-up")
        for i in range(repeats):
            for query in (queries if i % 2 == 0 else reversed(queries)):
                start = time.perf_counter()
                result = query()
                timings[query.__name__].append(1000 * (time.perf_counter() - start))
                if result != reference[query]:
                    raise RuntimeError("Aggregates changed during the benchmark")
        return {
            "sqlite": sqlite3.sqlite_version, "cards": cards, "rollup_rows": rows,
            "repeats": repeats, "verified_items": sum(map(len, expected.values())),
            "milliseconds": {
                name: {"median": round(statistics.median(values), 2),
                       "p95": round(sorted(values)[math.ceil(.95 * repeats) - 1], 2)}
                for name, values in timings.items()
            },
        }
    finally:
        writer.write_conn().close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cards", choices=(8, 64, 128, 512), default=64, type=int)
    parser.add_argument("--repeats", default=10, type=int)
    args = parser.parse_args()
    if not 1 <= args.repeats <= 50:
        parser.error("--repeats must be between 1 and 50")
    with tempfile.TemporaryDirectory() as root:
        os.environ["GPUMON_ROOT"] = root
        print(json.dumps(run(Path(root), args.cards, args.repeats), indent=2))


if __name__ == "__main__":
    main()
