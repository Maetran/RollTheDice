"""Behaviour tests for the daily data backup tool (``scripts/backup_data.py``)."""

from __future__ import annotations

import contextlib
import errno
import fcntl
import hashlib
import io
import json
import os
import sqlite3
import subprocess
import sys
import tarfile
import threading
from collections import namedtuple
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from scripts import backup_data

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "backup_data.py"
NOW = datetime(2026, 6, 15, 3, 0, 0, tzinfo=timezone.utc)
DATABASE = "rollthedice.sqlite3"
MANIFEST = "MANIFEST.json"
PAIRS = 200


@pytest.fixture(autouse=True)
def restore_umask():
    # main() narrows the process umask; keep that from leaking into other tests.
    previous = os.umask(0o022)
    os.umask(previous)
    yield
    os.umask(previous)


def _connect(path: Path):
    return contextlib.closing(sqlite3.connect(path, timeout=30))


def _make_database(path: Path) -> None:
    with _connect(path) as database:
        assert database.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
        with database:
            database.execute("CREATE TABLE alembic_version (version_num TEXT)")
            database.execute("INSERT INTO alembic_version VALUES ('abc123')")
            for table in ("users", "completed_games", "active_games"):
                database.execute(f"CREATE TABLE {table} (id INTEGER PRIMARY KEY, name TEXT)")
            database.executemany("INSERT INTO users (name) VALUES (?)", [("ann",), ("bob",), ("cat",)])
            database.executemany("INSERT INTO completed_games (name) VALUES (?)", [("g1",), ("g2",)])
            database.execute("INSERT INTO active_games (name) VALUES ('a1')")


@pytest.fixture
def data(tmp_path):
    directory = tmp_path / "data"
    directory.mkdir()
    _make_database(directory / DATABASE)
    (directory / "stats.json").write_text('{"games": 2}\n', encoding="utf-8")
    (directory / "leaderboard.json").write_text("[1, 2, 3]", encoding="utf-8")
    return directory


@pytest.fixture
def target(tmp_path):
    return tmp_path / "backups"


def _archive_name(moment: datetime) -> str:
    return f"rollthedice-{moment.strftime('%Y%m%dT%H%M%SZ')}.tar.gz"


def _archive(target: Path, moment: datetime = NOW) -> Path:
    return target / _archive_name(moment)


def _members(archive_path: Path) -> dict[str, bytes]:
    with tarfile.open(archive_path, "r:gz") as archive:
        return {member.name: archive.extractfile(member).read() for member in archive.getmembers()}


def _pack(archive_path: Path, members: dict[str, bytes], extra: list[tarfile.TarInfo] = ()) -> None:
    with tarfile.open(archive_path, "w:gz") as archive:
        for name, content in members.items():
            info = tarfile.TarInfo(name)
            info.size = len(content)
            archive.addfile(info, io.BytesIO(content))
        for info in extra:
            archive.addfile(info, io.BytesIO(b"x" * info.size) if info.isfile() else None)


def _extract_database(archive_path: Path, destination: Path) -> Path:
    destination.write_bytes(_members(archive_path)[DATABASE])
    return destination


def _recent_archives(target: Path) -> list[Path]:
    target.mkdir(exist_ok=True)
    recent = [_archive(target, NOW - timedelta(days=days)) for days in range(1, 8)]
    for path in recent:
        path.write_bytes(b"recent archive")
    return recent


def _old_archive(target: Path, days: int = 90) -> Path:
    # Seven younger ones exist as well: the newest seven always stay, so only then would a run prune this one.
    _recent_archives(target)
    old = _archive(target, NOW - timedelta(days=days))
    old.write_bytes(b"old archive")
    return old


def _listing(target: Path) -> list[str]:
    return sorted(path.name for path in target.iterdir() if path.name != ".lock")


def _leftovers(target: Path) -> list[str]:
    return sorted(p.name for p in target.iterdir() if p.name.startswith((".rollthedice-staging-", ".rollthedice-verify-"))
                  or p.name.endswith(".partial"))


def _main_backup(data: Path, target: Path) -> int:
    return backup_data.main(["--data", str(data), "--target", str(target)])


