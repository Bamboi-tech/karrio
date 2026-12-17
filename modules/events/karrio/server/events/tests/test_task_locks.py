"""A worker killed inside a locked task leaves the huey lock in the broker; the
worker script's `run_huey --flush-locks` must release every task lock, or the
task skips itself ("already in progress") until someone deletes the key."""

import unittest

from huey.contrib.djhuey import HUEY

from karrio.server.events.task_definitions import base
from karrio.server.graph import tasks as graph_tasks


class TestStaleTaskLocks(unittest.TestCase):
    def test_flush_locks_releases_every_lock_a_killed_worker_held(self):
        locks = [base.TRACKERS_UPDATE_LOCK, graph_tasks.WARM_LOCK]
        for lock in locks:
            lock.acquire()

        try:
            # What the consumer runs before it starts its workers.
            flushed = HUEY.flush_locks()
        finally:
            for lock in locks:
                lock.release()

        self.assertEqual(
            flushed, {"background_trackers_update", "warm_shipments_lists"}
        )
