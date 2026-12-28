#!/usr/bin/env python3
"""Take, check and prune the daily production backup of the data directory.

The systemd timer runs this file with the production host's system Python
(3.12), so it uses the standard library only and no newer syntax. The database
is copied through SQLite's online backup interface while the application keeps
writing: nothing here stops, locks out or changes the running service.

    backup_data.py --data DATA --target TARGET [--keep-days 30]
    backup_data.py --verify ARCHIVE
    backup_data.py --status --target TARGET [--max-age-hours 36]

Exit codes: 0 done, 1 failed (no archive written, nothing removed), 3 archive
kept but incomplete (nothing removed), 4 another run holds the lock, 5 the
newest archive is missing, overdue or dated in the future, 6 archive written
and checked, but removing old archives failed.
"""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import gzip
import hashlib
import json
import os
import re
import shutil
import sqlite3
import sys
import tarfile
import tempfile
import zlib
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import quote

ROOT = Path(__file__).resolve().parents[1]
DATABASE_NAME = "rollthedice.sqlite3"
MANIFEST_NAME = "MANIFEST.json"
ARCHIVE_PATTERN = re.compile(r"rollthedice-(\d{8}T\d{6}Z)\.tar\.gz")
TIMESTAMP_FORMAT = "%Y%m%dT%H%M%SZ"
# Fixed statements: a table name never reaches SQL from outside this file.
ROW_COUNT_QUERIES = {
    "users": "SELECT COUNT(*) FROM users",
    "completed_games": "SELECT COUNT(*) FROM completed_games",
    "active_games": "SELECT COUNT(*) FROM active_games",
}
# Staging copy, archive and a margin must fit beside the existing archives.
FREE_SPACE_FACTOR = 3
# Age alone never empties the directory: not after a long outage and not when
# a wrong system clock makes every archive look old.
KEEP_MINIMUM = 7
CAPTURE_ATTEMPTS = 3
CLOCK_TOLERANCE = timedelta(hours=1)
# Only directories that carry this tool's own name are ever cleaned up.
# tempfile.mkdtemp appends eight characters of this alphabet to the prefix.
STAGING_PREFIX = ".rollthedice-staging-"
STAGING_PATTERN = re.compile(re.escape(STAGING_PREFIX) + r"[a-z0-9_]{8}")
VERIFY_PREFIX = ".rollthedice-verify-"
CHUNK = 1 << 20

EXIT_OK = 0
EXIT_FAILED = 1
EXIT_INCOMPLETE = 3  # Archive kept, but a JSON file was unreadable: nothing pruned.
EXIT_BUSY = 4
EXIT_STALE = 5
EXIT_NOT_PRUNED = 6


class BackupError(Exception):
    """A step failed. The caller keeps every existing archive."""


def _read_only_uri(path: Path, *, immutable: bool = False) -> str:
    return f"file:{quote(str(path))}?mode=ro" + ("&immutable=1" if immutable else "")


def snapshot_database(source: Path, destination: Path) -> None:
    """Copy one committed read snapshot, WAL content included, into a new file.

    A single backup step holds one read transaction for the whole copy. In WAL
    mode that never blocks the application's writers, and the copy cannot mix
    pages of two different moments.
    """
    try:
        with (
            contextlib.closing(sqlite3.connect(_read_only_uri(source), uri=True, timeout=60)) as live,
            contextlib.closing(sqlite3.connect(destination)) as copy,
        ):
            live.backup(copy)
    except sqlite3.Error as exc:
        raise BackupError(f"database copy failed: {exc}") from exc


