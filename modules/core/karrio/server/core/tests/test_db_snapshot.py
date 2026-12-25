"""Tests for the snapshots of the migrated SQLite test database.

They use database files and in-memory databases of their own, so they run the
same on PostgreSQL (CI) and on SQLite.
"""

import contextlib
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from django.test import override_settings

from karrio.server.core import db_snapshot

FIELDS = "karrio.server.core.fields"
MIGRATION = f"import {FIELDS}\nurl = settings.SNAPSHOT_URL\n".encode()


def connection(
    vendor="sqlite", name="file:memorydb_x?mode=memory&cache=shared", **test
):
    return SimpleNamespace(
        vendor=vendor,
        alias="default",
        settings_dict={"ENGINE": "engine", "OPTIONS": {}, "TEST": test},
        creation=SimpleNamespace(
            _get_test_db_name=lambda: name,
            is_in_memory_db=lambda value: "mode=memory" in value,
        ),
    )


class TestFingerprint(unittest.TestCase):
    """What must lead to a new snapshot."""

    def fingerprint(self, sources=None):
        return db_snapshot.fingerprint(
            connection(), sources or {("core", "0001_initial"): MIGRATION}
        )

    def test_is_stable(self):
        self.assertEqual(self.fingerprint(), self.fingerprint())

    def test_changes_with_a_migration(self):
        edited = {("core", "0001_initial"): MIGRATION + b"# edited"}
        added = {
            ("core", "0001_initial"): MIGRATION,
            ("core", "0002_more"): b"",
        }
        self.assertEqual(
            len(
                {self.fingerprint(), self.fingerprint(edited), self.fingerprint(added)}
            ),
            3,
        )

    def test_changes_with_a_setting_that_a_migration_reads(self):
        with override_settings(SNAPSHOT_URL="one"):
            one = self.fingerprint()
        with override_settings(SNAPSHOT_URL="two"):
            self.assertNotEqual(self.fingerprint(), one)

    def test_changes_with_a_feature_flag(self):
        with override_settings(SNAPSHOT_FLAG=True):
            on = self.fingerprint()
        with override_settings(SNAPSHOT_FLAG=False):
            self.assertNotEqual(self.fingerprint(), on)

    def test_changes_with_a_module_that_a_migration_imports(self):
        before = self.fingerprint()
        with tempfile.TemporaryDirectory() as folder:
            edited = Path(folder, "fields.py")
            edited.write_text("# edited")
            module = SimpleNamespace(__file__=str(edited))
            with patch.dict(db_snapshot.sys.modules, {FIELDS: module}):
                self.assertNotEqual(self.fingerprint(), before)


class TestRestoreAndSave(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.folder = Path(folder.name)
        self.snapshot = self.folder / "a.sqlite3"
        self.memory = f"file:{self.id()}?mode=memory&cache=shared"

    def write_snapshot(self):
        with contextlib.closing(sqlite3.connect(":memory:")) as database:
            database.executescript("CREATE TABLE t (n INT); INSERT INTO t VALUES (7);")
            holder = SimpleNamespace(
                connection=database, ensure_connection=lambda: None
            )
            db_snapshot.save(holder, self.snapshot)

    def test_a_saved_database_is_restored_with_its_rows(self):
        self.write_snapshot()
        keeper = db_snapshot.restore(self.snapshot, self.memory)
        self.addCleanup(keeper.close)
        with contextlib.closing(sqlite3.connect(self.memory, uri=True)) as database:
            self.assertEqual(database.execute("SELECT n FROM t").fetchall(), [(7,)])
        self.assertEqual(os.listdir(self.folder), ["a.sqlite3"])

    def test_without_a_snapshot_nothing_is_restored(self):
        self.assertIsNone(db_snapshot.restore(self.snapshot, self.memory))

    def test_a_damaged_snapshot_is_removed(self):
        self.write_snapshot()
        self.snapshot.write_bytes(self.snapshot.read_bytes()[:5000])
        self.assertIsNone(db_snapshot.restore(self.snapshot, self.memory))
        self.assertFalse(self.snapshot.exists())

    def test_a_database_with_tables_is_not_overwritten(self):
        self.write_snapshot()
        with contextlib.closing(sqlite3.connect(self.memory, uri=True)) as database:
            database.execute("CREATE TABLE other (n INT)")
            self.assertIsNone(db_snapshot.restore(self.snapshot, self.memory))
            tables = database.execute("SELECT name FROM sqlite_master").fetchall()
        self.assertEqual(tables, [("other",)])

    def test_the_least_recently_used_snapshots_are_removed(self):
        for age in range(8):
            file = self.folder / f"{age}.sqlite3"
            file.touch()
            os.utime(file, (1000 - age, 1000 - age))
        db_snapshot.prune(self.folder, keep=5)
        self.assertEqual(
            sorted(os.listdir(self.folder)), [f"{age}.sqlite3" for age in range(5)]
        )


class TestSnapshotTargets(unittest.TestCase):
    """Which databases are restored. All others take Django's own path."""

    def test_only_a_shared_in_memory_sqlite_database(self):
        self.assertTrue(db_snapshot.memory_name(connection()))
        for other in (
            connection(vendor="postgresql"),
            connection(name="/tmp/test.sqlite3"),
            connection(MIGRATE=False),
            connection(MIRROR="other"),
        ):
            self.assertIsNone(db_snapshot.memory_name(other))

    def test_none_when_switched_off_or_in_parallel(self):
        with patch.dict(os.environ, {db_snapshot.SWITCH: "0"}):
            self.assertEqual(db_snapshot.TestRunner().snapshot_targets(None), {})
        self.assertEqual(db_snapshot.TestRunner(parallel=2).snapshot_targets(None), {})
