"""配置加载、清单解析与启动时的安全限制。"""
import shutil
from pathlib import Path

import pytest
import yaml
from pydantic import ValidationError

from gpumon import config
from gpumon.models import (
    PALETTES,
    BadgeCfg,
    CapacityGroupCfg,
    ClusterCfg,
    HostCfg,
    Inventory,
    Settings,
)


@pytest.fixture
def config_dir(tmp_path, monkeypatch):
    directory = tmp_path / "config"
    directory.mkdir()
    monkeypatch.setattr(config, "ROOT", tmp_path)
    config.load_inventory.cache_clear()
    config.load_settings.cache_clear()
    yield directory
    config.load_inventory.cache_clear()
    config.load_settings.cache_clear()


def test_explicit_and_unassigned_clusters_resolve_to_distinct_groups():
    inv = Inventory(
        capacity_groups=[CapacityGroupCfg(key="lab", name="实验室算力", palette="violet")],
        clusters=[ClusterCfg(key="c1", name="集群一", capacity_group="lab"),
                  ClusterCfg(key="c2", name="集群二")],
    )
    lab, fallback = inv.resolved_groups()
    assert (lab.key, lab.name, lab.palette) == ("lab", "实验室算力", "violet")
    assert (fallback.key, fallback.name) == ("default", "未分组")
    assert [inv.group_key_of(c) for c in inv.clusters] == [lab.key, fallback.key]


def test_palette_rotation_includes_custom_fallback_after_builtin_range():
    inv = Inventory(
        defaults={"fallback_group_key": "misc", "fallback_group_name": "Other Capacity"},
        capacity_groups=[CapacityGroupCfg(key=f"g{i}", name=f"域{i}", sort_order=i)
                         for i in range(len(PALETTES))],
        clusters=[ClusterCfg(key="c1", name="集群一")],
    )
    *groups, fallback = inv.resolved_groups()
    assert [g.palette for g in groups] == PALETTES
    assert (fallback.key, fallback.name, fallback.palette) == ("misc", "Other Capacity", PALETTES[0])


def test_library_and_inline_badges_preserve_order_and_shared_definition():
    inv = Inventory(
        badge_library=[BadgeCfg(key="shared", text="自建", mark="◆", tooltip="自己装的机")],
        capacity_groups=[CapacityGroupCfg(key="g", name="G", badges=["shared"])],
        clusters=[ClusterCfg(key="c", name="C", capacity_group="g",
                             badges=[BadgeCfg(text="ROCm", tone="gold"), "shared", BadgeCfg(text="IB")])],
    )
    badges = inv.cluster_badges(inv.clusters[0])
    assert [b.text for b in badges] == ["ROCm", "自建", "IB"]
    assert badges[0].tone == "gold"
    assert (badges[1].mark, badges[1].tooltip) == ("◆", "自己装的机")
    assert inv.group_badges(inv.capacity_groups[0]) == [badges[1]]


def test_localized_badge_and_notes_keep_translation_order():
    """语言映射原样保序，API 才能按第一条已配置翻译回退。"""
    text = {"zh": "自建", "en": "Self-built"}
    detail = {"en": "Built here"}
    badge = BadgeCfg(text=text, tooltip=detail)
    group = CapacityGroupCfg(key="g", name="G", description=detail)
    host = HostCfg(key="h", ssh_alias="h", display_name="H", note=text)
    cluster = ClusterCfg(key="c", name="C", note=detail, hosts=[host])

    assert badge.text == text
    assert list(badge.model_dump()["text"]) == ["zh", "en"]
    assert badge.tooltip == detail
    assert group.description == detail
    assert cluster.note == detail
    assert cluster.hosts[0].note == text


@pytest.mark.parametrize(
    "value",
    [
        {},
        {"zh": ""},
        {"zh_CN": "中文"},
        {"zh": "x" * 129},
    ],
)
def test_invalid_localized_badge_text_is_rejected(value):
    with pytest.raises(ValidationError):
        BadgeCfg(text=value)


def test_localized_notes_reject_empty_or_oversized_translations():
    with pytest.raises(ValidationError):
        CapacityGroupCfg(key="g", name="G", description={})
    with pytest.raises(ValidationError):
        ClusterCfg(key="c", name="C", note={"en": "x" * 2049})


