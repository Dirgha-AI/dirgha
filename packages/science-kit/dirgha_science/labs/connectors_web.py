"""Web page connector: fetch one URL and return its readable text.

Implements the same ``search(query, max_results) -> list[SourceRecord]``
surface as :mod:`dirgha_science.labs.connectors`, so it can stand in for
``SearchConnector``.  ``query`` is ignored: the URL configured at construction
time *is* the search, and a page yields at most one record.

Contract (shared with the Europe PMC / arXiv connectors):

* HTTP failures and transport errors raise :class:`ConnectorError` with a
  ``status`` attribute (the HTTP status code when the server sent one, else
  ``None``) and a ``url`` attribute.
* An empty or blank page returns ``[]`` -- never an exception.

Stdlib only (``urllib`` + ``html.parser``); requests go through the same
``urllib.request.urlopen`` patch point as the other connectors.
"""

from __future__ import annotations

from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit

from .connectors import ConnectorError, _USER_AGENT, _clean, _fetch
from .deepresearch import SourceRecord

__all__ = ["WebConnector", "extract_links"]

# Tags whose boundaries separate words when text is extracted.
_BLOCK_TAGS = frozenset(
    {
        "address",
        "article",
        "aside",
        "blockquote",
        "br",
        "dd",
        "div",
        "dl",
        "dt",
        "fieldset",
        "figcaption",
        "figure",
        "footer",
        "form",
        "h1",
        "h2",
        "h3",
        "h4",
        "h5",
        "h6",
        "header",
        "hr",
        "li",
        "main",
        "nav",
        "ol",
        "p",
        "pre",
        "section",
        "table",
        "tbody",
        "td",
        "tfoot",
        "th",
        "thead",
        "tr",
        "ul",
    }
)
_SKIP_TAGS = frozenset({"script", "style"})
_HTTP_SCHEMES = frozenset({"http", "https"})


def _decode(body: bytes) -> str:
    """Best-effort text decode (UTF-8, falling back to Latin-1)."""

    if not body:
        return ""
    try:
        return body.decode("utf-8-sig")
    except UnicodeDecodeError:
        return body.decode("latin-1", errors="replace")


class _PageParser(HTMLParser):
    """Collect the ``<title>`` and visible text, dropping script/style."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._skip_depth = 0
        self._in_title = 0
        self._title_parts: list[str] = []
        self._text_parts: list[str] = []

    @property
    def title(self) -> str:
        return _clean("".join(self._title_parts))

    @property
    def text(self) -> str:
        return _clean("".join(self._text_parts))

    def handle_starttag(self, tag: str, attrs) -> None:
        tag = tag.lower()
        if tag in _SKIP_TAGS:
            self._skip_depth += 1
        elif tag == "title":
            self._in_title += 1
        elif tag in _BLOCK_TAGS:
            self._text_parts.append(" ")

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if tag in _SKIP_TAGS:
            if self._skip_depth:
                self._skip_depth -= 1
        elif tag == "title":
            if self._in_title:
                self._in_title -= 1
        elif tag in _BLOCK_TAGS:
            self._text_parts.append(" ")

    def handle_data(self, data: str) -> None:
        if self._skip_depth:
            return
        if self._in_title:
            self._title_parts.append(data)
            return
        self._text_parts.append(data)


class _LinkParser(HTMLParser):
    """Collect ``href`` values from ``<a>`` and ``<area>`` elements."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.hrefs: list[str] = []

    def handle_starttag(self, tag: str, attrs) -> None:
        if tag.lower() not in ("a", "area"):
            return
        for name, value in attrs:
            if name.lower() == "href" and value:
                self.hrefs.append(value)


def _parse_page(html: str) -> _PageParser:
    parser = _PageParser()
    parser.feed(html)
    parser.close()
    return parser


def extract_links(html: str, base: str) -> list[str]:
    """Absolute http(s) links found in ``html``, resolved against ``base``.

    Links keep document order and duplicates are removed.  Fragment-only
    references and non-http(s) schemes (``mailto:``, ``javascript:``, ...) are
    skipped, so the result is safe to hand to another fetch.
    """

    parser = _LinkParser()
    parser.feed(str(html))
    parser.close()

    links: list[str] = []
    seen: set[str] = set()
    for href in parser.hrefs:
        href = href.strip()
        if not href or href.startswith("#"):
            continue
        absolute = urljoin(base, href)
        if urlsplit(absolute).scheme.lower() not in _HTTP_SCHEMES:
            continue
        if absolute not in seen:
            seen.add(absolute)
            links.append(absolute)
    return links


class WebConnector:
    """Fetch ``url`` once and return its readable text as a SourceRecord.

    ``search`` ignores ``query`` (the URL is the search target) and respects
    ``max_results`` only as a limit -- one page yields at most one record.
    """

    def __init__(self, url: str, timeout: float = 30) -> None:
        self.url = str(url)
        self.timeout = timeout

    def search(self, query: str, max_results: int = 5) -> list[SourceRecord]:
        limit = int(max_results)
        if limit <= 0:
            return []
        body, _status = _fetch(
            self.url,
            timeout=self.timeout,
            headers={
                "User-Agent": _USER_AGENT,
                "Accept": (
                    "text/html,application/xhtml+xml,"
                    "text/plain;q=0.9,*/*;q=0.5"
                ),
            },
            source="web",
        )
        page = _parse_page(_decode(body))
        text = page.text
        if not text:
            return []
        return [
            SourceRecord(url=self.url, title=page.title, text=text)
        ][:limit]
