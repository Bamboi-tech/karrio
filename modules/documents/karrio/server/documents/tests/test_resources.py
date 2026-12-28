import io
import os
import base64
import threading
import http.server
import urllib.parse
from unittest import mock

import PIL.Image
import PyPDF2
from django.test import override_settings

import karrio.server.documents.generator as generator
import karrio.server.documents.resources as resources
from karrio.server.core.logging import logger
from karrio.server.core.tests import APITestCase


def png(size: int) -> bytes:
    with io.BytesIO() as buffer:
        PIL.Image.new("RGB", (size, size), "black").save(buffer, "PNG")
        return buffer.getvalue()


class ResourceServer(http.server.BaseHTTPRequestHandler):
    """A local HTTP proxy that answers for every host name, so a request has a full URL."""

    def do_GET(self):
        path = urllib.parse.urlsplit(self.path).path
        self.server.seen.append(self.path)
        content_type, content = FILES.get(path, ("text/plain", b""))
        location = REDIRECTS.get(path)

        self.send_response(302 if location else 200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(content)))
        if location:
            self.send_header("Location", location)
        self.end_headers()
        self.wfile.write(content)

    def log_message(self, *args):
        pass


@override_settings(DOCUMENT_RESOURCE_HOSTS=["files.example.com"])
class TestDocumentResources(APITestCase):
    def setUp(self) -> None:
        super().setUp()
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ResourceServer)
        self.server.seen = []
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        proxy = mock.patch.dict(
            os.environ,
            http_proxy=f"http://127.0.0.1:{self.server.server_port}",
            no_proxy="",
        )
        proxy.start()
        self.addCleanup(proxy.stop)

        self.messages = []
        sink = logger.add(self.messages.append, level="WARNING", format="{message}")
        self.addCleanup(logger.remove, sink)

    def generate(self, template: str) -> PyPDF2.PdfReader:
        """Create a document. {listed} is a host from the setting, {other} is not."""
        content = template.replace("{listed}", LISTED).replace("{other}", OTHER)

        return PyPDF2.PdfReader(generator.Documents.generate(f"{content}<p>Text</p>"))

    def image_sizes(self, document: PyPDF2.PdfReader) -> list:
        resources = document.pages[0]["/Resources"].get("/XObject") or {}
        return sorted(item.get_object()["/Width"] for item in resources.values())

    def test_images_from_a_data_url_and_a_listed_host(self):
        document = self.generate(
            f'<img src="data:image/png;base64,{base64.b64encode(png(3)).decode()}" />'
            '<img src="{listed}/image.png" /><img src="{listed}/moved.png" />'
            '<img src="{listed}:80/image.png" />'
        )

        self.assertListEqual(self.image_sizes(document), [3, 5, 5, 5])
        self.assertListEqual(self.messages, [])

    def test_other_addresses_are_left_out(self):
        """Test every kind of resource: the document has the text, the log the address"""
        for name, (template, address) in OTHER_RESOURCES.items():
            with self.subTest(resource=name):
                self.server.seen.clear()
                self.messages.clear()
                document = self.generate(template)

                self.assertIn("Text", document.pages[0].extract_text())
                self.assertListEqual(self.image_sizes(document), [])
                self.assertNotIn("/Names", document.trailer["/Root"])
                self.assertListEqual(
                    [_ for _ in self.server.seen if not _.startswith(f"{LISTED}/")], []
                )
                self.assertEqual(len(self.messages), 1)
                self.assertIn(address, self.messages[0])

    def test_images_after_a_left_out_redirect(self):
        """Test that the next image shows its own content"""
        document = self.generate(
            '<img src="{listed}/elsewhere.png" /><img src="{listed}/image.png" />'
        )

        self.assertListEqual(self.image_sizes(document), [5])
        self.assertListEqual(
            self.server.seen, [f"{LISTED}/elsewhere.png", f"{LISTED}/image.png"]
        )

    def test_addresses_of_a_listed_host(self):
        """Test the scheme, the host and the port that a document can load from"""
        for address, expected in ADDRESSES.items():
            with self.subTest(address=address):
                self.assertIs(resources.is_document_resource(address), expected)

    def test_log_stops_before_the_query(self):
        self.generate('<img src="{other}/image.png?name=Jane+Doe" />')

        self.assertEqual(len(self.messages), 1)
        self.assertIn("/image.png", self.messages[0])
        self.assertNotIn("Jane", self.messages[0])

    @override_settings(DOCUMENT_RESOURCE_HOSTS=[])
    def test_data_urls_only(self):
        document = self.generate(
            f'<img src="data:image/png;base64,{base64.b64encode(png(3)).decode()}" />'
            '<img src="{listed}/image.png" />'
        )

        self.assertListEqual(self.image_sizes(document), [3])
        self.assertListEqual(self.server.seen, [])


# Test Data and Fixtures
LISTED = "http://files.example.com"
OTHER = "http://other.example.com"
ADDRESSES = {
    "http://files.example.com/image.png": True,
    "http://files.example.com:80/image.png": True,
    "https://files.example.com/image.png": True,
    "https://files.example.com:443/image.png": True,
    "http://files.example.com:443/image.png": False,
    "https://files.example.com:80/image.png": False,
    "http://files.example.com:8080/image.png": False,
    "http://files.example.com:port/image.png": False,
    "http://files.example.com:99999/image.png": False,
    "http://user@files.example.com/image.png": False,
    "ftp://files.example.com/image.png": False,
    "http://other.example.com/image.png": False,
}
FILES = {
    "/image.png": ("image/png", png(5)),
    "/style.css": ("text/css", b"p { color: red }"),
    "/nested.css": ("text/css", b"@import url(file:///missing/nested.css);"),
    "/drawing.svg": (
        "image/svg+xml",
        b'<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9">'
        b'<image href="file:///missing/nested.png" width="9" height="9" /></svg>',
    ),
}
REDIRECTS = {
    "/moved.png": f"{LISTED}/image.png",
    "/elsewhere.png": f"{OTHER}/image.png",
}
FONT_FACE = "@font-face { font-family: 'Test'; src: url(%s) } p { font-family: 'Test' }"

# The template and the address that its document leaves out.
OTHER_RESOURCES = {
    "image on another host": ('<img src="{other}/image.png" />', "/image.png"),
    "image after a redirect": ('<img src="{listed}/elsewhere.png" />', "/image.png"),
    "image on another port": ('<img src="{listed}:8080/image.png" />', ":8080/image"),
    "image with an invalid port": ('<img src="{listed}:port/image.png" />', ":port/"),
    "image file": ('<img src="file:///missing/a.png" />', "file:///missing/a.png"),
    "image file in a drawing": ('<img src="{listed}/drawing.svg" />', "nested.png"),
    "background image": (
        "<style>p { background: url(file:///missing/b.png) }</style>",
        "file:///missing/b.png",
    ),
    "stylesheet": ('<link rel="stylesheet" href="{other}/style.css" />', "/style.css"),
    "imported stylesheet": (
        "<style>@import url({other}/style.css);</style>",
        "/style.css",
    ),
    "stylesheet in a stylesheet": (
        '<link rel="stylesheet" href="{listed}/nested.css" />',
        "nested.css",
    ),
    "font": ("<style>%s</style>" % (FONT_FACE % "{other}/font.ttf"), "/font.ttf"),
    "font file": (
        "<style>%s</style>" % (FONT_FACE % "file:///missing/font.ttf"),
        "file:///missing/font.ttf",
    ),
    "attachment": (
        '<link rel="attachment" href="file:///missing/notes.txt" />',
        "file:///missing/notes.txt",
    ),
}
