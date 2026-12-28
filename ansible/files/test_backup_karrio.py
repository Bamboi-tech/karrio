"""Backup playbook regressions. Run with unittest discover -s ansible/files.

Runs backup-karrio.yaml on this machine with fake `docker` and `gcloud` commands,
so it needs ansible-playbook but no container, bucket or vault.
"""

import gzip
import os
import pathlib
import shutil
import subprocess
import tempfile
import unittest

PLAYBOOK = pathlib.Path(__file__).resolve().parent.parent / "backup-karrio.yaml"
COMPLETE = "-- PostgreSQL database dump complete"
ROWS = "\n".join(f"INSERT INTO t VALUES ({n});" for n in range(5000))
GOOD_DUMP = f"{ROWS}\n--\n{COMPLETE}\n--\n\n\\unrestrict abc\n\n"

FAKE_DOCKER = """#!/bin/bash
cat "$FAKE_DIR/dump.sql"
exit "$(cat "$FAKE_DIR/docker_rc")"
"""
FAKE_GCLOUD = """#!/bin/bash
[ "$(cat "$FAKE_DIR/gcloud_rc")" = 0 ] || exit 1
echo "$@" >> "$FAKE_DIR/gcloud_calls"
ls -ld "$(dirname "$3")" "$3" | cut -c1-10 > "$FAKE_DIR/modes"
cp "${@:3:$#-3}" "$FAKE_DIR/uploaded/"
"""


# Skipped on a laptop without Ansible, never in CI.
@unittest.skipUnless(
    shutil.which("ansible-playbook") or os.environ.get("CI"),
    "ansible-playbook is not installed",
)
class TestBackupPlaybook(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = pathlib.Path(tmp.name)
        self.backup_dir = self.dir / "karrio-backups"
        self.uploaded = self.dir / "uploaded"
        for path in ("bin", "uploaded", "play/vars", "play/vault/env"):
            (self.dir / path).mkdir(parents=True)
        for name, body in (("docker", FAKE_DOCKER), ("gcloud", FAKE_GCLOUD)):
            command = self.dir / "bin" / name
            command.write_text(body)
            command.chmod(0o755)
        shutil.copy(PLAYBOOK, self.dir / "play")
        (self.dir / "play/vars/staging.yaml").write_text("database_name: karrio\n")
        (self.dir / "play/vault/env/staging.yaml").write_text("database_username: karrio\n")
        (self.dir / "play/hosts.yaml").write_text(
            "staging:\n  hosts:\n    localhost:\n      ansible_connection: local\n"
        )

    def run_backup(self, *, dump=GOOD_DUMP, docker_rc=0, gcloud_rc=0):
        (self.dir / "dump.sql").write_text(dump)
        (self.dir / "docker_rc").write_text(str(docker_rc))
        (self.dir / "gcloud_rc").write_text(str(gcloud_rc))
        return subprocess.run(
            [
                "ansible-playbook",
                "-i",
                "hosts.yaml",
                "backup-karrio.yaml",
                *("-e", "env=staging"),
                *("-e", "ansible_become=false"),
                *("-e", f"backup_dir={self.backup_dir}"),
            ],
            cwd=self.dir / "play",
            env={
                **os.environ,
                "FAKE_DIR": str(self.dir),
                "PATH": f"{self.dir / 'bin'}{os.pathsep}{os.environ['PATH']}",
            },
            capture_output=True,
            text=True,
            timeout=120,
        )

    def assert_failed_without_upload(self, result, task):
        self.assertNotEqual(result.returncode, 0, result.stdout)
        # The fatal line must belong to the expected task, not to an earlier one.
        before_failure = result.stdout.split("fatal:")[0]
        self.assertEqual(before_failure.rsplit("TASK [", 1)[1].split("]")[0], task)
        self.assertEqual(list(self.uploaded.iterdir()), [])
        self.assertFalse(self.backup_dir.exists())

    def test_complete_dump_is_uploaded_and_removed_from_the_vm(self):
        result = self.run_backup()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        (upload,) = self.uploaded.iterdir()
        self.assertRegex(upload.name, r"^karrio-staging-\d{8}T\d{6}\.sql\.gz$")
        self.assertEqual(gzip.decompress(upload.read_bytes()).decode(), GOOD_DUMP)
        self.assertRegex(
            (self.dir / "gcloud_calls").read_text(),
            r" gs://bamboi-karrio-backups/staging/\d{4}-\d{2}-\d{2}/\n$",
        )
        self.assertEqual((self.dir / "modes").read_text().split(), ["drwx------", "-rw-------"])
        self.assertIn(f"{upload.name}: {upload.stat().st_size} bytes", result.stdout)
        self.assertFalse(self.backup_dir.exists())

    def test_failed_dump_fails_the_run(self):
        result = self.run_backup(dump="", docker_rc=1)
        self.assert_failed_without_upload(result, "Dump database from container")

    def test_dump_without_its_last_line_fails_the_run(self):
        result = self.run_backup(dump=ROWS)
        self.assert_failed_without_upload(result, "Check that the dump is complete")

    def test_failed_upload_leaves_no_dump_on_the_vm(self):
        result = self.run_backup(gcloud_rc=1)
        self.assert_failed_without_upload(result, "Upload backup to GCS bucket")

    def test_leftover_dump_is_not_uploaded_again(self):
        self.backup_dir.mkdir()
        (self.backup_dir / "karrio-staging-old.sql.gz").write_bytes(b"old")
        result = self.run_backup()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotIn("karrio-staging-old.sql.gz", [f.name for f in self.uploaded.iterdir()])
