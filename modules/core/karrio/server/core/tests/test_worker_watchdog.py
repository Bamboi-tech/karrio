"""The worker watchdog restarts a stalled huey consumer, never a busy or an
idle one. Production durations (25 June - 17 December 2026, 73 451 task runs):
the slowest task ever took 207 s (process_carrier_tracking_batch, p99.9 140 s),
notify_webhooks at most 64 s; the default timeout is 1 200 s."""

import os
import subprocess
import sys
import textwrap
import time
import unittest

import huey

from karrio.server.core.worker_watchdog import (
    MARKER,
    Progress,
    Running,
    Settings,
    Watchdog,
    check,
)

TIMEOUT = 1200
SLOWEST_TASK = 207
NOW = 100_000.0


class TestWorkerWatchdogCheck(unittest.TestCase):
    def check(self, **kwargs):
        inputs = dict(
            now=NOW,
            last_progress=NOW,
            waiting_since=None,
            running=[],
            queued=0,
            timeout=TIMEOUT,
        )
        return check(**{**inputs, **kwargs})

    def test_idle_worker_with_an_empty_queue_never_trips(self):
        self.assertIsNone(self.check(last_progress=NOW - 8 * 3600))

    def test_hung_task_trips_once_past_the_timeout(self):
        hung = Running("process_carrier_tracking_batch", "t-1", since=NOW - 1201)

        trip = self.check(running=[hung], last_progress=hung.since)

        self.assertEqual(trip.reason, "task_timeout")
        self.assertEqual(
            trip.detail,
            "task=process_carrier_tracking_batch task_id=t-1 running_for=1201s",
        )

    def test_task_at_the_timeout_keeps_running(self):
        task = Running("process_carrier_tracking_batch", "t-1", since=NOW - TIMEOUT)
        self.assertIsNone(self.check(running=[task], last_progress=task.since))

    def test_reports_the_oldest_overdue_task(self):
        running = [
            Running("notify_webhooks", "t-2", since=NOW - 1300),
            Running("process_carrier_tracking_batch", "t-1", since=NOW - 2400),
        ]

        trip = self.check(running=running, last_progress=NOW - 1300)

        self.assertIn("task_id=t-1 running_for=2400s", trip.detail)

    def test_slowest_tasks_on_every_thread_with_a_backlog_never_trip(self):
        running = [
            Running("process_carrier_tracking_batch", "t-1", since=NOW - SLOWEST_TASK),
            Running("process_carrier_tracking_batch", "t-2", since=NOW - SLOWEST_TASK),
        ]

        self.assertIsNone(
            self.check(
                running=running,
                last_progress=NOW - SLOWEST_TASK,
                waiting_since=NOW - 600,
                queued=50,
            )
        )

    def test_queued_tasks_without_progress_trip(self):
        trip = self.check(last_progress=NOW - 3600, waiting_since=NOW - 1201, queued=17)

        self.assertEqual(trip.reason, "no_progress")
        self.assertEqual(trip.detail, "queued=17 running=0 stalled_for=1201s")

    def test_queue_filling_after_an_idle_night_waits_for_the_workers(self):
        self.assertIsNone(
            self.check(last_progress=NOW - 8 * 3600, waiting_since=NOW, queued=1)
        )

    def test_draining_backlog_is_progress(self):
        self.assertIsNone(
            self.check(last_progress=NOW - 5, waiting_since=NOW - 7200, queued=400)
        )

    def test_unreadable_queue_never_trips_on_progress(self):
        self.assertIsNone(
            self.check(last_progress=NOW - 7200, waiting_since=NOW - 7200, queued=None)
        )


class Clock:
    def __init__(self, now=NOW):
        self.now = now

    def __call__(self):
        return self.now


