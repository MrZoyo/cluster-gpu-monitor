from __future__ import annotations

import os
import tomllib
from pathlib import Path
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, model_validator

from ..config import ROOT
from ..models import LocalizedShortText
from .model import ClusterID


class ClusterSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: ClusterID
    name: str = Field(min_length=1, max_length=128)
    group_label: LocalizedShortText | None = None
    source_url: str | None = None
    token_env: str | None = Field(default=None, pattern=r"^[A-Z_][A-Z0-9_]*$")
    replay_file: Path | None = None
    history_enabled: bool = False
    ranking_enabled: bool = False
    idle_enabled: bool = False

    @model_validator(mode="after")
    def valid_source(self):
        if bool(self.source_url) == bool(self.replay_file):
            raise ValueError("each Slurm cluster requires exactly one source_url or replay_file")
        if self.source_url:
            url = urlsplit(self.source_url)
            if (not url.hostname or url.username is not None or url.password is not None
                    or url.query or url.fragment or url.path.rstrip("/") not in ("", "/v1/snapshot")):
                raise ValueError("invalid Slurm source URL")
            loopback = url.hostname in ("127.0.0.1", "::1", "localhost")
            if url.scheme != "https" and not (loopback and url.scheme == "http"):
                raise ValueError("Slurm source URL requires HTTPS or loopback HTTP")
            if not loopback and not self.token_env:
                raise ValueError("a network Slurm source requires token_env")
        return self


class SlurmSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: bool = False
    db_path: Path = Path("data/slurm.db")
    poll_interval_s: int = Field(default=120, ge=30, le=900)
    request_timeout_s: int = Field(default=8, ge=1, le=30)
    stale_after_s: int = Field(default=480, ge=60, le=3600)
    retention_hours: int = Field(default=24, ge=1, le=72)
    ranking_timezone: str = Field(default="Asia/Shanghai", max_length=128)
    clusters: list[ClusterSettings] = Field(default_factory=list, max_length=16)

    @model_validator(mode="after")
    def valid_clusters(self):
        from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

        if self.enabled and not self.clusters:
            raise ValueError("enabled Slurm requires a configured cluster")
        if len({cluster.id for cluster in self.clusters}) != len(self.clusters):
            raise ValueError("duplicate Slurm cluster id")
        if self.stale_after_s < self.poll_interval_s * 2:
            raise ValueError("stale_after_s must cover at least two poll intervals")
        try:
            ZoneInfo(self.ranking_timezone)
        except (ValueError, ZoneInfoNotFoundError):
            raise ValueError("invalid ranking_timezone") from None
        return self


def load_slurm_settings() -> SlurmSettings:
    path = Path(os.environ.get("GPUMON_SLURM_CONFIG", ROOT / "config/slurm.toml"))
    if not path.exists():
        return SlurmSettings()
    with path.open("rb") as file:
        settings = SlurmSettings.model_validate(tomllib.load(file))
    settings.db_path = ROOT / settings.db_path
    for cluster in settings.clusters:
        if cluster.replay_file is not None:
            cluster.replay_file = ROOT / cluster.replay_file
    return settings
