"""昂贵 Web 查询的并发门与超时响应。"""
from __future__ import annotations

import sqlite3

import pytest
from fastapi import HTTPException

from gpumon.api import query_control


def test_sqlite_progress_interrupt_becomes_generic_503():

    @query_control.bounded_query
    def query():
        raise sqlite3.OperationalError("interrupted")

    with pytest.raises(HTTPException) as raised:
        query()

    assert raised.value.status_code == 503
    assert "SQLite" not in raised.value.detail


def test_unrelated_sqlite_errors_are_not_hidden():

    @query_control.bounded_query
    def query():
        raise sqlite3.OperationalError("database disk image is malformed")

    with pytest.raises(sqlite3.OperationalError, match="malformed"):
        query()
