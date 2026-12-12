"""退役过滤测试：status=retired 的主机/集群不下发给网页（DB 行仍在，历史保留）。"""
from types import SimpleNamespace

from gpumon.api.routes import _inactive_host_keys
from gpumon.api.topology import _drop_retired


def test_only_retired_hosts_and_their_empty_clusters_disappear():
    topology = [
        {"key": "retired", "hosts": [{"key": "still-active"}]},
        {"key": "empty", "hosts": [{"key": "old"}]},
        {"key": "mixed", "hosts": [{"key": "former"}, {"key": "active"}]},
        {"key": "unlisted", "hosts": [{"key": "legacy"}]},
    ]
    visible = _drop_retired(topology, {"retired": {"status": "retired"}}, {
        "still-active": {"status": "active"}, "old": {"status": "retired"},
        "former": {"status": "retired"}, "active": {"status": "active"},
    })
    assert visible == [
        {"key": "mixed", "hosts": [{"key": "active"}]},
        {"key": "unlisted", "hosts": [{"key": "legacy"}]},
    ]


def test_inactive_host_keys_inherit_cluster_retirement(monkeypatch):
    inventory = SimpleNamespace(clusters=[
        SimpleNamespace(
            status="retired",
            hosts=[SimpleNamespace(key="cluster-retired", status="active")],
        ),
        SimpleNamespace(
            status="active",
            hosts=[
                SimpleNamespace(key="host-retired", status="retired"),
                SimpleNamespace(key="planned", status="planned"),
                SimpleNamespace(key="active", status="active"),
            ],
        ),
    ])
    monkeypatch.setattr("gpumon.api.routes.load_inventory", lambda: inventory)

    assert _inactive_host_keys() == {"cluster-retired", "host-retired", "planned"}
