"""release/state 分离、systemd 调度与浏览器防护的静态契约。"""
import hashlib
import re
import tomllib
from pathlib import Path

from fastapi.testclient import TestClient

from gpumon import __version__
from gpumon.api.app import create_app

ROOT = Path(__file__).resolve().parents[1]


def test_release_version_identifiers_match():
    project = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))
    lock = tomllib.loads((ROOT / "uv.lock").read_text(encoding="utf-8"))
    locked_project = next(
        package
        for package in lock["package"]
        if package["name"] == project["project"]["name"]
        and package.get("source") == {"editable": "."}
    )

    assert __version__ == project["project"]["version"]
    assert locked_project["version"] == __version__
    assert create_app().version == __version__


def test_web_serves_release_assets_with_an_empty_state_root(tmp_path, monkeypatch):
    monkeypatch.setattr("gpumon.api.app.ROOT", tmp_path)
    with TestClient(create_app()) as client:
        home = client.get("/")
        assert home.status_code == 200
        assert home.headers["X-Gpumon-Frontend"] == client.get("/api/frontend-release").json()["version"]


def _unit(name):
    lines = (ROOT / "deploy/systemd" / name).read_text(encoding="utf-8").splitlines()
    values = {}
    for line in lines:
        if "=" in line and not line.lstrip().startswith(("#", ";")):
            key, value = line.split("=", 1)
            values.setdefault(key.strip(), []).append(value.strip())
    return values


def test_system_units_execute_through_current_release():
    for name, user, command in (
        ("system-gpumon-collector.service", "__USER__", "collect"),
        ("system-gpumon-web.service", "__WEB_USER__", "web"),
        ("gpumon-backup.service", "__USER__", "backup --scheduled"),
    ):
        unit = _unit(name)
        assert unit["WorkingDirectory"] == ["__ROOT__/current"]
        assert "GPUMON_ROOT=__ROOT__" in unit["Environment"]
        assert unit["ExecStart"] == [f"__ROOT__/current/.venv/bin/gpumon {command}"]
        assert unit["User"] == [user] and unit["Group"] == ["__GROUP__"]


def test_backup_timer_has_exactly_one_schedule_and_no_eager_service_dependency():
    timer = _unit("gpumon-backup.timer")
    assert timer["OnCalendar"] == ["*-*-* 04:00:00"]
    assert "gpumon-backup.service" not in " ".join(timer.get("Requires", [])).split()


def test_system_web_unit_is_a_read_only_sandbox():
    web = _unit("system-gpumon-web.service")
    for option in ("NoNewPrivileges", "PrivateTmp", "PrivateDevices", "ProtectHome"):
        assert web[option] == ["true"]
    assert web["ProtectSystem"] == ["strict"]
    assert web["ReadOnlyPaths"] == ["__ROOT__"] and not web.get("ReadWritePaths")
    assert web["IPAddressAllow"] == ["localhost"]
    assert web["IPAddressDeny"] == ["any"]


def test_service_memory_and_task_limits():
    for name, high, maximum, tasks in (
        ("gpumon-collector.service", "384M", "512M", "128"),
        ("system-gpumon-collector.service", "384M", "512M", "128"),
        ("system-gpumon-web.service", "256M", "384M", "64"),
    ):
        unit = _unit(name)
        assert unit["MemoryHigh"] == [high]
        assert unit["MemoryMax"] == [maximum]
        assert unit["TasksMax"] == [tasks]


def test_caddy_default_domain_disables_admin_and_imports_security_headers():
    template = (ROOT / "deploy/caddy/Caddyfile.example").read_text(encoding="utf-8")
    active = {line.strip() for line in template.splitlines() if not line.lstrip().startswith("#")}
    assert {"admin off", "import gpumon_security_headers"} <= active
    assert any(line.startswith("header Strict-Transport-Security ") for line in active)


def test_pages_meta_csp_and_vendored_echarts_are_pinned():
    index = (ROOT / "web" / "index.html").read_text(encoding="utf-8")
    assert 'http-equiv="Content-Security-Policy"' in index
    assert "script-src 'self';" in index and "font-src 'self';" in index
    assert 'echarts.min.js?v=6.1.0' in index

    bundle = ROOT / "web" / "vendor" / "echarts.min.js"
    assert hashlib.sha256(bundle.read_bytes()).hexdigest() == (
        "b66b25aeb4df84e33199dc21694014d336d222cbd9deb0e5a7c14bd6aa0d0fd0"
    )
    assert (ROOT / "web" / "vendor" / "ECHARTS-LICENSE.txt").is_file()
    assert (ROOT / "web" / "vendor" / "ECHARTS-NOTICE.txt").is_file()


def test_web_font_is_same_origin_preloaded_and_licensed():
    index = (ROOT / "web" / "index.html").read_text(encoding="utf-8")
    style = (ROOT / "web" / "css" / "style.css").read_text(encoding="utf-8")
    preloads = re.findall(r'<link rel="preload" as="font" type="font/woff2" crossorigin href="(/fonts/[^"]+)"', index)
    faces = re.findall(r'url\("\.\./fonts/([^"]+)"\)', style)
    assert len(preloads) == 3 and sorted(p.removeprefix("/fonts/") for p in preloads) == sorted(faces)
    for name in faces:
        assert (ROOT / "web" / "fonts" / name).read_bytes()[:4] == b"wOF2"
    license_text = (ROOT / "web" / "fonts" / "LICENSE-ibm-plex-mono.txt").read_text(encoding="utf-8")
    assert "SIL OPEN FONT LICENSE Version 1.1" in license_text
