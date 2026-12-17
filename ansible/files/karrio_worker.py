#!/usr/bin/env python3
"""Health probe and evidence snapshot for the Karrio huey worker.

Runs on the Karrio VM as root, copied there by restart-worker.yaml. The
playbook's output lands in a PUBLIC GitHub Actions log, so this script prints
only counts, ages and the container state. Log lines, process lists and
sockets go to files in the incident directory on the VM, never to stdout.

  karrio_worker.py probe <worker> <redis> [lookback, default 6h]
  karrio_worker.py snapshot <worker> <redis> <incident-dir>
"""

import datetime
import ipaddress
import json
import os
import re
import subprocess
import sys

# huey.RedisHuey("default") in apps/api/karrio/server/settings/workers.py
QUEUE_KEY = "huey.redis.default"
# huey logs "<task> executed in <n>s" for every task that completes.
DONE_MARKER = "executed in"
# warm_shipments_lists_periodic runs every 5 minutes even on an idle queue, so
# a healthy worker never goes 15 minutes without completing a task.
STUCK_AFTER_S = 900
LOOKBACK = "6h"  # how far back to look for the last completed task
# Only fields from .State and RestartCount: a plain `docker inspect` also
# returns Config.Env, which holds the database password and API tokens.
STATE_FORMAT = '{"restart_count": {{.RestartCount}}, "state": {{json .State}}}'


def _run(*cmd):
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            errors="replace",
            timeout=60,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return proc.stdout if proc.returncode == 0 else None


def _parse_time(value):
    """Keep subsecond precision when comparing log times to a restart."""
    try:
        # Docker emits up to nine fractional digits. Python 3.10 accepts six.
        stamp = value.split(" ", 1)[0].removesuffix("Z")
        whole, _, fraction = stamp.partition(".")
        return datetime.datetime.fromisoformat(
            f"{whole}.{fraction[:6]:0<6}+00:00"
        )
    except (AttributeError, ValueError):
        return None


def _inspect(worker):
    out = _run("docker", "inspect", "-f", STATE_FORMAT, worker)
    try:
        return json.loads(out) if out else None
    except ValueError:
        return None


def _queue_len(redis):
    out = (
        _run("docker", "exec", redis, "redis-cli", "--raw", "LLEN", QUEUE_KEY) or ""
    ).strip()
    return int(out) if out.isdigit() else -1


def _external_tcp(pid):
    """Established TCP connections from the worker's network namespace to public hosts.

    A worker hung on a carrier call holds one per stuck thread (15 Nov and
    17 Dec 2026: both threads on api-v6.monta.nl). Only the count is returned.
    """
    out = _run("nsenter", "-t", str(pid), "-n", "ss", "-Htn", "state", "established")
    if out is None:
        return -1
    count = 0
    for line in out.splitlines():
        fields = line.split()
        if len(fields) < 4:
            continue
        host = fields[3].rsplit(":", 1)[0].strip("[]")
        try:
            address = ipaddress.ip_address(host.split("%")[0])
        except ValueError:
            continue
        if address.is_global:
            count += 1
    return count


def _scan_logs(worker, now, started, lookback):
    """(seconds since the last completed task, completions in 15 min, since start).

    Reads at most `lookback` of logs; -1 means none found in that window. Line
    contents are only matched against DONE_MARKER, never kept or printed.
    """
    last = None
    done_15m = 0
    done_since_start = 0
    window_15m = now - datetime.timedelta(seconds=STUCK_AFTER_S)
    try:
        proc = subprocess.Popen(
            ["docker", "logs", "--timestamps", "--since", lookback, worker],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            errors="replace",
        )
    except OSError:
        return -1, -1, -1
    with proc:
        for line in proc.stdout:
            if DONE_MARKER not in line:
                continue
            stamp = _parse_time(line)
            if stamp is None:
                continue
            last = stamp
            if stamp >= window_15m:
                done_15m += 1
            if started is not None and stamp >= started:
                done_since_start += 1
    if proc.returncode != 0:
        return -1, -1, -1
    last_age = int((now - last).total_seconds()) if last else -1
    return last_age, done_15m, done_since_start


def probe(worker, redis, lookback=LOOKBACK):
    now = datetime.datetime.now(datetime.timezone.utc)
    result = {
        "verdict": "unknown",
        "state": "unknown",
        "uptime_s": -1,
        "restart_count": -1,
        "queue_len": _queue_len(redis),
        "last_done_age_s": -1,
        "done_15m": -1,
        "done_since_start": -1,
        "tcp_external": -1,
    }
    info = _inspect(worker)
    if not info:
        return result
    state = info.get("state") or {}
    status = str(state.get("Status", ""))
    result["state"] = status if re.fullmatch(r"[a-z]+", status) else "unknown"
    result["restart_count"] = int(info.get("restart_count") or 0)
    started = _parse_time(state.get("StartedAt"))
    if result["state"] == "running" and started is not None:
        result["uptime_s"] = int((now - started).total_seconds())
        result["tcp_external"] = _external_tcp(int(state.get("Pid") or 0))
    last_age, done_15m, done_since_start = _scan_logs(worker, now, started, lookback)
    result.update(
        last_done_age_s=last_age, done_15m=done_15m, done_since_start=done_since_start
    )

    if result["state"] != "running":
        result["verdict"] = "down"
    elif started is None or done_since_start < 0:
        result["verdict"] = "unknown"
    elif done_since_start > 0 and 0 <= last_age <= STUCK_AFTER_S:
        result["verdict"] = "ok"
    elif 0 <= result["uptime_s"] < STUCK_AFTER_S:
        result["verdict"] = "starting"
    else:
        result["verdict"] = "stuck"
    return result


def snapshot(worker, redis, directory):
    """Write evidence for a later diagnosis into `directory` (root-only)."""
    os.umask(0o077)
    os.makedirs(directory, mode=0o700, exist_ok=True)
    info = _inspect(worker) or {}
    pid = (info.get("state") or {}).get("Pid") or 0
    commands = {
        "worker.log": ["docker", "logs", "--timestamps", "--tail", "500", worker],
        "top.txt": ["docker", "top", worker],
        "state.json": ["docker", "inspect", "-f", STATE_FORMAT, worker],
        # -p process, -o timers, -i bytes sent/received and last send/receive.
        "sockets.txt": ["nsenter", "-t", str(pid), "-n", "ss", "-tanpoi"],
    }
    written = 0
    for name, cmd in commands.items():
        with open(os.path.join(directory, name), "w") as handle:
            try:
                subprocess.run(
                    cmd,
                    stdout=handle,
                    stderr=subprocess.STDOUT,
                    timeout=60,
                    check=False,
                )
            except (OSError, subprocess.SubprocessError) as error:
                handle.write(f"{type(error).__name__}\n")
        written += 1
    with open(os.path.join(directory, "probe.json"), "w") as handle:
        json.dump(probe(worker, redis), handle)
    return {"files": written + 1}


def main(argv):
    if len(argv) in (3, 4) and argv[0] == "probe":
        result = probe(*argv[1:])
    elif len(argv) == 4 and argv[0] == "snapshot":
        result = snapshot(argv[1], argv[2], argv[3])
    else:
        print(json.dumps({"error": "usage"}))
        return 2
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv[1:]))
    # A traceback could quote log content into the public Actions log.
    except Exception as error:  # noqa: BLE001
        print(json.dumps({"error": type(error).__name__}))
        sys.exit(1)