@pytest.mark.parametrize(("overrides", "error"), [
    ({"clusters": [{"key": "c", "name": "C", "configured_by": "运维组"}]}, r"(?s)configured_by.*badge_library"),
    ({"clusters": [{"key": "c", "name": "C", "badges": ["typo"]}]}, "集群 c.*typo"),
    ({"capacity_groups": [{"key": "g", "name": "G", "badges": ["typo"]}]}, "算力域 g.*typo"),
    ({"badge_library": [{"text": "缺键"}]}, "缺 key"),
    ({"badge_library": [{"key": "dup", "text": "一"}, {"key": "dup", "text": "二"}]}, "重复.*dup"),
    ({"capacity_groups": [{"key": "g", "name": "G", "palette": "unknown"}]}, "palette"),
    ({"clusters": [{"key": "c", "name": "C", "capacity_group": "labb"}]}, "不存在的算力域 labb"),
])
def test_load_inventory_reports_invalid_references_and_migration(config_dir, overrides, error):
    data = {
        "badge_library": [{"key": "shared", "text": "自建"}],
        "capacity_groups": [{"key": "lab", "name": "Lab"}],
        "clusters": [{"key": "c", "name": "C"}],
        **overrides,
    }
    (config_dir / "inventory.yaml").write_text(yaml.safe_dump(data), encoding="utf-8")
    with pytest.raises(ValueError, match=error):
        config.load_inventory()


def test_unknown_nested_config_field_is_rejected():
    with pytest.raises(ValidationError, match="poll_intervl_s"):
        Settings.model_validate({"collector": {"poll_intervl_s": 30}})

    with pytest.raises(ValidationError, match="unexpected"):
        Inventory.model_validate({
            "clusters": [{
                "key": "c1",
                "name": "c1",
                "hosts": [{
                    "key": "h1",
                    "ssh_alias": "host-1",
                    "display_name": "H1",
                    "unexpected": True,
                }],
            }],
        })


@pytest.mark.parametrize(
    "data",
    [
        {"collector": {"poll_interval_s": 0}},
        {"collector": {"max_concurrency": 0}},
        {"retention": {"raw_days": 30}},
        {"web": {"max_query_concurrency": 0}},
        {"web": {"query_timeout_s": 0}},
        {"backup": {"keep_count": 0}},
    ],
)
def test_invalid_settings_ranges_are_rejected(data):
    with pytest.raises(ValidationError):
        Settings.model_validate(data)


def test_collector_rejects_excessive_combined_ssh_output_budget():
    with pytest.raises(ValidationError, match="不能超过 64 MiB"):
        Settings.model_validate({
            "collector": {
                "max_concurrency": 8,
                "ssh_output_limit_bytes": 16 * 1024 * 1024,
            }
        })

    accepted = Settings.model_validate({
        "collector": {
            "max_concurrency": 4,
            "ssh_output_limit_bytes": 16 * 1024 * 1024,
        }
    })
    assert accepted.collector.ssh_output_limit_bytes == 16 * 1024 * 1024


def test_inventory_enums_and_identifiers_are_strict():
    with pytest.raises(ValidationError, match="ssh_alias"):
        HostCfg(key="h1", ssh_alias="-oProxyCommand=bad", display_name="H1")
    with pytest.raises(ValidationError, match="key"):
        HostCfg(key="", ssh_alias="host-1", display_name="H1")
    with pytest.raises(ValidationError, match="gpu_count"):
        HostCfg(key="h1", ssh_alias="host-1", display_name="H1", gpu_count=-1)
    with pytest.raises(ValidationError, match="status"):
        HostCfg(key="h1", ssh_alias="host-1", display_name="H1", status="online")
    with pytest.raises(ValidationError, match="vendor"):
        HostCfg(key="h1", ssh_alias="host-1", display_name="H1", vendor="intel")
    with pytest.raises(ValidationError, match="tone"):
        BadgeCfg(text="bad", tone="red")


def test_public_examples_load_as_runtime_config(config_dir):
    examples = Path(__file__).resolve().parents[1] / "config"
    shutil.copyfile(examples / "inventory.example.yaml", config_dir / "inventory.yaml")
    shutil.copyfile(examples / "settings.example.toml", config_dir / "settings.toml")

    assert list(config.load_inventory().iter_hosts())
    settings = config.load_settings()
    assert settings.retention.raw_days >= 31
    assert settings.web.host == "127.0.0.1" and not settings.web.enable_docs
    assert settings.web == Settings().web


def test_retention_default_covers_full_month_with_headroom():
    settings = Settings.model_validate({})
    assert settings.retention.raw_days == 35
    minimum = Settings.model_validate({"retention": {"raw_days": 31}})
    assert minimum.retention.raw_days == 31


def test_load_settings_requires_real_settings_file(config_dir):
    (config_dir / "settings.example.toml").write_text("[web]\nport = 9999\n", encoding="utf-8")
    with pytest.raises(FileNotFoundError, match="settings.toml"):
        config.load_settings()