def inspect_database(path: Path) -> dict:
    """Prove that a copy is a sound, migrated database and describe it."""
    try:
        # ``immutable`` reads the single file as it is and creates no -wal/-shm
        # beside a copy that is about to be archived or thrown away.
        with contextlib.closing(sqlite3.connect(_read_only_uri(path, immutable=True), uri=True)) as database:
            verdict = [str(row[0]) for row in database.execute("PRAGMA integrity_check")]
            if verdict != ["ok"]:
                raise BackupError("integrity_check failed: " + "; ".join(verdict[:5]))
            tables = {row[0] for row in database.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
            if "alembic_version" not in tables:
                raise BackupError("the copy has no alembic_version table")
            revisions = sorted(str(row[0]) for row in database.execute("SELECT version_num FROM alembic_version"))
            if not revisions:
                raise BackupError("the copy has no Alembic revision")
            rows = {
                table: database.execute(query).fetchone()[0] if table in tables else None
                for table, query in ROW_COUNT_QUERIES.items()
            }
    except sqlite3.Error as exc:
        raise BackupError(f"database check failed: {exc}") from exc
    return {"integrity_check": "ok", "alembic_revision": revisions, "rows": rows}


def json_state(data: Path) -> dict[str, tuple[int, int, int] | None]:
    """Identity of every JSON store: the visible regular ``*.json`` files.

    An atomic replace, which is how the application writes them, always changes
    the identity. ``None`` marks a store whose metadata cannot be read. Failing
    to list the directory itself raises: without the listing nobody knows which
    stores exist. (pathlib's glob would return nothing in that case, and it
    also yields dot files such as macOS's ``._stats.json``.)
    """
    state: dict[str, tuple[int, int, int] | None] = {}
    with os.scandir(data) as entries:
        for entry in entries:
            if entry.name.startswith(".") or not entry.name.endswith(".json"):
                continue
            try:
                if entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                    continue
                status = entry.stat(follow_symlinks=False)
            except FileNotFoundError:
                continue  # Replaced this instant: the comparison after the copy notices.
            except OSError:
                state[entry.name] = None
                continue
            state[entry.name] = (status.st_ino, status.st_size, status.st_mtime_ns)
    return state


def copy_json_files(data: Path, staging: Path, state: dict) -> tuple[dict[str, bool], list[str]]:
    """Copy exactly the listed JSON stores; tell which parse and which cannot be read.

    The application replaces these files atomically, so a copy is always one
    complete version. A damaged store is archived as found and one that cannot
    be read at all is named: neither may cost the database copy. Failing to
    write the copy is a different matter and ends the run.
    """
    readable: dict[str, bool] = {}
    unreadable: list[str] = []
    for name in sorted(state):
        if name == MANIFEST_NAME:
            raise BackupError(f"{data / name} uses the name reserved for the archive manifest")
        try:
            if state[name] is None:
                raise OSError("metadata unreadable")
            content = (data / name).read_bytes()
        except OSError:
            unreadable.append(name)
            continue
        (staging / name).write_bytes(content)
        try:
            json.loads(content.decode("utf-8"))
        except (ValueError, RecursionError):
            readable[name] = False
        else:
            readable[name] = True
    return readable, unreadable


def gaps(manifest: dict) -> list[str]:
    """Why an archive, although intact, does not hold a complete data directory."""
    reasons = []
    files = manifest.get("files") or {}
    damaged = sorted(name for name, entry in files.items() if entry.get("json_valid") is False)
    if damaged:
        reasons.append(f"damaged JSON: {', '.join(damaged)}")
    if manifest.get("unreadable"):
        reasons.append(f"JSON that could not be read: {', '.join(manifest['unreadable'])}")
    if manifest.get("json_settled") is False:
        reasons.append("JSON files kept changing during the copy")
    return reasons


def not_included(data: Path, archived: set[str]) -> list[str]:
    """Visible entries of the data directory that the archive does not hold.

    The backup copies a fixed selection. Anything the application starts to
    keep beside it must show up here instead of being left out silently.
    """
    own = {DATABASE_NAME} | {f"{DATABASE_NAME}{suffix}" for suffix in ("-wal", "-shm", "-journal")}
    return sorted(
        entry.name for entry in data.iterdir() if not entry.name.startswith(".") and entry.name not in own | archived
    )


def _size(path: Path) -> int:
    """Size of a file that may vanish at any moment, such as SQLite's -wal."""
    try:
        return path.stat().st_size
    except FileNotFoundError:
        return 0


def _digest(path: Path) -> tuple[str, int]:
    digest, size = hashlib.sha256(), 0
    with path.open("rb") as stream:
        while chunk := stream.read(CHUNK):
            digest.update(chunk)
            size += len(chunk)
    return digest.hexdigest(), size


def _application_state() -> dict:
    """Best effort only: the archive is valid without knowing its release."""
    state: dict[str, str | None] = {"version": None, "deployed_revision": None}
    with contextlib.suppress(OSError, ValueError, TypeError, AttributeError):
        version = json.loads((ROOT / "app" / "version.json").read_text(encoding="utf-8")).get("version")
        state["version"] = version if isinstance(version, str) else None
    with contextlib.suppress(OSError, ValueError):
        revision = (ROOT / ".git" / "rollthedice-last-deployed").read_text(encoding="utf-8").strip()
        state["deployed_revision"] = revision if re.fullmatch(r"[0-9a-f]{40}", revision) else None
    return state


def _root_owned(member: tarfile.TarInfo) -> tarfile.TarInfo:
    member.uid = member.gid = 0
    member.uname = member.gname = "root"
    member.mode = 0o600
    return member


def write_archive(staging: Path, names: list[str], archive_path: Path) -> None:
    """Create the archive privately from its first byte and flush it to disk."""
    descriptor = os.open(archive_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as raw:
        with tarfile.open(fileobj=raw, mode="w:gz", compresslevel=6) as archive:
            for name in names:
                archive.add(staging / name, arcname=name, recursive=False, filter=_root_owned)
        raw.flush()
        os.fsync(raw.fileno())


def read_archive(archive_path: Path, extract_to: Path | None = None) -> dict[str, tuple[str, int]]:
    """Hash every member of an archive, optionally writing it into a directory.

    Members are written by this function under their validated flat name; the
    archive never decides a path, a link, a mode or an owner.
    """
    members: dict[str, tuple[str, int]] = {}
    try:
        with gzip.open(archive_path, "rb") as stream:
            with tarfile.open(fileobj=stream, mode="r|") as archive:
                for member in archive:
                    name = member.name
                    expected = name in (MANIFEST_NAME, DATABASE_NAME) or name.endswith(".json")
                    flat = Path(name).name == name and not name.startswith(".")
                    if not (member.isfile() and expected and flat) or name in members:
                        raise BackupError(f"unexpected archive member {name!r}")
                    if extract_to is not None and shutil.disk_usage(extract_to).free < 2 * member.size:
                        raise BackupError(f"not enough free space to unpack {name}")
                    source = archive.extractfile(member)
                    if source is None:
                        raise BackupError(f"archive member {name!r} has no content")
                    digest, size = hashlib.sha256(), 0
                    with contextlib.ExitStack() as stack:
                        stack.enter_context(source)
                        target = stack.enter_context((extract_to / name).open("xb")) if extract_to is not None else None
                        while chunk := source.read(CHUNK):
                            digest.update(chunk)
                            size += len(chunk)
                            if target is not None:
                                target.write(chunk)
                    members[name] = (digest.hexdigest(), size)
            # tarfile stops at its end-of-archive marker. Only reading on to the
            # end of the file makes gzip compare its stored checksum and length,
            # which is what reveals an archive cut off in its last bytes.
            while stream.read(CHUNK):
                pass
    except (tarfile.TarError, EOFError, zlib.error, gzip.BadGzipFile) as exc:
        raise BackupError(f"archive is unreadable: {exc}") from exc
    return members


def _matches_manifest(members: dict[str, tuple[str, int]], files: dict) -> None:
    if set(members) != set(files) | {MANIFEST_NAME}:
        raise BackupError("archive members do not match the manifest")
    for name, entry in files.items():
        if members[name] != (entry["sha256"], entry["bytes"]):
            raise BackupError(f"checksum mismatch for {name}")


def list_archives(target: Path) -> list[tuple[datetime, Path]]:
    """Completed archives by the time in their name, oldest first."""
    found = []
    for entry in target.iterdir():
        match = ARCHIVE_PATTERN.fullmatch(entry.name)
        if match is None or entry.is_symlink() or not entry.is_file():
            continue
        try:
            stamp = datetime.strptime(match[1], TIMESTAMP_FORMAT).replace(tzinfo=timezone.utc)
        except ValueError:
            continue
        found.append((stamp, entry))
    return sorted(found)


def prune(target: Path, keep_days: int, *, now: datetime) -> list[Path]:
    """Remove archives of ``keep_days`` or more, never the newest ``KEEP_MINIMUM``."""
    cutoff = now - timedelta(days=keep_days)
    removed = []
    for stamp, archive in list_archives(target)[:-KEEP_MINIMUM]:
        if stamp <= cutoff:
            archive.unlink()
            removed.append(archive)
    return removed


@contextlib.contextmanager
def _exclusive(target: Path):
    descriptor = os.open(target / ".lock", os.O_RDWR | os.O_CREAT, 0o600)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
        else:
            yield True
    finally:
        os.close(descriptor)


def _remove_leftovers(target: Path) -> None:
    """Under the lock, anything unfinished belongs to a run that died."""
    for entry in target.iterdir():
        if entry.is_symlink():
            continue
        if entry.is_dir() and STAGING_PATTERN.fullmatch(entry.name):
            shutil.rmtree(entry, ignore_errors=True)
        elif entry.is_file() and entry.name.endswith(".partial") and ARCHIVE_PATTERN.fullmatch(entry.name[:-8]):
            entry.unlink()


def _sync_directory(directory: Path) -> None:
    descriptor = os.open(directory, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def run_backup(data: Path, target: Path, keep_days: int, *, now: datetime | None = None) -> int:
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    data, target = data.resolve(), target.resolve()
    database = data / DATABASE_NAME
    if not database.is_file():
        raise BackupError(f"{database} is missing")
    if target == data or data in target.parents or target in data.parents:
        raise BackupError("the data directory and the target must lie outside each other")
    target.mkdir(mode=0o700, parents=True, exist_ok=True)
    os.chmod(target, 0o700)
    with _exclusive(target) as acquired:
        if not acquired:
            print("Another backup run holds the lock; nothing done.", file=sys.stderr)
            return EXIT_BUSY
        _remove_leftovers(target)
        stores = sum(identity[1] for identity in json_state(data).values() if identity)
        size = _size(database) + _size(data / f"{DATABASE_NAME}-wal") + stores
        free = shutil.disk_usage(target).free
        if free < FREE_SPACE_FACTOR * size:
            raise BackupError(f"only {free} bytes free in {target}; {FREE_SPACE_FACTOR * size} are required")
        name = f"rollthedice-{now.strftime(TIMESTAMP_FORMAT)}.tar.gz"
        final, partial = target / name, target / f"{name}.partial"
        if final.exists():
            raise BackupError(f"{final} already exists")
        staging = Path(tempfile.mkdtemp(prefix=STAGING_PREFIX, dir=target))
        try:
            for attempt in range(1, CAPTURE_ATTEMPTS + 1):
                before = json_state(data)
                snapshot_database(database, staging / DATABASE_NAME)
                readable, unreadable = copy_json_files(data, staging, before)
                # A game that ended during the capture rewrote a store. Restored
                # beside the older database copy, the application would import
                # that game from the store as a legacy result: start again.
                settled = json_state(data) == before
                if settled or attempt == CAPTURE_ATTEMPTS:
                    break
                for entry in staging.iterdir():
                    entry.unlink()
            skipped = not_included(data, {*readable, *unreadable})
            inspection = inspect_database(staging / DATABASE_NAME)
            files: dict[str, dict] = {}
            for file_name in (DATABASE_NAME, *sorted(readable)):
                digest, length = _digest(staging / file_name)
                files[file_name] = {"sha256": digest, "bytes": length}
                if file_name in readable:
                    files[file_name]["json_valid"] = readable[file_name]
            manifest = {
                "format": 1,
                "created_at": now.isoformat(timespec="seconds"),
                "application": _application_state(),
                "database": {"file": DATABASE_NAME, **inspection},
                "files": files,
                "json_settled": settled,
                "unreadable": unreadable,
                "not_included": skipped,
                "complete": settled and not unreadable and all(readable.values()),
            }
            manifest_bytes = (json.dumps(manifest, indent=2, sort_keys=True) + "\n").encode("utf-8")
            (staging / MANIFEST_NAME).write_bytes(manifest_bytes)
            write_archive(staging, [MANIFEST_NAME, *files], partial)
            # Read the finished file back, manifest included, before it counts.
            staged = {file_name: (entry["sha256"], entry["bytes"]) for file_name, entry in files.items()}
            staged[MANIFEST_NAME] = (hashlib.sha256(manifest_bytes).hexdigest(), len(manifest_bytes))
            if read_archive(partial) != staged:
                raise BackupError("the written archive differs from the checked copies")
            archive_bytes = partial.stat().st_size
            os.replace(partial, final)
            _sync_directory(target)
        except BaseException:
            with contextlib.suppress(FileNotFoundError):
                partial.unlink()
            raise
        finally:
            shutil.rmtree(staging, ignore_errors=True)
        rows = ", ".join(f"{table}={count}" for table, count in inspection["rows"].items())
        print(f"Backup verified: {final} ({archive_bytes} bytes; {rows})")
        if skipped:
            print(f"NOTE: not part of the backup: {', '.join(skipped)}", file=sys.stderr)
        if not manifest["complete"]:
            print(f"WARNING: incomplete backup ({'; '.join(gaps(manifest))}). Archive kept, nothing pruned.", file=sys.stderr)
            return EXIT_INCOMPLETE
        try:
            kept = len(list_archives(target))
            removed = prune(target, keep_days, now=now)
        except OSError as exc:
            # The new archive stands; only the housekeeping is unfinished.
            print(f"WARNING: the backup is complete, but removing old archives failed: {exc}", file=sys.stderr)
            return EXIT_NOT_PRUNED
        print(f"Removed {len(removed)} archives of {keep_days} days or more; {kept - len(removed)} kept.")
        return EXIT_OK


def verify_archive(archive_path: Path) -> int:
    """Unpack one archive beside itself, check it completely and clean up."""
    archive_path = archive_path.resolve()
    if not archive_path.is_file():
        raise BackupError(f"{archive_path} is not a file")
    with tempfile.TemporaryDirectory(prefix=VERIFY_PREFIX, dir=archive_path.parent) as directory:
        extracted = Path(directory)
        members = read_archive(archive_path, extracted)
        try:
            manifest = json.loads((extracted / MANIFEST_NAME).read_text(encoding="utf-8"))
            files, recorded = manifest["files"], manifest["database"]
            _matches_manifest(members, files)
            if DATABASE_NAME not in files:
                raise BackupError("the archive holds no database")
            inspection = inspect_database(extracted / DATABASE_NAME)
            if (inspection["rows"], inspection["alembic_revision"]) != (recorded["rows"], recorded["alembic_revision"]):
                raise BackupError("the database does not match its manifest")
            complete, missing = manifest.get("complete") is True, gaps(manifest)
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
            raise BackupError(f"manifest is unreadable: {exc!r}") from exc
    rows = ", ".join(f"{table}={count}" for table, count in inspection["rows"].items())
    print(f"Archive intact: {archive_path.name} from {manifest.get('created_at')}")
    print(f"Database: integrity_check ok, Alembic {', '.join(inspection['alembic_revision'])}, {rows}")
    if not complete:
        # Sound bytes, but not a whole data directory: restoring it is a decision.
        print(f"WARNING: incomplete when the backup ran ({'; '.join(missing) or 'not marked complete'})", file=sys.stderr)
        return EXIT_INCOMPLETE
    return EXIT_OK


def report_status(target: Path, max_age_hours: float, *, now: datetime | None = None) -> int:
    """One line for the deployment log; non-zero when the backup is overdue."""
    now = (now or datetime.now(timezone.utc)).astimezone(timezone.utc)
    try:
        found = list_archives(target)
    except OSError as exc:
        print(f"WARNING: cannot read {target}: {exc.strerror or exc}")
        return EXIT_STALE
    if not found:
        print(f"WARNING: no daily backup in {target}")
        return EXIT_STALE
    stamp, newest = found[-1]
    if stamp - now > CLOCK_TOLERANCE:
        # It would count as fresh for as long as its date lies ahead.
        print(f"WARNING: {newest.name} is dated in the future; check the system clock and {target}")
        return EXIT_STALE
    age = (now - stamp).total_seconds() / 3600
    summary = f"{newest.name}, {age:.1f} h old, {len(found)} archives kept"
    if age > max_age_hours:
        print(f"WARNING: latest daily backup is overdue: {summary}")
        return EXIT_STALE
    print(f"Latest daily backup: {summary}")
    return EXIT_OK


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Daily backup of the RollTheDice data directory.")
    parser.add_argument("--data", type=Path, help="live data directory")
    parser.add_argument("--target", type=Path, help="directory that holds the archives")
    parser.add_argument("--keep-days", type=int, default=30)
    parser.add_argument("--verify", type=Path, metavar="ARCHIVE", help="check one archive without touching live data")
    parser.add_argument("--status", action="store_true", help="report the age of the newest archive")
    parser.add_argument("--max-age-hours", type=float, default=36)
    arguments = parser.parse_args(argv)
    if arguments.verify is not None and (arguments.status or arguments.data or arguments.target):
        parser.error("--verify takes no other mode or directory")
    if arguments.status and (arguments.data or arguments.target is None):
        parser.error("--status needs --target and no --data")
    if arguments.verify is None and not arguments.status and (arguments.data is None or arguments.target is None):
        parser.error("a backup needs --data and --target")
    if arguments.keep_days < 1 or arguments.max_age_hours <= 0:
        parser.error("--keep-days and --max-age-hours must be positive")
    os.umask(0o077)
    try:
        if arguments.verify is not None:
            return verify_archive(arguments.verify)
        if arguments.status:
            return report_status(arguments.target, arguments.max_age_hours)
        return run_backup(arguments.data, arguments.target, arguments.keep_days)
    except (BackupError, OSError) as exc:
        action = "Verification" if arguments.verify is not None else "Backup"
        print(f"{action} failed: {exc}", file=sys.stderr)
    return EXIT_FAILED


if __name__ == "__main__":
    sys.exit(main())