# 1. Consistency while the application keeps writing.
def test_snapshot_keeps_cross_table_invariant_under_concurrent_writes(tmp_path, data, target):
    with _connect(data / DATABASE) as database, database:
        database.execute("CREATE TABLE left_side (id INTEGER PRIMARY KEY, amount INTEGER, pad BLOB)")
        database.execute("CREATE TABLE right_side (id INTEGER PRIMARY KEY, amount INTEGER, pad BLOB)")
        for side in ("left_side", "right_side"):
            database.executemany(f"INSERT INTO {side} (amount, pad) VALUES (1000, ?)", [(b"p" * 2000,)] * PAIRS)
    stop, started = threading.Event(), threading.Event()
    errors: list[BaseException] = []
    commits = [0]

    def write() -> None:
        try:
            with _connect(data / DATABASE) as database:
                while not stop.is_set():
                    row = commits[0] % PAIRS + 1
                    with database:
                        database.execute("UPDATE left_side SET amount = amount - 1 WHERE id = ?", (row,))
                        database.execute("UPDATE right_side SET amount = amount + 1 WHERE id = ?", (PAIRS + 1 - row,))
                    commits[0] += 1
                    started.set()
        except BaseException as exc:  # reported to the test thread
            errors.append(exc)
            started.set()

    writer = threading.Thread(target=write, daemon=True)
    writer.start()
    try:
        assert started.wait(30)
        before = commits[0]
        for run in range(5):
            moment = NOW + timedelta(minutes=run)
            assert backup_data.run_backup(data, target, 30, now=moment) == 0
        after = commits[0]
    finally:
        stop.set()
        writer.join(60)
    assert not writer.is_alive()
    assert errors == []
    assert after > before  # the writer really was active during the backups

    for run in range(5):
        copy = _extract_database(_archive(target, NOW + timedelta(minutes=run)), tmp_path / f"copy{run}.sqlite3")
        with _connect(copy) as database:
            assert database.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            total = database.execute(
                "SELECT (SELECT SUM(amount) FROM left_side) + (SELECT SUM(amount) FROM right_side)"
            ).fetchone()[0]
        assert total == 2 * PAIRS * 1000


# 2. Committed rows that only exist in the WAL are included, open transactions are not.
def test_backup_includes_wal_only_commits_and_excludes_open_transaction(tmp_path, data, target):
    with _connect(data / DATABASE) as writer, _connect(data / DATABASE) as pending:
        writer.execute("PRAGMA wal_autocheckpoint=0")
        with writer:
            writer.execute("INSERT INTO users (name) VALUES ('only-in-wal')")
        assert (data / f"{DATABASE}-wal").stat().st_size > 0
        pending.execute("INSERT INTO users (name) VALUES ('uncommitted')")
        assert pending.in_transaction
        assert backup_data.run_backup(data, target, 30, now=NOW) == 0
        pending.rollback()
        with _connect(_extract_database(_archive(target), tmp_path / "copy.sqlite3")) as copy:
            names = {row[0] for row in copy.execute("SELECT name FROM users")}
    assert "only-in-wal" in names
    assert "uncommitted" not in names


# 3. No connection is attached to the WAL database.
def test_backup_works_without_any_open_connection(tmp_path, data, target):
    assert not (data / f"{DATABASE}-wal").exists()
    assert backup_data.run_backup(data, target, 30, now=NOW) == 0
    with _connect(_extract_database(_archive(target), tmp_path / "copy.sqlite3")) as copy:
        assert copy.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 3


# 4. Archive members and manifest.
def test_archive_members_and_manifest_describe_the_content(tmp_path, data, target, capsys):
    (data / "sub").mkdir()
    (data / "sub" / "nested.json").write_text("{}", encoding="utf-8")
    (data / "dir.json").mkdir()
    (data / ".secret").write_text("hidden", encoding="utf-8")
    (data / "notes.txt").write_text("text", encoding="utf-8")
    (data / "stats.json.bak").write_text("{}", encoding="utf-8")
    outside = tmp_path / "outside.json"
    outside.write_text('{"secret": true}', encoding="utf-8")
    (data / "linked.json").symlink_to(outside)

    assert backup_data.run_backup(data, target, 30, now=NOW) == 0
    # What the fixed selection leaves out is named, never dropped silently.
    assert "NOTE: not part of the backup: dir.json, linked.json, notes.txt, stats.json.bak, sub" in capsys.readouterr().err

    with tarfile.open(_archive(target), "r:gz") as archive:
        listed = archive.getmembers()
    assert sorted(member.name for member in listed) == sorted([MANIFEST, DATABASE, "stats.json", "leaderboard.json"])
    assert all(member.isfile() for member in listed)

    members = _members(_archive(target))
    manifest = json.loads(members[MANIFEST])
    assert set(manifest["files"]) == set(members) - {MANIFEST}
    for name, entry in manifest["files"].items():
        assert entry["sha256"] == hashlib.sha256(members[name]).hexdigest()
        assert entry["bytes"] == len(members[name])
    for name in ("stats.json", "leaderboard.json"):
        assert members[name] == (data / name).read_bytes()
        assert manifest["files"][name]["json_valid"] is True
    assert manifest["database"]["rows"] == {"users": 3, "completed_games": 2, "active_games": 1}
    assert manifest["database"]["alembic_revision"] == ["abc123"]
    assert manifest["complete"] is True
    assert manifest["created_at"] == "2026-06-15T03:00:00+00:00"
    assert manifest["not_included"] == ["dir.json", "linked.json", "notes.txt", "stats.json.bak", "sub"]


