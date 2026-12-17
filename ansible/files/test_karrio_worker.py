"""Worker probe regressions. Run with unittest discover -s ansible/files."""

import datetime
import unittest
from unittest import mock

import karrio_worker


class TestWorkerProbe(unittest.TestCase):
    def probe(self, *, state="running", fraction="950000000", logs_rc=0):
        now = datetime.datetime.now(datetime.timezone.utc)
        second = (now - datetime.timedelta(seconds=10)).strftime("%Y-%m-%dT%H:%M:%S")
        # inspect trims trailing zeroes, logs always use nanoseconds.
        info = {"state": {"Status": state, "StartedAt": f"{second}.9Z"}}
        with (
            mock.patch.object(karrio_worker, "_inspect", return_value=info),
            mock.patch.object(karrio_worker, "_run", return_value=None),
            mock.patch.object(karrio_worker.subprocess, "Popen") as logs,
        ):
            logs.return_value.stdout = [f"{second}.{fraction}Z task executed in 0.1s\n"]
            logs.return_value.returncode = logs_rc
            return karrio_worker.probe("worker", "redis")

    def test_completion_before_restart_in_same_second_does_not_count(self):
        result = self.probe(fraction="100000000")
        self.assertEqual(result["done_since_start"], 0)
        self.assertEqual(result["verdict"], "starting")

    def test_completion_after_restart_counts(self):
        result = self.probe()
        self.assertEqual(result["done_since_start"], 1)
        self.assertEqual(result["verdict"], "ok")

    def test_worker_exited_after_completing_a_task(self):
        self.assertEqual(self.probe(state="exited")["verdict"], "down")

    def test_log_failure_is_not_a_health_signal(self):
        self.assertEqual(self.probe(logs_rc=1)["verdict"], "unknown")

    def test_unavailable_container_state_is_not_a_health_signal(self):
        with mock.patch.object(karrio_worker, "_run", return_value=None):
            result = karrio_worker.probe("worker", "redis")
        self.assertEqual(result["verdict"], "unknown")
