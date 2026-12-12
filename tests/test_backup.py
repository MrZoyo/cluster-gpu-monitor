"""SQLite 本地备份必须先自检并原子发布，失败时不得轮换旧成品。"""
from __future__ import annotations

import errno
import os
import sqlite3
import stat
import time
from contextlib import closing, nullcontext
from types import SimpleNamespace

import pytest

from gpumon.db import backup


@pytest.fixture
def source_db(tmp_path, monkeypatch):
    path = tmp_path / "gpumon.db"
    conn = sqlite3.connect(path)
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("CREATE TABLE samples(id INTEGER PRIMARY KEY, value TEXT)")
    conn.execute("INSERT INTO samples(value) VALUES ('first'), ('second')")
    conn.commit()
    conn.close()
    monkeypatch.setattr(backup, "db_path", lambda: path)
    return path


def test_backup_publishes_only_private_standalone_copies(source_db):
    first = backup.backup_now()
    dest = backup.backup_now()

    assert dest.parent == source_db.parent / "backups"
    assert dest.name.startswith("gpumon_") and dest.suffix == ".db"
    assert first != dest and set(dest.parent.iterdir()) == {first, dest}
    assert stat.S_IMODE(dest.parent.stat().st_mode) == 0o700
    assert stat.S_IMODE(dest.stat().st_mode) == 0o600
    with closing(sqlite3.connect(f"{dest.as_uri()}?mode=ro&immutable=1", uri=True)) as conn:
        assert conn.execute("PRAGMA quick_check").fetchone() == ("ok",)
        assert conn.execute("SELECT value FROM samples ORDER BY id").fetchall() == [("first",), ("second",)]


def test_explicit_backup_rejects_symlink_source(source_db, tmp_path):
    link = tmp_path / "linked.db"
    link.symlink_to(source_db)

    with pytest.raises(ValueError, match="symlink"):
        backup.backup_database(link)


def test_explicit_backup_rejects_symlink_destination(source_db, tmp_path):
    real_directory = tmp_path / "real-backups"
    real_directory.mkdir()
    linked_directory = tmp_path / "linked-backups"
    linked_directory.symlink_to(real_directory, target_is_directory=True)

    with pytest.raises(ValueError, match="symlink"):
        backup.backup_database(source_db, directory=linked_directory)


def test_failed_check_never_publishes_or_prunes_and_cleans_up(source_db, monkeypatch):
    directory = backup.backup_dir()
    old = directory / "gpumon_20000101_000000.db"
    old.write_bytes(b"previous-good-backup")

    def fail_check(path):
        assert backup.list_backups() == [old]
        path.with_name(path.name + "-shm").write_bytes(b"partial")
        raise sqlite3.DatabaseError("simulated check failure")

    monkeypatch.setattr(backup, "_quick_check", fail_check)
    with pytest.raises(sqlite3.DatabaseError, match="simulated"):
        backup.backup_and_prune(keep=1)
    assert list(directory.iterdir()) == [old]
    assert old.read_bytes() == b"previous-good-backup"


def test_successful_backup_prunes_only_completed_db_files(source_db):
    directory = backup.backup_dir()
    oldest = directory / "gpumon_20000101_000000.db"
    newest = directory / "gpumon_20000102_000000.db"
    ignored_tmp = directory / ".gpumon_interrupted.db.tmp"
    oldest.write_bytes(b"oldest")
    # Only ordinary sidecars may be removed alongside a pruned copy.
    journal = directory / (oldest.name + "-journal")
    journal.symlink_to(newest)
    sidecars = [directory / (oldest.name + suffix) for suffix in ("-wal", "-shm")]
    for sidecar in sidecars:
        sidecar.write_bytes(b"x")
    newest.write_bytes(b"newest")
    ignored_tmp.write_bytes(b"partial")

    created, deleted = backup.backup_and_prune(keep=2)

    assert deleted == [oldest]
    assert set(directory.iterdir()) == {newest, created, ignored_tmp, journal}
    assert backup.list_backups() == [created, newest]


def test_prune_rejects_delete_everything_value(source_db):
    completed = backup.backup_now()
    with pytest.raises(ValueError, match="1..1000"):
        backup.prune_old_backups(keep=0)
    assert completed.exists()


def _cli_settings(monkeypatch, *, enabled=True):
    from gpumon import config

    settings = SimpleNamespace(backup=SimpleNamespace(enabled=enabled, keep_count=3))
    monkeypatch.setattr(config, "load_settings", lambda: settings)
    monkeypatch.setattr(backup, "load_settings", config.load_settings)