def test_usual_data_directory_reports_nothing_left_out(data, target, capsys):
    with _connect(data / DATABASE) as writer:  # keeps -wal and -shm beside the database
        with writer:
            writer.execute("INSERT INTO users (name) VALUES ('wal')")
        (data / ".deployment-notice.lock").write_text("", encoding="utf-8")
        assert backup_data.run_backup(data, target, 30, now=NOW) == 0
    assert capsys.readouterr().err == ""
    assert json.loads(_members(_archive(target))[MANIFEST])["not_included"] == []


def test_missing_counted_table_is_recorded_as_null(data, target):
    with _connect(data / DATABASE) as database, database:
        database.execute("DROP TABLE active_games")
    assert backup_data.run_backup(data, target, 30, now=NOW) == 0
    manifest = json.loads(_members(_archive(target))[MANIFEST])
    assert manifest["database"]["rows"]["active_games"] is None


def test_hidden_json_file_is_left_out_and_does_not_break_the_backup(data, target):
    # pathlib's glob yields dot files too, e.g. macOS's ``._stats.json`` beside a copied file.
    (data / ".hidden.json").write_text("{}", encoding="utf-8")
    (data / "._stats.json").write_bytes(b"\x00\x05\x16\x07")
    assert backup_data.run_backup(data, target, 30, now=NOW) == 0
    assert sorted(_members(_archive(target))) == sorted([MANIFEST, DATABASE, "stats.json", "leaderboard.json"])


# 5. Permissions.
@pytest.mark.parametrize("entry", ["run_backup", "main"])
def test_target_and_archive_are_private(data, target, entry):
    target.mkdir()
    target.chmod(0o755)
    os.umask(0o022)
    if entry == "main":
        assert _main_backup(data, target) == 0
    else:
        assert backup_data.run_backup(data, target, 30, now=NOW) == 0
    (archive,) = target.glob("rollthedice-*.tar.gz")
    assert target.stat().st_mode & 0o777 == 0o700
    assert archive.stat().st_mode & 0o777 == 0o600


# 6. The source stays as it was.
def test_backup_leaves_source_usable_and_no_temporary_files(data, target):
    before = {path.name: path.read_bytes() for path in data.iterdir()}
    assert backup_data.run_backup(data, target, 30, now=NOW) == 0
    after = {path.name for path in data.iterdir()}
    assert set(before) <= after
    assert after - set(before) <= {f"{DATABASE}-wal", f"{DATABASE}-shm"}
    for name, content in before.items():
        assert (data / name).read_bytes() == content
    with _connect(data / DATABASE) as database:
        with database:
            database.execute("INSERT INTO users (name) VALUES ('later')")
        assert database.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 4
    assert _leftovers(target) == []


