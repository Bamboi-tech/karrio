"""Restart a huey consumer that stopped making progress.

Huey cannot interrupt a worker thread that blocks forever (a socket read
without a timeout, a lock that is never released): the scheduler keeps
enqueueing, the container stays up and nothing is processed until someone
restarts it. This watchdog runs inside the consumer only, started by a huey
startup hook (never in the API), and follows the workers through huey's task
signals. It restarts the consumer when

- a task has been executing for longer than WORKER_WATCHDOG_TIMEOUT, or
- tasks wait in the queue while no worker started or finished one for
  WORKER_WATCHDOG_TIMEOUT.

An idle worker with an empty queue never trips it. One timeout serves both
rules, so the second can never cut short a task the first allows: when no task
started for that long, every running task is at least that old.

A restart logs WORKER_WATCHDOG_RESTART, dumps every thread's stack to stderr,
starts huey's graceful shutdown (SIGINT: take no new tasks, let running ones
finish) and exits with status 1 once that is done or, at the latest, after
WORKER_WATCHDOG_GRACE seconds. The container's restart policy then starts a
fresh worker. WORKER_WATCHDOG=false turns it off.
"""

import atexit
import dataclasses
import faulthandler
import os
import signal
import sys
import threading
import time
import typing

import sentry_sdk
from huey import signals as huey_signals

from karrio.server.core.logging import logger

MARKER = "WORKER_WATCHDOG_RESTART"
EXIT_CODE = 1  # the status faulthandler's hard exit uses as well


@dataclasses.dataclass(frozen=True)
class Settings:
    timeout: float
    grace: float

    @property
    def interval(self) -> float:
        """Seconds between checks: trips within ~10 % of the timeout."""
        return max(1.0, min(30.0, self.timeout / 10))


@dataclasses.dataclass(frozen=True)
class Running:
    task: str
    task_id: str
    since: float


@dataclasses.dataclass(frozen=True)
class Trip:
    reason: str  # task_timeout | no_progress
    detail: str


def check(
    now: float,
    last_progress: float,
    waiting_since: typing.Optional[float],
    running: typing.List[Running],
    queued: typing.Optional[int],
    timeout: float,
) -> typing.Optional[Trip]:
    """Why the consumer must restart, or None.

    running: per worker thread, the task that sent EXECUTING and nothing since.
    queued: tasks waiting in the queue, None when the broker could not be read.
    waiting_since: since when the queue has been seen non-empty, None if empty.
    """
    overdue = [job for job in running if now - job.since > timeout]
    if overdue:
        job = min(overdue, key=lambda job: job.since)
        return Trip(
            "task_timeout",
            f"task={job.task} task_id={job.task_id} "
            f"running_for={now - job.since:.0f}s",
        )

    if not queued or waiting_since is None:
        return None

    stalled_for = now - max(last_progress, waiting_since)
    if stalled_for > timeout:
        return Trip(
            "no_progress",
            f"queued={queued} running={len(running)} stalled_for={stalled_for:.0f}s",
        )
    return None


class Progress:
    """What the consumer's worker threads do, fed by huey's task signals.

    Every signal but ENQUEUED comes from a worker consuming the queue, so it
    counts as progress. EXECUTING marks the sending thread busy; any later
    signal from that thread (complete, error, retrying, locked, ...) idle.
    """

    def __init__(self, clock: typing.Callable[[], float] = time.monotonic):
        self._clock = clock
        self._lock = threading.Lock()
        self._running: typing.Dict[int, Running] = {}
        self._last_progress = clock()

    def on_signal(self, signal_name, task, *args, **kwargs):
        if signal_name == huey_signals.SIGNAL_ENQUEUED:
            return

        now = self._clock()
        thread = threading.get_ident()
        with self._lock:
            self._last_progress = now
            if signal_name == huey_signals.SIGNAL_EXECUTING:
                self._running[thread] = Running(task.name, task.id, now)
            else:
                self._running.pop(thread, None)

    def snapshot(self) -> typing.Tuple[float, typing.List[Running]]:
        alive = {thread.ident for thread in threading.enumerate()}
        with self._lock:
            # A worker thread that died mid-task never sends its last signal.
            for thread in set(self._running) - alive:
                del self._running[thread]
            return self._last_progress, list(self._running.values())


class Watchdog(threading.Thread):
    def __init__(
        self,
        huey,
        settings: Settings,
        clock: typing.Callable[[], float] = time.monotonic,
    ):
        super().__init__(name="WorkerWatchdog", daemon=True)
        self.huey = huey
        self.settings = settings
        self.progress = Progress(clock)
        self._clock = clock
        self._waiting_since: typing.Optional[float] = None

    def run(self):
        while True:
            time.sleep(self.settings.interval)
            trip = self.tick()
            if trip is not None:
                return self.restart(trip)

    def tick(self) -> typing.Optional[Trip]:
        """One check; remembers since when the queue has been non-empty."""
        now = self._clock()
        last_progress, running = self.progress.snapshot()
        queued = self._queued()
        if not queued:
            self._waiting_since = None
        elif self._waiting_since is None:
            self._waiting_since = now

        return check(
            now,
            last_progress,
            self._waiting_since,
            running,
            queued,
            self.settings.timeout,
        )

    def restart(self, trip: Trip):
        grace = self.settings.grace
        # Armed first and run by a C thread: whatever blocks below or in the
        # graceful stop, the stacks are dumped again and the process _exit(1)s.
        faulthandler.dump_traceback_later(grace, exit=True, file=sys.stderr)
        logger.error(f"{MARKER} reason={trip.reason} {trip.detail} grace={grace:.0f}s")
        logger.complete()  # loguru sinks are queued: write the marker first
        faulthandler.dump_traceback(file=sys.stderr, all_threads=True)
        sentry_sdk.flush(timeout=5)
        # The graceful path ends in a normal interpreter exit, status 0.
        atexit.register(_exit_failed)
        os.kill(os.getpid(), signal.SIGINT)  # huey's graceful shutdown

    def _queued(self) -> typing.Optional[int]:
        try:
            return self.huey.pending_count()
        except Exception:  # the error type depends on the storage (Redis, SQLite)
            # The workers cannot dequeue either; a restart would not help.
            return None


def _exit_failed():
    logger.complete()
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(EXIT_CODE)


_lock = threading.Lock()
_watchdog: typing.Optional[Watchdog] = None


def start(huey, settings: Settings) -> Watchdog:
    """Start the watchdog once per process and feed it the huey signals."""
    global _watchdog
    with _lock:
        if _watchdog is None:
            _watchdog = Watchdog(huey, settings)
            huey.signal()(_watchdog.progress.on_signal)
            _watchdog.start()
            logger.info(
                f"Worker watchdog armed: timeout={settings.timeout:.0f}s "
                f"grace={settings.grace:.0f}s"
            )
    return _watchdog


def install(huey, settings: Settings):
    """Start the watchdog with the first worker thread of a consumer.

    Huey runs startup hooks only in consumer workers, so the API, the tests
    and immediate mode never start it.
    """
    huey.on_startup("karrio_worker_watchdog")(lambda: start(huey, settings))


def register():
    from django.conf import settings
    from huey.contrib.djhuey import HUEY

    if not getattr(settings, "WORKER_WATCHDOG", True):
        return

    install(
        HUEY,
        Settings(
            timeout=getattr(settings, "WORKER_WATCHDOG_TIMEOUT", 1200),
            grace=getattr(settings, "WORKER_WATCHDOG_GRACE", 120),
        ),
    )
