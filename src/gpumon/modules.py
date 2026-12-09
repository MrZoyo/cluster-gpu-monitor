"""Optional platform modules served next to the bare-metal monitor.

A module is a package under gpumon/ that owns its config, collector, store and API. Its ``api``
module exposes ``router`` and ``enabled()``. A module that is not enabled registers no routes, so
its paths are plain 404s and the web UI behaves as if the module did not exist.
"""
from __future__ import annotations

from .pai import api as pai
from .slurm import api as slurm

MODULES = (pai, slurm)
