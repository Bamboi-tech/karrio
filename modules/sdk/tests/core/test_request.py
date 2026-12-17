"""Outbound HTTP through lib.request: bounded by a timeout, sent exactly once."""

import os
import sys
import time
import types
import socket
import unittest
import threading
import contextlib
import http.server
from unittest import mock

import karrio.lib as lib
import karrio.core.utils.helpers as helpers


class _Span:
    def set_data(self, key, value):
        pass


def _failing_span(**kwargs):
    raise RuntimeError("tracing is down")


# What `import sentry_sdk` yields inside the helper: nothing (not installed),
# a tracer whose span works, one whose span cannot be set up, and the real
# sentry_sdk where it is installed (as on the API and worker images).
TRACERS = {
    "without sentry_sdk": None,
    "with a span": types.SimpleNamespace(
        start_span=lambda **kwargs: contextlib.nullcontext(_Span())
    ),
    "when the span cannot be set up": types.SimpleNamespace(start_span=_failing_span),
}

try:
    import sentry_sdk  # type: ignore[import-not-found]

    TRACERS["with sentry_sdk"] = sentry_sdk
except ImportError:
    pass


class _SilentServer:
    """Accepts TCP connections and never answers, like a carrier API that
    hangs: the request is sent, the response never comes."""

    def __init__(self):
        self.socket = socket.create_server(("127.0.0.1", 0))
        self.connections: list = []
        threading.Thread(target=self._accept, daemon=True).start()

    def _accept(self):
        while True:
            try:
                connection, _ = self.socket.accept()
            except OSError:
                return
            self.connections.append(connection)

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.socket.getsockname()[1]}/tracking"

    def __enter__(self):
        return self

    def __exit__(self, *args):
        for connection in self.connections:
            connection.close()
        self.socket.close()


class _RejectingServer(http.server.ThreadingHTTPServer):
    """Answers every POST with 400 and counts the requests that reach it."""

    def __init__(self):
        self.hits = 0
        super().__init__(("127.0.0.1", 0), _RejectingHandler)
        threading.Thread(target=self.serve_forever, daemon=True).start()

    @property
    def url(self) -> str:
        return f"http://127.0.0.1:{self.server_port}/labels"

    def __exit__(self, *args):
        self.shutdown()
        super().__exit__(*args)


class _RejectingHandler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        self.server.hits += 1
        self.rfile.read(int(self.headers.get("Content-Length") or 0))
        body = b'{"error": "rejected"}'
        self.send_response(400)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


class TestRequestTimeout(unittest.TestCase):
    def test_request_without_timeout_gives_up_on_a_silent_server(self):
        for name, tracer in TRACERS.items():
            with (
                self.subTest(name),
                _SilentServer() as server,
                mock.patch.dict(sys.modules, {"sentry_sdk": tracer}),
                mock.patch.object(helpers, "DEFAULT_HTTP_TIMEOUT", 0.5),
            ):
                started = time.monotonic()

                with self.assertRaises(TimeoutError):
                    lib.request(url=server.url, method="GET")

                self.assertLess(time.monotonic() - started, 5)
                # A timed-out request is not sent again.
                self.assertEqual(len(server.connections), 1)

    def test_timeout_argument_overrides_the_default(self):
        with (
            _SilentServer() as server,
            mock.patch.object(helpers, "DEFAULT_HTTP_TIMEOUT", 60),
        ):
            started = time.monotonic()

            with self.assertRaises(TimeoutError):
                lib.request(url=server.url, method="GET", timeout=0.5)

            self.assertLess(time.monotonic() - started, 5)

    def test_default_timeout_reads_karrio_http_timeout(self):
        for value, expected in [
            (None, 60.0),
            ("15", 15.0),
            ("2.5", 2.5),
            ("", 60.0),
            ("0", 60.0),
            ("-1", 60.0),
            ("inf", 60.0),
            ("soon", 60.0),
        ]:
            environ = {} if value is None else {"KARRIO_HTTP_TIMEOUT": value}
            with (
                self.subTest(value=value),
                mock.patch.dict(os.environ, environ, clear=True),
            ):
                self.assertEqual(helpers._http_timeout_from_env(), expected)


class TestRequestSentOnce(unittest.TestCase):
    def test_http_error_is_not_sent_twice(self):
        for name, tracer in TRACERS.items():
            for send in (lib.request, lib.request_with_response):
                with (
                    self.subTest(name, send=send.__name__),
                    _RejectingServer() as server,
                    mock.patch.dict(sys.modules, {"sentry_sdk": tracer}),
                ):
                    response = send(
                        url=server.url,
                        data='{"order": "TEST-1"}',
                        method="POST",
                        headers={"Content-Type": "application/json"},
                    )

                    self.assertEqual(server.hits, 1)
                    self.assertEqual(lib.to_dict(str(response)), {"error": "rejected"})


if __name__ == "__main__":
    unittest.main()
