"""Start `karrio test` from a saved copy of the migrated SQLite test database.

Creating the in-memory test database applies every migration (441 in December
2026). That is about 25 s of the 30 s a run needs before its first test, most
of it Django rendering the model state again after each migration. The
migrated database only depends on the migrations, so `TestRunner` saves it once
per set of migrations and copies it back into memory on later runs. `migrate`
still runs after a restore and finds nothing to apply.

A snapshot is named after `fingerprint`: the bytes of every migration file and
of the karrio modules those files import, the settings the migrations read,
and the Django, SQLite and Python versions. What the imported modules import
in turn is not part of it. `KARRIO_TEST_DB_CACHE=0` migrates from scratch and
leaves the snapshots in `directory()` alone.

Only an in-memory SQLite test database is restored. PostgreSQL (CI), a test
database on disk, `--parallel`, `TEST["MIGRATE"] = False` and apps whose tables
are created without migrations all take Django's own path.
"""

import contextlib
import hashlib
import logging
import os
import re
import sqlite3
import sys
import tempfile
import typing
from pathlib import Path

import django
from django.apps import apps
from django.conf import settings
from django.db import connections
from django.db.migrations.loader import MigrationLoader
from django.test.runner import DiscoverRunner

FORMAT = 1
KEPT_SNAPSHOTS = 5
SWITCH = "KARRIO_TEST_DB_CACHE"
DIRECTORY = "KARRIO_TEST_DB_CACHE_DIR"
# Settings that decide which migrations exist and where they apply.
STRUCTURAL_SETTINGS = (
    "INSTALLED_APPS",
    "MIGRATION_MODULES",
    "DATABASE_ROUTERS",
    "DEFAULT_AUTO_FIELD",
)
SETTING_REFERENCE = re.compile(rb"\bsettings\.([A-Z][A-Z0-9_]*)")
KARRIO_IMPORT = re.compile(rb"^\s*(?:from|import)\s+(karrio[\w.]*)", re.MULTILINE)

Sources = typing.Dict[typing.Tuple[str, str], bytes]


def enabled() -> bool:
    return os.environ.get(SWITCH, "1").strip().lower() not in ("0", "false", "off")


def directory() -> Path:
    custom = os.environ.get(DIRECTORY)
    if custom:
        return Path(custom)

    cache_home = os.environ.get("XDG_CACHE_HOME") or Path.home() / ".cache"
    return Path(cache_home) / "karrio" / "test-db"


def memory_name(connection) -> typing.Optional[str]:
    """The shared in-memory name Django gives this test database, or None when
    the database is not one this module restores."""
    test = connection.settings_dict["TEST"]
    if (
        connection.vendor != "sqlite"
        or test.get("MIGRATE") is False
        or test.get("MIRROR")
    ):
        return None

    name = connection.creation._get_test_db_name()
    shared = connection.creation.is_in_memory_db(name) and "cache=shared" in name
    return name if shared else None


def migration_sources() -> typing.Optional[Sources]:
    """The bytes of every migration file by (app label, name), or None when a
    table would be created from a model instead of a migration."""
    loader = MigrationLoader(None, load=False)
    loader.load_disk()
    files = {
        key: getattr(sys.modules[migration.__module__], "__file__", None)
        for key, migration in loader.disk_migrations.items()
    }
    synced_models = [
        model
        for label in loader.unmigrated_apps
        for model in apps.get_app_config(label).get_models()
    ]
    if synced_models or not all(files.values()):
        return None

    return {key: Path(file).read_bytes() for key, file in files.items()}


def imported_modules(sources: Sources) -> typing.Dict[str, bytes]:
    """The bytes of the karrio modules that the migrations import, by name:
    custom fields and default functions decide what a migration creates."""
    names = {
        name.decode()
        for source in sources.values()
        for name in KARRIO_IMPORT.findall(source)
    }
    files = {name: getattr(sys.modules.get(name), "__file__", None) for name in names}
    return {name: Path(file).read_bytes() for name, file in files.items() if file}


def fingerprint(connection, sources: Sources) -> str:
    """Hash of what the migrated test database of `connection` is made from."""
    digest = hashlib.sha256()

    def add(*parts):
        for part in parts:
            data = part if isinstance(part, bytes) else str(part).encode()
            digest.update(len(data).to_bytes(8, "big") + data)

    add(
        FORMAT,
        django.get_version(),
        sqlite3.sqlite_version,
        sys.version_info[:2],
        connection.alias,
        connection.settings_dict["ENGINE"],
        connection.settings_dict["OPTIONS"],
    )

    referenced = {
        name.decode()
        for source in sources.values()
        for name in SETTING_REFERENCE.findall(source)
    }
    swappable = {
        model._meta.swappable
        for model in apps.get_models(include_swapped=True)
        if model._meta.swappable
    }
    # Feature flags reach migrations through helpers as well as by name.
    flags = {
        name
        for name in dir(settings)
        if name.isupper() and isinstance(getattr(settings, name), bool)
    }
    for name in sorted({*STRUCTURAL_SETTINGS, *referenced, *swappable, *flags}):
        add(name, repr(getattr(settings, name, None)))

    for name, source in sorted(imported_modules(sources).items()):
        add(name, source)

    for (label, name), source in sorted(sources.items()):
        add(label, name, source)

    return digest.hexdigest()


