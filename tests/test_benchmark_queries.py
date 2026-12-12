"""Check correctness and isolation, without timing thresholds in CI."""
import json
import os
from pathlib import Path
import subprocess
import sys


def test_synthetic_benchmark_ignores_existing_configuration(tmp_path):
    result = subprocess.run(
        [sys.executable, "scripts/benchmark_queries.py", "--cards", "8", "--repeats", "1"],
        cwd=Path(__file__).resolve().parents[1],
        env={**os.environ, "GPUMON_ROOT": str(tmp_path)}, check=True,
        text=True, capture_output=True, timeout=30,
    )
    report = json.loads(result.stdout)
    assert report["verified_items"] == 7
    assert {"separate", "batch", "global_1m"} <= report["milliseconds"].keys()
    assert not list(tmp_path.iterdir())