class TestWorkerWatchdogProgress(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.queue = huey.MemoryHuey(utc=True)
        self.progress = Progress(self.clock)
        self.queue.signal()(self.progress.on_signal)

    def execute_next(self):
        # What a consumer worker thread does with the next queued task.
        self.clock.now += 10
        self.queue.execute(self.queue.dequeue())

    def test_executing_task_is_running_until_it_completes(self):
        seen = []

        @self.queue.task()
        def label_batch():
            seen.append(self.progress.snapshot())

        label_batch()
        self.execute_next()

        self.assertEqual(seen[0][1][0].task, "label_batch")
        self.assertEqual(seen[0][1][0].since, NOW + 10)
        self.assertEqual(self.progress.snapshot(), (NOW + 10, []))

    def test_failed_task_stops_running(self):
        @self.queue.task()
        def broken():
            raise ValueError("carrier said no")

        broken()
        self.execute_next()

        self.assertEqual(self.progress.snapshot(), (NOW + 10, []))

    def test_enqueueing_is_not_progress(self):
        @self.queue.task()
        def noop():
            pass

        self.clock.now += 60
        noop()

        self.assertEqual(self.progress.snapshot(), (NOW, []))


class BrokerDown(huey.MemoryHuey):
    def pending_count(self):
        raise ConnectionError("broker unreachable")


class TestWorkerWatchdogTick(unittest.TestCase):
    def setUp(self):
        self.clock = Clock()
        self.queue = huey.MemoryHuey(utc=True)
        self.watchdog = Watchdog(self.queue, Settings(TIMEOUT, 120), self.clock)

        @self.queue.task()
        def notify_webhooks():
            pass

        self.notify_webhooks = notify_webhooks

    def test_trips_when_queued_tasks_wait_past_the_timeout(self):
        self.notify_webhooks()
        self.assertIsNone(self.watchdog.tick())

        self.clock.now += TIMEOUT + 1
        trip = self.watchdog.tick()

        self.assertEqual(trip.reason, "no_progress")
        self.assertIn("queued=1", trip.detail)

    def test_empty_queue_restarts_the_wait(self):
        self.notify_webhooks()
        self.watchdog.tick()
        self.clock.now += TIMEOUT
        self.queue.flush()
        self.assertIsNone(self.watchdog.tick())

        self.notify_webhooks()
        self.clock.now += 1
        self.assertIsNone(self.watchdog.tick())
        self.clock.now += TIMEOUT
        self.assertIsNone(self.watchdog.tick())

    def test_broker_outage_is_not_a_stall(self):
        watchdog = Watchdog(BrokerDown(utc=True), Settings(TIMEOUT, 120), self.clock)
        watchdog.tick()
        self.clock.now += 3 * TIMEOUT
        self.assertIsNone(watchdog.tick())

    def test_checks_every_30_seconds_or_tenth_of_the_timeout(self):
        self.assertEqual(Settings(1200, 120).interval, 30)
        self.assertEqual(Settings(60, 5).interval, 6)
        self.assertEqual(Settings(2, 1).interval, 1)


# A real thread consumer in a child process: the watchdog must end it.
CONSUMER = textwrap.dedent("""
    import sys, threading, time
    import huey
    from karrio.server.core import worker_watchdog
    from karrio.server.core.logging import logger

    logger.add(sys.stderr, enqueue=True)  # like setup_django_loguru
    mode, grace = sys.argv[1], float(sys.argv[2])
    queue = huey.MemoryHuey(utc=True)

    @queue.signal(huey.signals.SIGNAL_EXECUTING)
    def record_start(signal, task):
        if mode == "stuck":  # a task-history write on a dead database connection
            threading.Event().wait()

    @queue.task()
    def socket_read_without_timeout():
        threading.Event().wait()

    @queue.task()
    def slow_label_batch():
        time.sleep(4)

    @queue.task()
    def notify_webhooks():
        pass

    worker_watchdog.install(queue, worker_watchdog.Settings(timeout=1, grace=grace))
    if mode == "hang":
        socket_read_without_timeout()
    if mode == "slow":
        slow_label_batch()
    for _ in range(3):
        notify_webhooks()
    queue.create_consumer(workers=2, periodic=False).run()
    """)


class TestWorkerWatchdogRestart(unittest.TestCase):
    def run_consumer(self, mode, grace):
        started = time.monotonic()
        result = subprocess.run(
            [sys.executable, "-c", CONSUMER, mode, str(grace)],
            capture_output=True,
            text=True,
            timeout=60,
            env={**os.environ, "PYTHONPATH": os.pathsep.join(sys.path)},
        )
        return result, time.monotonic() - started

    def test_hung_task_exits_1_with_every_stack_after_the_grace(self):
        result, elapsed = self.run_consumer("hang", grace=2)

        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(
            f"{MARKER} reason=task_timeout task=socket_read_without_timeout",
            result.stderr,
        )
        # faulthandler: once on the trip, once more when the grace runs out.
        self.assertEqual(result.stderr.count("in socket_read_without_timeout"), 2)
        self.assertIn("Timeout (0:00:02)!", result.stderr)
        self.assertLess(elapsed, 30)

    def test_graceful_stop_lets_running_tasks_finish_then_exits_1(self):
        result, elapsed = self.run_consumer("slow", grace=30)

        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(
            f"{MARKER} reason=task_timeout task=slow_label_batch", result.stderr
        )
        self.assertNotIn("Timeout (", result.stderr)
        self.assertLess(elapsed, 30)

    def test_workers_stuck_outside_a_task_trip_on_the_waiting_queue(self):
        result, elapsed = self.run_consumer("stuck", grace=2)

        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertIn(f"{MARKER} reason=no_progress queued=1 running=0", result.stderr)
        self.assertIn("in record_start", result.stderr)
        self.assertLess(elapsed, 30)
