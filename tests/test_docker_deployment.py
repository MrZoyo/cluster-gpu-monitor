"""Docker 部署中的构建上下文、读写权限与网络边界。"""
import json
from pathlib import Path

import yaml


ROOT = Path(__file__).resolve().parents[1]


def _compose() -> dict:
    return yaml.safe_load((ROOT / "compose.yaml").read_text(encoding="utf-8"))


def test_docker_build_context_is_an_explicit_source_allowlist():
    lines = (ROOT / ".dockerignore").read_text(encoding="utf-8").splitlines()
    patterns = [line.strip() for line in lines if line.strip() and not line.startswith("#")]
    assert patterns[0] == "**"
    included = {line[1:] for line in patterns if line.startswith("!")}
    assert {"src/**", "web/**"} <= included <= {
        ".dockerignore", "Dockerfile", "LICENSE", "README.md", "pyproject.toml", "uv.lock", "src/**", "web/**",
    }


def test_image_runs_monitor_as_non_root_and_stops_gracefully():
    # CI runs the built image and checks the app and SSH client separately.
    lines = (ROOT / "Dockerfile").read_text(encoding="utf-8").splitlines()
    image = dict(line.split(maxsplit=1) for line in lines if line.startswith(("USER ", "STOPSIGNAL ", "ENTRYPOINT ")))
    assert image["USER"] == "gpumon:gpumon"
    assert image["STOPSIGNAL"] == "SIGINT"
    assert json.loads(image["ENTRYPOINT"]) == ["gpumon"]


def test_compose_separates_permissions_and_limits_each_service():
    services = _compose()["services"]
    limits = {"collector": ("512m", 128), "web": ("384m", 64), "backup": ("384m", 32)}
    assert services.keys() == limits.keys()
    for name, service in services.items():
        mounts = {m["target"]: m for m in service["volumes"]}
        assert mounts["/state/config"]["read_only"] is True
        assert mounts["/state/data"].get("read_only", False) is (name == "web")
        if name == "collector":
            assert mounts["/home/gpumon/.ssh"]["read_only"] is True
        else:
            assert set(mounts) == {"/state/config", "/state/data"}
        assert service["read_only"] is True
        assert "ALL" in service["cap_drop"]
        assert "no-new-privileges:true" in service["security_opt"]
        assert (service["mem_limit"], service["pids_limit"]) == limits[name]


def test_only_collector_has_egress_and_web_defaults_to_loopback():
    compose = _compose()
    services = compose["services"]
    web = services["web"]
    port, = web["ports"]
    assert port["host_ip"] == "${GPUMON_WEB_BIND:-127.0.0.1}"
    assert port["target"] == 8848
    assert web["networks"] == ["web-internal"]
    assert compose["networks"]["web-internal"]["internal"] is True
    assert services["collector"]["networks"] == ["collector-egress"]
    assert services["backup"]["network_mode"] == "none"
    assert "networks" not in services["backup"]
