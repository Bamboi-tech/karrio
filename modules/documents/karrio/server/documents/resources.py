"""The images, stylesheets and fonts that a document can load."""

import urllib.parse
import weasyprint.urls
from django.conf import settings

from karrio.server.core.logging import logger

DEFAULT_PORTS = {"http": 80, "https": 443}


def is_document_resource(url: str) -> bool:
    """Tell whether a document can load this URL.

    A data URL holds its own content. Other URLs need http or https, a host
    from DOCUMENT_RESOURCE_HOSTS and the default port.
    """
    if url[:5].lower() == "data:":
        return True

    try:
        parts = urllib.parse.urlsplit(url)
        port = parts.port
    except ValueError:
        return False

    return (
        parts.scheme in DEFAULT_PORTS
        and "@" not in parts.netloc
        and parts.hostname in settings.DOCUMENT_RESOURCE_HOSTS
        and port in (None, DEFAULT_PORTS[parts.scheme])
    )


class DocumentFetcher(weasyprint.urls.URLFetcher):
    """Load the resources of one document.

    WeasyPrint calls "fetch" for every URL, also for the target of a redirect,
    and leaves out what it cannot load.
    """

    def fetch(self, url, headers=None):
        if is_document_resource(url):
            return super().fetch(url, headers)

        # A redirect keeps its request here for the next call.
        self._request = None
        # The query can hold document data, so the log stops before it.
        address = url.split("?")[0].split("#")[0][:200]
        logger.warning(f"Document resource left out: {address!r}")

        raise ValueError("Not a data URL or a host from DOCUMENT_RESOURCE_HOSTS")