def test_disabled_setting_skips_only_scheduled_cli(source_db, monkeypatch, capsys):
    from gpumon.cli import _cmd_backup

    _cli_settings(monkeypatch, enabled=False)
    assert _cmd_backup(SimpleNamespace(scheduled=True)) == 0
    assert "跳过" in capsys.readouterr().out
    assert not backup.list_backups()
    assert _cmd_backup(SimpleNamespace(scheduled=False)) == 0
    assert len(backup.list_backups()) == 1


def test_copy_with_unmerged_wal_content_is_not_published(source_db, monkeypatch):
    real_check = backup._quick_check

    def leave_frames(path):
        real_check(path)
        path.with_name(path.name + "-wal").write_bytes(b"frames that never reached the main file")

    monkeypatch.setattr(backup, "_quick_check", leave_frames)
    with pytest.raises(sqlite3.DatabaseError, match="WAL"):
        backup.backup_now()
    assert list((source_db.parent / "backups").iterdir()) == []


MIN_HEADROOM = 256 * 1024 ** 2


def _pretend_free(monkeypatch, free):
    monkeypatch.setattr(backup.shutil, "disk_usage", lambda path: SimpleNamespace(free=free))


def test_backup_is_refused_before_writing_when_the_copy_cannot_fit(source_db, monkeypatch):
    directory = backup.backup_dir()
    old = directory / "gpumon_20000101_000000.db"
    old.write_bytes(b"previous-good-backup")

    required = source_db.stat().st_size + MIN_HEADROOM
    _pretend_free(monkeypatch, required - 1)
    with pytest.raises(OSError) as refused:
        backup.backup_and_prune(keep=1)
    assert refused.value.errno == errno.ENOSPC
    assert "未写入备份" in str(refused.value)
    assert [p.name for p in directory.iterdir()] == [old.name], "nothing written, nothing pruned"

    _pretend_free(monkeypatch, required)
    created, deleted = backup.backup_and_prune(keep=1)
    assert created.exists() and deleted == [old]


def test_space_check_counts_the_live_wal(source_db, monkeypatch):
    with closing(sqlite3.connect(source_db)) as writer:
        writer.execute("PRAGMA wal_autocheckpoint=0")
        writer.execute("INSERT INTO samples(value) VALUES (?)", ("x" * 200_000,))
        writer.commit()
        wal_bytes = source_db.with_name(source_db.name + "-wal").stat().st_size
        assert wal_bytes > 100_000
        required = source_db.stat().st_size + wal_bytes + MIN_HEADROOM
        _pretend_free(monkeypatch, required - 1)
        with pytest.raises(OSError) as refused:
            backup.backup_now()
        assert refused.value.errno == errno.ENOSPC
        _pretend_free(monkeypatch, required)
        dest = backup.backup_now()
        # The committed row lived only in the source WAL. The published file must carry it
        # by itself: read it without letting SQLite create or use any sidecar file.
        with closing(sqlite3.connect(f"{dest.as_uri()}?mode=ro&immutable=1", uri=True)) as copy:
            assert copy.execute("SELECT COUNT(*), MAX(LENGTH(value)) FROM samples").fetchone() == (3, 200_000)
        assert [p.name for p in dest.parent.iterdir()] == [dest.name]