def snapshot_path(connection) -> typing.Optional[Path]:
    sources = migration_sources()
    if sources is None:
        return None

    return directory() / f"{fingerprint(connection, sources)}.sqlite3"


def restore(snapshot: Path, name: str) -> typing.Optional[sqlite3.Connection]:
    """Copy `snapshot` into the in-memory database `name`.

    Returns the connection that keeps that database alive until Django opens
    its own, or None when there is no usable snapshot. A damaged snapshot is
    removed, so the run migrates and saves a new one.
    """
    if not snapshot.is_file():
        return None

    keeper = sqlite3.connect(name, uri=True)
    try:
        if keeper.execute("SELECT count(*) FROM sqlite_master").fetchone()[0]:
            raise sqlite3.DatabaseError(f"{name} already has tables")
        source = sqlite3.connect(f"{snapshot.as_uri()}?mode=ro", uri=True)
        with contextlib.closing(source):
            if source.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise sqlite3.DatabaseError(f"{snapshot} failed the integrity check")
            source.backup(keeper)
    except sqlite3.Error:
        keeper.close()
        with contextlib.suppress(OSError):
            snapshot.unlink()
        return None

    # Mark the snapshot as used, so prune() removes the oldest ones first.
    with contextlib.suppress(OSError):
        os.utime(snapshot)
    return keeper


def save(connection, snapshot: Path) -> None:
    """Write the database behind `connection` to `snapshot` in one step, so
    another run never reads half a file."""
    snapshot.parent.mkdir(parents=True, exist_ok=True)
    handle, partial = tempfile.mkstemp(dir=snapshot.parent, suffix=".partial")
    os.close(handle)
    try:
        connection.ensure_connection()
        with contextlib.closing(sqlite3.connect(partial)) as target:
            connection.connection.backup(target)
        os.replace(partial, snapshot)
    finally:
        with contextlib.suppress(OSError):
            os.unlink(partial)
    prune(snapshot.parent)


def prune(folder: Path, keep: int = KEPT_SNAPSHOTS) -> None:
    """Remove all but the `keep` most recently used snapshots."""
    with contextlib.suppress(OSError):
        snapshots = sorted(
            folder.glob("*.sqlite3"),
            key=lambda path: path.stat().st_mtime,
            reverse=True,
        )
        for stale in snapshots[keep:]:
            stale.unlink()


class TestRunner(DiscoverRunner):
    """Django's runner, with the migrated test database restored from a
    snapshot where one exists and saved where it does not."""

    def setup_databases(self, **kwargs):
        targets = self.snapshot_targets(kwargs.get("aliases"))
        keepers = {
            alias: restore(snapshot, name)
            for alias, (name, snapshot) in targets.items()
        }
        for alias in [alias for alias, keeper in keepers.items() if keeper]:
            self.log(
                f"Restored the migrated test database for alias '{alias}' from "
                f"{targets[alias][1]} (set {SWITCH}=0 to migrate from scratch)."
            )

        try:
            old_config = super().setup_databases(**kwargs)
        finally:
            # Django holds its own connection by now. If setup failed before
            # that, closing the last connection drops the restored database.
            for keeper in filter(None, keepers.values()):
                keeper.close()

        for alias, (name, snapshot) in targets.items():
            migrated = connections[alias].settings_dict["NAME"] == name
            if keepers[alias] is None and migrated:
                self.save_snapshot(alias, snapshot)

        return old_config

    def snapshot_targets(self, aliases) -> typing.Dict[str, typing.Tuple[str, Path]]:
        """The in-memory name and snapshot file of each test database that
        this run creates and that may come from a snapshot."""
        if not enabled() or self.parallel > 1:
            return {}

        names = {
            alias: memory_name(connections[alias])
            for alias in connections
            if aliases is None or alias in aliases
        }
        paths = {
            alias: snapshot_path(connections[alias])
            for alias, name in names.items()
            if name
        }
        return {alias: (names[alias], path) for alias, path in paths.items() if path}

    def save_snapshot(self, alias: str, snapshot: Path) -> None:
        try:
            save(connections[alias], snapshot)
        except (sqlite3.Error, OSError) as error:
            self.log(
                f"Migrated test database for alias '{alias}' not saved: {error}",
                logging.WARNING,
            )
        else:
            self.log(
                f"Saved the migrated test database for alias '{alias}' to {snapshot}."
            )