# 7. A damaged or unmigrated source never replaces or removes anything.
def _corrupt_page(path: Path) -> None:
    with _connect(path) as database:
        with database:
            database.executemany("INSERT INTO users (name) VALUES (?)", [("n" * 400,)] * 2000)
            database.execute("CREATE INDEX users_name ON users (name)")
        database.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        page_size = database.execute("PRAGMA page_size").fetchone()[0]
        pages = database.execute("PRAGMA page_count").fetchone()[0]
    assert pages > 50
    with path.open("r+b") as stream:
        stream.seek(page_size * (pages // 2))
        stream.write(b"\xab" * page_size)
    # Precondition: SQLite itself notices the damage.
    try:
        with _connect(path) as database:
            verdict = database.execute("PRAGMA integrity_check").fetchall()
    except sqlite3.DatabaseError:
        return
    assert verdict != [("ok",)]


def _drop_revision_table(path: Path) -> None:
    with _connect(path) as database, database:
        database.execute("DROP TABLE alembic_version")


def _empty_revision_table(path: Path) -> None:
    with _connect(path) as database, database:
        database.execute("DELETE FROM alembic_version")


@pytest.mark.parametrize("damage", [_corrupt_page, _drop_revision_table, _empty_revision_table])
def test_rejected_database_creates_no_archive_and_prunes_nothing(data, target, damage, capsys):
    damage(data / DATABASE)
    _old_archive(target)
    _old_archive(target, 120)
    before = _listing(target)
    assert _main_backup(data, target) == 1
    assert "Backup failed:" in capsys.readouterr().err
    assert _listing(target) == before


def test_missing_database_fails(tmp_path, target, capsys):
    empty = tmp_path / "empty"
    empty.mkdir()
    assert _main_backup(empty, target) == 1
    assert "is missing" in capsys.readouterr().err
    assert not list(target.glob("rollthedice-*"))


# 8. An unreadable JSON store is archived as found and nothing is pruned.
@pytest.mark.parametrize("broken", [b'{"games": ', b"\xff\xfe\x00garbage", b"[" * 200_000], ids=["cut", "binary", "nested"])
def test_unreadable_json_keeps_archive_but_prunes_nothing(data, target, broken, capsys):
    (data / "stats.json").write_bytes(broken)
    old = _old_archive(target)
    older = _old_archive(target, 120)
    assert backup_data.run_backup(data, target, 30, now=NOW) == backup_data.EXIT_INCOMPLETE == 3
    assert "stats.json" in capsys.readouterr().err
    assert old.exists() and older.exists()
    members = _members(_archive(target))
    manifest = json.loads(members[MANIFEST])
    assert members["stats.json"] == broken
    assert manifest["files"]["stats.json"]["json_valid"] is False
    assert manifest["files"]["leaderboard.json"]["json_valid"] is True
    assert manifest["complete"] is False


# 9. Retention.
def test_successful_run_prunes_by_the_time_in_the_name(tmp_path, data, target):
    target.mkdir()
    boundary = _archive(target, NOW - timedelta(days=30))
    older = _archive(target, NOW - timedelta(days=45))
    inside = _archive(target, NOW - timedelta(days=30) + timedelta(seconds=1))
    recent = _archive(target, NOW - timedelta(days=1))
    fillers = _recent_archives(target)  # with the new archive: more than the seven that always stay
    for path in (boundary, older, inside, recent):
        path.write_bytes(b"x")
    ancient = NOW - timedelta(days=200)
    lookalikes = [
        target / "rollthedice-20260101T000000Z.tar.gz.bak",
        target / "rollthedice-manual.tar.gz",
        target / "rollthedice-20261399T000000Z.tar.gz",  # matches the pattern, is no date
    ]
    for path in lookalikes:
        path.write_bytes(b"keep")
    directory = _archive(target, ancient)
    directory.mkdir()
    elsewhere = tmp_path / "elsewhere"
    elsewhere.write_bytes(b"keep")
    link = _archive(target, ancient - timedelta(days=1))
    link.symlink_to(elsewhere)

    assert backup_data.run_backup(data, target, 30, now=NOW) == 0

    assert not boundary.exists()
    assert not older.exists()
    assert inside.exists() and recent.exists() and _archive(target).exists()
    assert all(path.exists() for path in fillers)
    assert all(path.exists() for path in lookalikes)
    assert directory.is_dir()
    assert link.is_symlink() and elsewhere.read_bytes() == b"keep"


def test_prune_never_removes_the_newest_seven(tmp_path):
    # A clock far ahead, or a long outage, makes every archive look old.
    archives = [_archive(tmp_path, NOW - timedelta(days=days)) for days in range(100, 90, -1)]
    for path in archives:
        path.write_bytes(b"x")
    far = NOW + timedelta(days=3650)
    assert backup_data.prune(tmp_path, 30, now=far) == archives[:3]
    assert sorted(tmp_path.iterdir()) == archives[3:]
    assert backup_data.prune(tmp_path, 30, now=far) == []
    assert backup_data.KEEP_MINIMUM == 7


def test_successful_run_removes_old_archives_beyond_the_newest_seven(data, target):
    # Control for every "prunes nothing" case that builds on _old_archive.
    old, older = _old_archive(target), _old_archive(target, 120)
    assert backup_data.run_backup(data, target, 30, now=NOW) == 0
    assert not old.exists() and not older.exists()
    assert all(path.exists() for path in _recent_archives(target))


# 10. Leftovers of a run that died.
def test_next_run_removes_leftovers_but_not_foreign_files(data, target):
    target.mkdir()
    staging = target / ".rollthedice-staging-ab12_xyz"  # the shape tempfile.mkdtemp gives this tool's directories
    staging.mkdir()
    (staging / DATABASE).write_bytes(b"half")
    partial = target / f"{_archive_name(NOW - timedelta(days=1))}.partial"
    partial.write_bytes(b"half")
    foreign = target / "notizen.partial"
    foreign.write_text("mine", encoding="utf-8")
    # Somebody else's working directories are never this tool's leftovers.
    kept = [target / ".staging-recovery", target / ".rollthedice-staging-recovered", target / ".rollthedice-staging-ab12-xyz"]
    for directory in kept:
        directory.mkdir()
        (directory / "good.tar.gz").write_bytes(b"keep")
    assert backup_data.run_backup(data, target, 30, now=NOW) == 0
    assert not staging.exists()
    assert not partial.exists()
    assert foreign.read_text(encoding="utf-8") == "mine"
    assert all((directory / "good.tar.gz").read_bytes() == b"keep" for directory in kept)


# 11. Not enough space.
def test_low_disk_space_aborts_before_writing_anything(data, target, monkeypatch, capsys):
    usage = namedtuple("usage", "total used free")
    monkeypatch.setattr(backup_data.shutil, "disk_usage", lambda path: usage(10**9, 10**9 - 100, 100))
    _old_archive(target)
    before = _listing(target)
    assert _main_backup(data, target) == 1
    assert "bytes free" in capsys.readouterr().err
    assert _listing(target) == before


@pytest.mark.parametrize("shortfall, expected", [(0, 0), (1, 1)])
def test_space_requirement_is_three_times_the_data(data, target, monkeypatch, shortfall, expected):
    usage = namedtuple("usage", "total used free")
    with _connect(data / DATABASE) as writer:
        writer.execute("PRAGMA wal_autocheckpoint=0")
        with writer:
            writer.execute("INSERT INTO users (name) VALUES ('wal')")
        names = (DATABASE, f"{DATABASE}-wal", "stats.json", "leaderboard.json")
        size = sum((data / name).stat().st_size for name in names)
        monkeypatch.setattr(backup_data.shutil, "disk_usage", lambda path: usage(0, 0, 3 * size - shortfall))
        assert _main_backup(data, target) == expected


# 12. Another run holds the lock.
def test_held_lock_returns_busy_and_changes_nothing(data, target):
    _old_archive(target)
    _old_archive(target, 120)
    staging = target / ".rollthedice-staging-running_"
    staging.mkdir()
    before = _listing(target)
    with (target / ".lock").open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        assert backup_data.run_backup(data, target, 30, now=NOW) == backup_data.EXIT_BUSY == 4
    assert _listing(target) == before
    assert staging.is_dir()  # it belongs to the run that holds the lock


# 13. The target must not be inside the data directory.
@pytest.mark.parametrize("relative", [".", "backups", "a/b"])
def test_target_inside_data_directory_is_rejected(data, relative, capsys):
    before = sorted(path.name for path in data.iterdir())
    with pytest.raises(backup_data.BackupError, match="outside"):
        backup_data.run_backup(data, data / relative, 30, now=NOW)
    assert _main_backup(data, data / relative) == 1
    assert "outside" in capsys.readouterr().err
    assert sorted(path.name for path in data.iterdir()) == before


def test_target_reaching_into_data_through_a_symlink_is_rejected(tmp_path, data):
    link = tmp_path / "link"
    link.symlink_to(data)
    with pytest.raises(backup_data.BackupError, match="outside"):
        backup_data.run_backup(data, link / "backups", 30, now=NOW)
    assert not (data / "backups").exists()


def test_data_directory_inside_the_target_is_rejected(tmp_path, data):
    # Cleaning up leftovers in the target must never be able to reach the live data.
    nested = tmp_path / ".rollthedice-staging-restore_" / "data"
    nested.parent.mkdir()
    data.rename(nested)
    with pytest.raises(backup_data.BackupError, match="outside"):
        backup_data.run_backup(nested, tmp_path, 30, now=NOW)
    assert (nested / DATABASE).is_file()
    assert _listing(tmp_path) == [".rollthedice-staging-restore_"]


# 17. The JSON stores must not be newer than the database copy.
def _rewrite_stats_after_each_snapshot(data: Path, monkeypatch, *, only_first: bool) -> list[Path]:
    real, calls = backup_data.snapshot_database, []

    def snapshot(source: Path, destination: Path) -> None:
        real(source, destination)
        calls.append(destination)
        if only_first and len(calls) > 1:
            return
        # A game ends right after the database was read: the application replaces the store atomically.
        fresh = data / "stats.json.new"
        fresh.write_text(json.dumps({"games": 2 + len(calls)}), encoding="utf-8")
        fresh.replace(data / "stats.json")

    monkeypatch.setattr(backup_data, "snapshot_database", snapshot)
    return calls


def test_json_rewritten_during_the_copy_restarts_the_capture(data, target, monkeypatch):
    calls = _rewrite_stats_after_each_snapshot(data, monkeypatch, only_first=True)
    assert backup_data.run_backup(data, target, 30, now=NOW) == 0
    assert len(calls) == 2
    members = _members(_archive(target))
    manifest = json.loads(members[MANIFEST])
    assert members["stats.json"] == b'{"games": 3}'
    assert manifest["json_settled"] is True and manifest["complete"] is True
    assert _leftovers(target) == []


def test_json_that_keeps_changing_yields_an_incomplete_archive(data, target, monkeypatch, capsys):
    calls = _rewrite_stats_after_each_snapshot(data, monkeypatch, only_first=False)
    old = _old_archive(target)
    assert backup_data.run_backup(data, target, 30, now=NOW) == backup_data.EXIT_INCOMPLETE
    assert len(calls) == backup_data.CAPTURE_ATTEMPTS == 3
    assert "kept changing" in capsys.readouterr().err
    manifest = json.loads(_members(_archive(target))[MANIFEST])
    assert manifest["json_settled"] is False and manifest["complete"] is False
    assert old.exists()
    assert backup_data.verify_archive(_archive(target)) == backup_data.EXIT_INCOMPLETE
    assert "kept changing" in capsys.readouterr().err


def test_json_store_that_cannot_be_read_keeps_the_database_backup(data, target, monkeypatch, capsys):
    real = Path.read_bytes

    def read_bytes(self: Path) -> bytes:
        if self.name == "stats.json" and self.parent.name == "data":
            raise OSError(errno.EIO, "Input/output error")
        return real(self)

    old = _old_archive(target)
    with monkeypatch.context() as patch:
        patch.setattr(Path, "read_bytes", read_bytes)
        assert backup_data.run_backup(data, target, 30, now=NOW) == backup_data.EXIT_INCOMPLETE
    assert "could not be read: stats.json" in capsys.readouterr().err
    members = _members(_archive(target))
    manifest = json.loads(members[MANIFEST])
    assert sorted(members) == sorted([MANIFEST, DATABASE, "leaderboard.json"])
    assert manifest["unreadable"] == ["stats.json"]
    assert manifest["not_included"] == []
    assert manifest["complete"] is False
    assert old.exists()


@pytest.mark.parametrize("failing_listing", [1, 2, 3])
def test_unlistable_data_directory_fails_instead_of_passing_without_json(data, target, monkeypatch, capsys, failing_listing):
    # Without the listing nobody knows which stores exist; an archive without them must not count as complete.
    real, listings = os.scandir, []

    def scandir(path="."):
        if not isinstance(path, int) and Path(os.fsdecode(path)).resolve() == data.resolve():
            listings.append(path)
            if len(listings) == failing_listing:
                raise OSError(errno.EIO, "Input/output error")
        return real(path)

    _old_archive(target)
    before = _listing(target)
    monkeypatch.setattr(backup_data.os, "scandir", scandir)
    assert _main_backup(data, target) == 1
    monkeypatch.undo()
    assert len(listings) == failing_listing
    assert "Input/output error" in capsys.readouterr().err
    assert _listing(target) == before


def test_json_store_with_unreadable_metadata_keeps_the_database_backup(data, target, monkeypatch):
    real = backup_data.json_state
    monkeypatch.setattr(backup_data, "json_state", lambda directory: {**real(directory), "stats.json": None})
    assert backup_data.run_backup(data, target, 30, now=NOW) == backup_data.EXIT_INCOMPLETE
    members = _members(_archive(target))
    assert sorted(members) == sorted([MANIFEST, DATABASE, "leaderboard.json"])
    assert json.loads(members[MANIFEST])["unreadable"] == ["stats.json"]


def test_store_appearing_during_the_copy_restarts_the_capture(data, target, monkeypatch):
    real, calls = backup_data.snapshot_database, []

    def snapshot(source: Path, destination: Path) -> None:
        real(source, destination)
        calls.append(destination)
        if len(calls) == 1:
            (data / "leaderboard_new.json").write_text("[]", encoding="utf-8")

    monkeypatch.setattr(backup_data, "snapshot_database", snapshot)
    assert backup_data.run_backup(data, target, 30, now=NOW) == 0
    assert len(calls) == 2
    assert _members(_archive(target))["leaderboard_new.json"] == b"[]"


def test_wal_vanishing_while_sizes_are_taken_does_not_stop_the_backup(data, target, monkeypatch):
    # SQLite removes the -wal file when the last connection closes, for example during a restart.
    real = Path.stat

    def stat(self: Path, **options):
        if self.name == f"{DATABASE}-wal":
            raise FileNotFoundError(errno.ENOENT, "No such file or directory", str(self))
        return real(self, **options)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "stat", stat)
        assert backup_data._size(data / f"{DATABASE}-wal") == 0
    assert backup_data.run_backup(data, target, 30, now=NOW) == 0


def test_failed_pruning_is_reported_without_disowning_the_new_archive(data, target, monkeypatch, capsys):
    def prune(*arguments, **options):
        raise PermissionError(errno.EACCES, "Permission denied")

    old = _old_archive(target)
    monkeypatch.setattr(backup_data, "prune", prune)
    assert _main_backup(data, target) == backup_data.EXIT_NOT_PRUNED == 6
    captured = capsys.readouterr()
    assert "Backup verified:" in captured.out
    assert "removing old archives failed" in captured.err and "Backup failed" not in captured.err
    assert old.exists()
    assert len(list(target.glob("rollthedice-*.tar.gz"))) == 9


def test_successful_run_reports_how_many_archives_remain(data, target, capsys):
    _old_archive(target)
    _old_archive(target, 120)
    assert backup_data.run_backup(data, target, 30, now=NOW) == 0
    assert "Removed 2 archives of 30 days or more; 8 kept." in capsys.readouterr().out
    assert len(list(target.glob("rollthedice-*.tar.gz"))) == 8


def test_archive_that_differs_from_the_checked_copies_is_discarded(data, target, monkeypatch, capsys):
    real = backup_data.write_archive

    def write(staging: Path, names: list[str], archive_path: Path) -> None:
        (staging / MANIFEST).write_text("{}", encoding="utf-8")  # damaged between checking and packing
        real(staging, names, archive_path)

    monkeypatch.setattr(backup_data, "write_archive", write)
    _old_archive(target)
    before = _listing(target)
    assert _main_backup(data, target) == 1
    assert "differs from the checked copies" in capsys.readouterr().err
    assert _listing(target) == before


# 14. Verification.
@pytest.fixture
def archive(data, target):
    assert backup_data.run_backup(data, target, 30, now=NOW) == 0
    return _archive(target)


def test_verify_accepts_a_fresh_archive(archive, capsys):
    before = archive.read_bytes()
    assert backup_data.main(["--verify", str(archive)]) == 0
    assert "Archive intact" in capsys.readouterr().out
    assert _leftovers(archive.parent) == []
    assert archive.read_bytes() == before


def _swap_database(path: Path) -> None:
    members = _members(path)
    other = path.parent.parent / "other.sqlite3"
    other.write_bytes(members[DATABASE])
    with _connect(other) as database:
        with database:
            database.execute("UPDATE users SET name = 'eve'")
    members[DATABASE] = other.read_bytes()
    _pack(path, members)


def _truncate(path: Path) -> None:
    content = path.read_bytes()
    path.write_bytes(content[: len(content) // 2])


def _cut_checksum(path: Path) -> None:
    # Every member is still complete; only gzip's own trailer is damaged.
    content = path.read_bytes()
    path.write_bytes(content[:-1])


def _cut_end(path: Path) -> None:
    content = path.read_bytes()
    path.write_bytes(content[:-20])


def _flip_checksum(path: Path) -> None:
    content = bytearray(path.read_bytes())
    content[-8] ^= 0xFF
    path.write_bytes(bytes(content))


def _append_garbage(path: Path) -> None:
    with path.open("ab") as stream:
        stream.write(b"not a gzip member")


def _add_member(path: Path) -> None:
    _pack(path, {**_members(path), "extra.json": b"{}"})


def _add_traversal(path: Path) -> None:
    _pack(path, {**_members(path), "../evil.json": b"{}"})


def _add_symlink(path: Path) -> None:
    link = tarfile.TarInfo("evil.json")
    link.type = tarfile.SYMTYPE
    link.linkname = str(path.parent.parent / "outside.json")
    _pack(path, _members(path), [link])


def _replace_with_symlink(path: Path) -> None:
    members = _members(path)
    del members["stats.json"]
    link = tarfile.TarInfo("stats.json")
    link.type = tarfile.SYMTYPE
    link.linkname = str(path.parent.parent / "outside.json")
    _pack(path, members, [link])


def _duplicate_member(path: Path) -> None:
    members = _members(path)
    info = tarfile.TarInfo("stats.json")
    info.size = 1
    _pack(path, members, [info])


def _drop_manifest(path: Path) -> None:
    members = _members(path)
    del members[MANIFEST]
    _pack(path, members)


def _drop_member(path: Path) -> None:
    members = _members(path)
    del members["stats.json"]
    _pack(path, members)


@pytest.mark.parametrize("tamper", [
    _swap_database, _truncate, _cut_checksum, _cut_end, _flip_checksum, _append_garbage, _add_member, _add_traversal,
    _add_symlink, _replace_with_symlink, _duplicate_member, _drop_manifest, _drop_member,
])
def test_verify_rejects_a_tampered_archive_without_leftovers(tmp_path, archive, tamper, capsys):
    tamper(archive)
    before = {path for path in tmp_path.rglob("*")}
    assert backup_data.main(["--verify", str(archive)]) == 1
    assert "Verification failed:" in capsys.readouterr().err
    assert _leftovers(archive.parent) == []
    assert {path for path in tmp_path.rglob("*")} == before
    assert not (tmp_path / "evil.json").exists()
    assert not (tmp_path / "outside.json").exists()


def test_repacking_alone_is_accepted(archive):
    # Control for the tamper cases: they fail for their change, not for being repacked.
    _pack(archive, _members(archive))
    assert backup_data.verify_archive(archive) == 0


def test_verify_marks_an_intact_but_incomplete_archive(data, target, capsys):
    # Restoring it is a decision, so a fail-fast restore must stop here.
    (data / "stats.json").write_text("{", encoding="utf-8")
    assert backup_data.run_backup(data, target, 30, now=NOW) == 3
    capsys.readouterr()
    assert backup_data.main(["--verify", str(_archive(target))]) == backup_data.EXIT_INCOMPLETE == 3
    captured = capsys.readouterr()
    assert "Archive intact" in captured.out
    assert "damaged JSON: stats.json" in captured.err
    assert _leftovers(target) == []


def test_verify_refuses_to_unpack_without_free_space(archive, monkeypatch, capsys):
    usage = namedtuple("usage", "total used free")
    monkeypatch.setattr(backup_data.shutil, "disk_usage", lambda path: usage(10**9, 10**9 - 1000, 1000))
    assert backup_data.main(["--verify", str(archive)]) == 1
    assert "not enough free space" in capsys.readouterr().err
    assert _leftovers(archive.parent) == []


def test_verify_of_a_missing_file_fails(tmp_path, capsys):
    assert backup_data.main(["--verify", str(tmp_path / "nothing.tar.gz")]) == 1
    assert "Verification failed:" in capsys.readouterr().err


# 15. Status line.
def test_status_of_a_fresh_archive(archive, capsys):
    capsys.readouterr()
    assert backup_data.report_status(archive.parent, 36, now=NOW + timedelta(hours=5)) == 0
    output = capsys.readouterr().out
    assert output.count("\n") == 1
    assert archive.name in output and "5.0 h old" in output


def test_status_through_main_uses_the_current_time(data, target, capsys):
    assert _main_backup(data, target) == 0
    capsys.readouterr()
    assert backup_data.main(["--status", "--target", str(target)]) == 0
    assert capsys.readouterr().out.startswith("Latest daily backup: rollthedice-")


@pytest.mark.parametrize("state", ["empty", "missing", "overdue"])
def test_status_warns_when_the_backup_is_absent_or_overdue(tmp_path, capsys, state):
    directory = tmp_path / "status"
    if state != "missing":
        directory.mkdir()
    if state == "overdue":
        _archive(directory, NOW - timedelta(hours=100)).write_bytes(b"x")
        _archive(directory, NOW - timedelta(hours=36, seconds=1)).write_bytes(b"x")
    assert backup_data.report_status(directory, 36, now=NOW) == backup_data.EXIT_STALE == 5
    output = capsys.readouterr().out
    assert output.startswith("WARNING:")
    assert output.count("\n") == 1
    assert backup_data.main(["--status", "--target", str(directory)]) == 5
    assert capsys.readouterr().out.startswith("WARNING:")


def test_status_warns_about_an_archive_dated_in_the_future(tmp_path, capsys):
    # After a wrong clock it would look fresh for as long as its date lies ahead.
    _archive(tmp_path, NOW - timedelta(hours=2)).write_bytes(b"x")
    ahead = _archive(tmp_path, NOW + timedelta(days=60))
    ahead.write_bytes(b"x")
    assert backup_data.report_status(tmp_path, 36, now=NOW) == backup_data.EXIT_STALE
    output = capsys.readouterr().out
    assert output.startswith("WARNING:") and "future" in output and output.count("\n") == 1
    ahead.unlink()
    _archive(tmp_path, NOW + timedelta(minutes=5)).write_bytes(b"x")  # ordinary clock difference
    assert backup_data.report_status(tmp_path, 36, now=NOW) == 0


# 16. Command line.
@pytest.mark.parametrize("arguments", [
    [],
    ["--verify", "a.tar.gz", "--data", "d"],
    ["--status"],
    ["--data", "d", "--target", "t", "--keep-days", "0"],
])
def test_invalid_command_lines_are_usage_errors(arguments, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    with pytest.raises(SystemExit) as raised:
        backup_data.main(arguments)
    assert raised.value.code == 2
    assert list(tmp_path.iterdir()) == []


def test_script_runs_in_isolated_mode(tmp_path, data, target):
    result = subprocess.run(
        [sys.executable, "-I", str(SCRIPT), "--data", str(data), "--target", str(target)],
        cwd=tmp_path, capture_output=True, text=True, timeout=120, check=False,
    )
    assert result.returncode == 0, result.stderr
    assert "Backup verified:" in result.stdout
    assert len(list(target.glob("rollthedice-*.tar.gz"))) == 1