def test_large_database_needs_a_fifth_of_its_size_as_headroom(source_db, monkeypatch):
    with source_db.open("r+b") as handle:
        handle.truncate(2 * 1024 ** 3)  # sparse: only the reported size matters here
    size = source_db.stat().st_size
    _pretend_free(monkeypatch, size + size // 5 - 1)
    with pytest.raises(OSError) as refused:
        backup._require_space(source_db, backup.backup_dir())
    assert refused.value.errno == errno.ENOSPC
    _pretend_free(monkeypatch, size + size // 5)
    backup._require_space(source_db, backup.backup_dir())


DAY = 24 * 3600


def _aged(path, age, content=b"x"):
    path.write_bytes(content)
    if age:
        os.utime(path, (time.time() - age, time.time() - age), follow_symlinks=False)
    return path


def test_backup_sweeps_only_old_sidecars_whose_main_file_is_gone(source_db, tmp_path):
    directory = backup.backup_dir()
    removed = [
        _aged(directory / ".gpumon_20261029_040001_649606.db.tmp-journal", 2 * DAY),  # failed copy
        _aged(directory / ".pre_release_20261015_180316_480486.db.tmp-shm", 2 * DAY),
        _aged(directory / ".pre_release_20261015_180316_480486.db.tmp-wal", 2 * DAY),
        _aged(directory / "gpumon_20260811_013301_854407.db-wal", 2 * DAY),             # backup pruned long ago
    ]
    interrupted = _aged(directory / ".gpumon_20261101_040000_992863.db.tmp", 2 * DAY, b"half a copy")
    kept = [
        interrupted,                                                                    # a database file: never removed
        _aged(directory / ".gpumon_20261101_040000_992863.db.tmp-journal", 2 * DAY),     # its main file exists
        _aged(directory / "gpumon_20261030_040002_283766.db", 2 * DAY),
        _aged(directory / "gpumon_20261030_040002_283766.db-shm", 2 * DAY),
        _aged(directory / ".gpumon_20261113_040001_318771.db.tmp-journal", 0),           # fresh: may belong to a running copy
        _aged(directory / ".gpumon_interrupted.db.tmp-wal", 2 * DAY),                    # not a name this module makes
        _aged(directory / "gpumon_20000101_000000.db-wal", 2 * DAY),
        _aged(directory / "gpumon.db-wal", 2 * DAY),
        _aged(directory / "notes.txt", 2 * DAY),
    ]
    outside = _aged(tmp_path / "outside.db-wal", 2 * DAY)
    link = directory / "gpumon_20260812_001330_555875.db-wal"
    link.symlink_to(outside)
    os.utime(link, (time.time() - 2 * DAY,) * 2, follow_symlinks=False)
    folder = directory / ".gpumon_20260813_040002_502099.db.tmp-shm"
    folder.mkdir()
    # A sidecar next to a main path that exists as something other than a file is not an orphan.
    (directory / "gpumon_20260814_040002_928484.db").mkdir()
    beside_folder = _aged(directory / "gpumon_20260814_040002_928484.db-wal", 2 * DAY)
    (directory / "gpumon_20260815_040008_339847.db").symlink_to(outside)
    beside_link = _aged(directory / "gpumon_20260815_040008_339847.db-wal", 2 * DAY)

    created = backup.backup_now()

    assert not any(path.exists() for path in removed)
    assert all(path.exists() for path in kept + [beside_folder, beside_link])
    assert interrupted.read_bytes() == b"half a copy"
    assert link.is_symlink() and outside.exists() and folder.is_dir()
    assert created.exists()


def test_sidecar_is_kept_when_its_main_file_appears_after_the_scan(source_db, monkeypatch):
    """A directory listing may show a concurrent copy's journal but not yet its main file."""
    directory = backup.backup_dir()
    main = _aged(directory / ".gpumon_20261101_040000_992863.db.tmp", 2 * DAY)
    journal = _aged(directory / ".gpumon_20261101_040000_992863.db.tmp-journal", 2 * DAY)
    # Simulate a listing captured just before the main file appeared.
    monkeypatch.setattr(backup.os, "scandir", lambda _: nullcontext([SimpleNamespace(name=journal.name)]))
    backup.backup_now()
    assert main.exists() and journal.exists()


def test_explicit_directory_is_never_swept(source_db, tmp_path):
    directory = tmp_path / "maintenance-backups"
    directory.mkdir()
    orphan = _aged(directory / ".pai_pre_v066_20261114_014135_967848.db.tmp-shm", 2 * DAY)
    dest = backup.backup_database(source_db, directory=directory, prefix="pai_pre")
    assert dest.parent == directory and dest.name.startswith("pai_pre_")
    assert stat.S_IMODE(dest.stat().st_mode) == 0o600
    assert orphan.exists(), "only the managed backup directory is tidied"


def test_copy_that_dies_part_way_leaves_nothing_and_keeps_old_backups(source_db, monkeypatch):
    directory = backup.backup_dir()
    old = _aged(directory / "gpumon_20000101_000000.db", 0, b"previous-good-backup")
    filler = sqlite3.connect(source_db)
    filler.executemany("INSERT INTO samples(value) VALUES (?)", [("x" * 3000,) for _ in range(200)])
    filler.commit()
    filler.close()
    real_connect = sqlite3.connect
    progress = []

    class DyingSource(sqlite3.Connection):
        def backup(self, target):
            def stop(_status, remaining, total):
                progress.append((remaining, total))
                raise sqlite3.OperationalError("database or disk is full")

            super().backup(target, pages=8, progress=stop)

    def connect(target, *args, **kwargs):
        return real_connect(target, *args, factory=DyingSource, **kwargs)

    monkeypatch.setattr(backup.sqlite3, "connect", connect)
    with pytest.raises(sqlite3.OperationalError, match="full"):
        backup.backup_and_prune(keep=1)
    remaining, total = progress[0]
    assert 0 < remaining < total, "the copy really was interrupted in the middle"
    assert [p.name for p in directory.iterdir()] == [old.name]
    assert old.read_bytes() == b"previous-good-backup"


def test_cleanup_trouble_never_hides_the_real_failure_or_a_finished_job(source_db, monkeypatch):
    directory = backup.backup_dir()
    real_unlink = backup.Path.unlink
    refused = []

    def stubborn(self, *args, **kwargs):
        if self.name.startswith(".") or self.name.endswith(("-wal", "-shm", "-journal")):
            refused.append(self.name)
            raise PermissionError("simulated")
        return real_unlink(self, *args, **kwargs)

    # A failed copy whose temporary file and sidecars cannot be removed: the real reason wins.
    def fail_check(path):
        for suffix in ("-wal", "-shm", "-journal"):
            path.with_name(path.name + suffix).write_bytes(b"")
        raise sqlite3.DatabaseError("simulated check failure")

    with monkeypatch.context() as patched:
        patched.setattr(backup, "_quick_check", fail_check)
        patched.setattr(backup.Path, "unlink", stubborn)
        with pytest.raises(sqlite3.DatabaseError, match="simulated check failure"):
            backup.backup_now()
    tmp_names = [name for name in refused if name.endswith(".db.tmp")]
    assert len(tmp_names) == 1, "removing the temporary copy was attempted and refused"
    assert sorted(refused) == sorted(tmp_names + [tmp_names[0] + suffix for suffix in ("-wal", "-shm", "-journal")])
    for leftover in directory.iterdir():
        real_unlink(leftover)

    # Pruning: once the old backup is gone the result is reported even if its sidecars resist.
    victim = _aged(directory / "gpumon_20000101_000000.db", 0, b"oldest")
    sidecars = [_aged(directory / (victim.name + suffix), 0) for suffix in ("-wal", "-shm")]
    refused.clear()
    with monkeypatch.context() as patched:
        patched.setattr(backup.Path, "unlink", stubborn)
        created, deleted = backup.backup_and_prune(keep=1)
    assert created.exists() and deleted == [victim] and not victim.exists()
    # (The new copy's own sidecars were refused too, and it was still published.)
    assert sorted(name for name in refused if name.startswith(victim.name)) == sorted(
        sidecar.name for sidecar in sidecars)
    assert all(sidecar.exists() for sidecar in sidecars)


def test_cli_lists_stale_temporary_copies_without_touching_them(source_db, monkeypatch, capsys):
    from gpumon.cli import _cmd_backup

    _cli_settings(monkeypatch)
    directory = backup.backup_dir()
    stale = _aged(directory / ".gpumon_20261101_040000_992863.db.tmp", 2 * DAY, b"half a copy")
    fresh = _aged(directory / ".gpumon_20261113_040001_318771.db.tmp", 0)
    unrelated = _aged(directory / ".notes.db.tmp", 2 * DAY)
    (directory / ".gpumon_20261102_040002_713922.db.tmp").symlink_to(stale)
    assert backup.stale_temp_copies(directory) == [(stale, len(b"half a copy"))]

    assert _cmd_backup(SimpleNamespace(scheduled=True)) == 0
    out = capsys.readouterr().out
    assert stale.name in out and str(directory) in out and "手工删除" in out
    assert fresh.name not in out and unrelated.name not in out
    assert stale.read_bytes() == b"half a copy" and fresh.exists() and unrelated.exists()


def test_unreadable_directory_during_cleanup_and_reporting_keeps_completed_backup(source_db, monkeypatch, capsys):
    from gpumon.cli import _cmd_backup

    _cli_settings(monkeypatch)

    def denied(_path):
        raise PermissionError("simulated")

    with monkeypatch.context() as patch:
        patch.setattr(backup.os, "scandir", denied)
        assert _cmd_backup(SimpleNamespace(scheduled=True)) == 0
    assert "备份完成" in capsys.readouterr().out
    assert len(backup.list_backups()) == 1


def test_reporting_tolerates_vanishing_files_and_never_creates_directories(tmp_path, monkeypatch):
    directory = tmp_path / "missing"
    assert backup.stale_temp_copies(directory) == []
    assert not directory.exists()

    def gone(**kwargs):
        raise FileNotFoundError("vanished")

    entry = SimpleNamespace(name=".gpumon_20261101_040000_992863.db.tmp", stat=gone)
    monkeypatch.setattr(backup.os, "scandir", lambda _: nullcontext([entry]))
    assert backup.stale_temp_copies(tmp_path) == []
