import io
import base64
import threading
import http.server

import PIL.Image
import PyPDF2
from django.test import override_settings

import karrio.server.documents.generator as generator
from karrio.server.core.logging import logger
from karrio.server.core.tests import APITestCase


def png(size: int) -> bytes:
    with io.BytesIO() as buffer:
        PIL.Image.new("RGB", (size, size), "black").save(buffer, "PNG")
        return buffer.getvalue()


class ResourceServer(http.server.BaseHTTPRequestHandler):
    """A local file host. It answers for two names: localhost and 127.0.0.1."""

    def do_GET(self):
        host = self.headers["Host"].split(":")[0]
        self.server.seen.append(f"{host}{self.path}")
        content_type, content = FILES.get(self.path, ("text/plain", b""))
        location = REDIRECTS.get(self.path)

        self.send_response(302 if location else 200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(content)))
        if location:
            self.send_header("Location", location % self.server.server_port)
        self.end_headers()
        self.wfile.write(content)

    def log_message(self, *args):
        pass


@override_settings(DOCUMENT_RESOURCE_HOSTS=["localhost"])
class TestDocumentResources(APITestCase):
    def setUp(self) -> None:
        super().setUp()
        self.server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ResourceServer)
        self.server.seen = []
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

        self.messages = []
        sink = logger.add(self.messages.append, level="WARNING", format="{message}")
        self.addCleanup(logger.remove, sink)

    def generate(self, template: str) -> PyPDF2.PdfReader:
        """Create a document. {listed} and {other} are the two names of the file host."""
        port = self.server.server_port
        content = template.replace("{listed}", f"http://localhost:{port}").replace(
            "{other}", f"http://127.0.0.1:{port}"
        )

        return PyPDF2.PdfReader(generator.Documents.generate(f"{content}<p>Text</p>"))

    def image_sizes(self, document: PyPDF2.PdfReader) -> list:
        resources = document.pages[0]["/Resources"].get("/XObject") or {}
        return sorted(item.get_object()["/Width"] for item in resources.values())

    def test_images_from_a_data_url_and_a_listed_host(self):
        document = self.generate(
            f'<img src="data:image/png;base64,{base64.b64encode(png(3)).decode()}" />'
            '<img src="{listed}/image.png" /><img src="{listed}/moved.png" />'
        )

        self.assertListEqual(self.image_sizes(document), [3, 5, 5])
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
                    [_ for _ in self.server.seen if _.startswith("127.0.0.1")], []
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
            self.server.seen, ["localhost/elsewhere.png", "localhost/image.png"]
        )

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
    "/moved.png": "http://localhost:%d/image.png",
    "/elsewhere.png": "http://127.0.0.1:%d/image.png",
}
FONT_FACE = "@font-face { font-family: 'Test'; src: url(%s) } p { font-family: 'Test' }"

# The template and the address that its document leaves out.
OTHER_RESOURCES = {
    "image on another host": ('<img src="{other}/image.png" />', "/image.png"),
    "image after a redirect": ('<img src="{listed}/elsewhere.png" />', "/image.png"),
    "image with a user name": (
        '<img src="http://localhost@127.0.0.1/image.png" />',
        "/image.png",
    ),
    "image over ftp": ('<img src="ftp://localhost/image.png" />', "ftp://localhost"),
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
