from __future__ import annotations

import ipaddress
import os
import tomllib
import unicodedata
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StrictStr, field_validator, model_validator

from ..config import ROOT
from ..models import LocalizedShortText
from .model import ClusterID, GresName

DOC_KEYS = ("guide", "queue", "idle", "accounting")
MAX_DOC_URL_LENGTH = 2048


def valid_doc_url(value: str) -> str:
    """Accept an https:// address or an in-site path; an empty string drops the link."""
    if not value:
        return value
    if any(ch.isspace() or ch == "\\" or unicodedata.category(ch) in ("Cc", "Cf") for ch in value):
        raise ValueError("Slurm doc link must not contain whitespace, control characters or backslashes")
    if value[:8].lower() == "https://":
        try:
            url = urlsplit(value)
            url.port  # noqa: B018 - parsing the port rejects malformed authorities
        except ValueError:
            raise ValueError("invalid Slurm doc link") from None
        if url.scheme != "https" or not url.hostname or url.username is not None or url.password is not None:
            raise ValueError("invalid Slurm doc link")
        return value
    if value.startswith("./") or (value.startswith("/") and not value.startswith("//")):
        return value
    raise ValueError("Slurm doc link must start with https://, ./ or /")


DocURL = Annotated[StrictStr, Field(max_length=MAX_DOC_URL_LENGTH), AfterValidator(valid_doc_url)]


class ClusterDocs(BaseModel):
    """Per-cluster documentation links. Defaults point at the bundled placeholder page."""

    model_config = ConfigDict(extra="forbid")
    guide: DocURL = "./help/cluster.html#guide"
    queue: DocURL = "./help/cluster.html#queue"
    idle: DocURL = "./help/cluster.html#idle"
    accounting: DocURL = "./help/cluster.html#accounting"

    def links(self) -> dict[str, str]:
        return {key: url for key in DOC_KEYS if (url := getattr(self, key))}


class ClusterSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: ClusterID
    name: str = Field(min_length=1, max_length=128)
    group_label: LocalizedShortText | None = None
    source_url: str | None = None
    token_env: str | None = Field(default=None, pattern=r"^[A-Z_][A-Z0-9_]*$")
    replay_file: Path | None = None
    # Push mode: the collector receives signed raw envelopes and normalizes them itself.
    inbox: bool = False
    secret_env: str | None = Field(default=None, pattern=r"^[A-Z_][A-Z0-9_]*$")
    # Normalization settings for inbox clusters; a pulled snapshot was normalized by its source.
    gres_names: tuple[GresName, ...] = Field(default=("gpu", "ppu"), min_length=1, max_length=8)
    group_feature_prefix: str = Field(default="", max_length=48)
    jobs_complete: bool = False
    # Set false when the card telemetry has no memory figures.
    card_memory: bool = True
    # Set false to judge idle cards by compute utilization alone.
    idle_uses_memory: bool = True
    # Seconds between this cluster's snapshots, such as its push interval; None means poll_interval_s.
    interval_s: int | None = Field(default=None, ge=30, le=900)
    history_enabled: bool = False
    ranking_enabled: bool = False
    idle_enabled: bool = False
    # Service tier, independent of low-utilization alerts. List all idle-time QoS names.
    idle_time_qos: tuple[Annotated[str, Field(pattern=r"^[^,\s]{1,128}$")], ...] = Field(default=(), max_length=128)
    # A [clusters.docs] table overrides single links; docs = false turns all of them off.
    docs: ClusterDocs | Literal[False] = Field(default_factory=ClusterDocs)

    @field_validator("docs", mode="before")
    @classmethod
    def docs_switch(cls, value):
        if isinstance(value, bool):
            return {} if value else False
        if not isinstance(value, (dict, ClusterDocs)):
            raise ValueError("Slurm docs must be a table or a boolean")
        return value

    def doc_links(self) -> dict[str, str]:
        return self.docs.links() if self.docs else {}

    @field_validator("gres_names")
    @classmethod
    def distinct_gres_names(cls, names: tuple[str, ...]) -> tuple[str, ...]:
        if len(set(names)) != len(names):
            raise ValueError("GRES names must be distinct")
        return names

    @model_validator(mode="after")
    def valid_source(self):
        if [bool(self.source_url), bool(self.replay_file), self.inbox].count(True) != 1:
            raise ValueError("each Slurm cluster requires exactly one of source_url, replay_file or inbox = true")
        if self.inbox and not self.secret_env:
            raise ValueError("an inbox Slurm cluster requires secret_env")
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
    # The push receiver listens here only when a cluster sets inbox = true; put a reverse proxy in front.
    inbox_host: str = "127.0.0.1"
    inbox_port: int = Field(default=9897, ge=1, le=65535)
    clusters: list[ClusterSettings] = Field(default_factory=list, max_length=16)

    @field_validator("inbox_host")
    @classmethod
    def loopback_inbox(cls, host: str) -> str:
        try:
            loopback = ipaddress.ip_address(host).is_loopback
        except ValueError:
            loopback = False
        if not loopback:
            raise ValueError("inbox_host must be a loopback IP address")
        return host

    @model_validator(mode="after")
    def valid_clusters(self):
        from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

        if self.enabled and not self.clusters:
            raise ValueError("enabled Slurm requires a configured cluster")
        if len({cluster.id for cluster in self.clusters}) != len(self.clusters):
            raise ValueError("duplicate Slurm cluster id")
        intervals = [self.poll_interval_s, *(cluster.interval_s for cluster in self.clusters if cluster.interval_s)]
        if self.stale_after_s < max(intervals) * 2:
            raise ValueError("stale_after_s must cover at least two poll intervals and two of every cluster interval_s")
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
