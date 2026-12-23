"""Web connector: offline HTML fixtures + one gated live smoke.

Offline tests monkeypatch ``urlopen`` (through the ``connectors`` module, the
same patch point as ``test_connectors.py``) and assert extracted titles, text
and links exactly.  The ``live`` test does one small real fetch and is skipped
unless ``RUN_LIVE_CONNECTORS=1`` is set in the environment.
"""

from __future__ import annotations

import os
from urllib.error import HTTPError, URLError

import pytest

from dirgha_science.labs.connectors import ConnectorError
from dirgha_science.labs.connectors_web import WebConnector, extract_links
from dirgha_science.labs.deepresearch import SearchConnector, SourceRecord

LIVE_ENABLED = os.environ.get("RUN_LIVE_CONNECTORS") == "1"

PAGE_URL = "https://example.test/article"

PAGE_HTML = """<!DOCTYPE html>
<html>
<head>
  <title>  A   Sample &amp; Page </title>
  <style>body { color: red; }</style>
  <script>var hidden = "<p>not text</p>";</script>
</head>
<body>
  <h1>Hello   world</h1>
  <p>First&nbsp;paragraph with <b>bold</b> text.</p>
  <script type="text/javascript">console.log("drop me");</script>
  <ul><li>One</li><li>Two</li></ul>
  <!-- a comment that must not leak -->
</body>
</html>
"""


class FakeResponse:
    """Minimal ``urlopen`` response: status + read()/close()/getcode()."""

    def __init__(self, body: bytes, status: int = 200) -> None:
        self._body = body
        self.status = status
        self.code = status

    def read(self) -> bytes:
        return self._body

    def getcode(self) -> int:
        return self.status

    def close(self) -> None:
        pass


def _to_bytes(body) -> bytes:
    return body.encode("utf-8") if isinstance(body, str) else body


def install_fake_urlopen(
    monkeypatch, body, *, status: int = 200, captured: list | None = None
):
    """Patch ``connectors.urlopen`` to return a canned response."""

    def fake_urlopen(request, timeout=None):
        if captured is not None:
            captured.append(
                {
                    "request": request,
                    "timeout": timeout,
                    "url": getattr(request, "full_url", str(request)),
                }
            )
        return FakeResponse(_to_bytes(body), status=status)

    monkeypatch.setattr("dirgha_science.labs.connectors.urlopen", fake_urlopen)
    return fake_urlopen


def install_raising_urlopen(monkeypatch, exc: BaseException) -> None:
    def fake_urlopen(request, timeout=None):
        raise exc

    monkeypatch.setattr("dirgha_science.labs.connectors.urlopen", fake_urlopen)


# -- WebConnector: offline parsing ------------------------------------------


def test_web_parsing_strips_tags_scripts_styles_and_collapses_whitespace(
    monkeypatch,
) -> None:
    captured: list = []
    install_fake_urlopen(monkeypatch, PAGE_HTML, captured=captured)

    records = WebConnector(PAGE_URL).search("anything", max_results=5)

    assert records == [
        SourceRecord(
            url=PAGE_URL,
            title="A Sample & Page",
            text=(
                "Hello world First paragraph with bold text. One Two"
            ),
        )
    ]
    assert captured[0]["url"] == PAGE_URL
    assert captured[0]["timeout"] == 30


def test_web_custom_timeout_is_used(monkeypatch) -> None:
    captured: list = []
    install_fake_urlopen(monkeypatch, "<p>text</p>", captured=captured)

    WebConnector(PAGE_URL, timeout=7).search("q", max_results=1)

    assert captured[0]["timeout"] == 7


def test_web_title_missing_is_empty_string(monkeypatch) -> None:
    install_fake_urlopen(monkeypatch, "<html><body><p>No title here.</p></body></html>")

    records = WebConnector(PAGE_URL).search("q", max_results=5)

    assert records == [
        SourceRecord(url=PAGE_URL, title="", text="No title here.")
    ]


@pytest.mark.parametrize(
    "body",
    [
        b"",
        "   \n\t  ",
        "<html><head><title>Only a title</title></head><body>   </body></html>",
        "<html><body><script>var x = 1;</script><style>p {}</style></body></html>",
    ],
    ids=["empty-bytes", "whitespace", "title-only", "script-style-only"],
)
def test_web_empty_or_blank_page_returns_empty_list(monkeypatch, body) -> None:
    install_fake_urlopen(monkeypatch, body)
    assert WebConnector(PAGE_URL).search("q", max_results=5) == []


def test_web_max_results_zero_returns_empty_without_network(monkeypatch) -> None:
    def forbidden_urlopen(request, timeout=None):  # pragma: no cover - must not run
        raise AssertionError("urlopen must not be called")

    monkeypatch.setattr("dirgha_science.labs.connectors.urlopen", forbidden_urlopen)
    assert WebConnector(PAGE_URL).search("q", max_results=0) == []
    assert WebConnector(PAGE_URL).search("q", max_results=-3) == []


def test_web_http_error_raises_connector_error_with_status(monkeypatch) -> None:
    install_raising_urlopen(
        monkeypatch,
        HTTPError(
            url=PAGE_URL,
            code=404,
            msg="Not Found",
            hdrs=None,
            fp=None,
        ),
    )
    with pytest.raises(ConnectorError) as raised:
        WebConnector(PAGE_URL).search("q", max_results=1)
    assert raised.value.status == 404
    assert raised.value.status_code == 404
    assert raised.value.url == PAGE_URL
    assert "404" in str(raised.value)


def test_web_http_status_response_raises_connector_error(monkeypatch) -> None:
    install_fake_urlopen(monkeypatch, b"oops", status=503)
    with pytest.raises(ConnectorError) as raised:
        WebConnector(PAGE_URL).search("q", max_results=1)
    assert raised.value.status == 503
    assert "503" in str(raised.value)


def test_web_transport_error_raises_connector_error_with_status_none(
    monkeypatch,
) -> None:
    install_raising_urlopen(monkeypatch, URLError("dns boom"))
    with pytest.raises(ConnectorError) as raised:
        WebConnector(PAGE_URL).search("q", max_results=1)
    assert raised.value.status is None
    assert "dns boom" in str(raised.value)


def test_web_connector_satisfies_search_connector_protocol() -> None:
    connector = WebConnector(PAGE_URL)
    assert isinstance(connector, SearchConnector)
    assert connector.url == PAGE_URL
    assert connector.timeout == 30


# -- extract_links -----------------------------------------------------------


def test_extract_links_resolves_relative_skips_non_http_and_dedupes() -> None:
    html = """
    <html><body>
      <a href="/docs/a.html">A</a>
      <a href="https://other.test/x#frag">B</a>
      <a href="relative/page.html">C</a>
      <a href="/docs/a.html">duplicate of A</a>
      <a href="#section">fragment only</a>
      <a href="mailto:someone@example.test">mail</a>
      <a href="javascript:void(0)">js</a>
      <a href="  /spaced/link.html  ">spaced</a>
      <area href="//cdn.test/thing.png">
      <a>no href</a>
    </body></html>
    """

    assert extract_links(html, "https://example.test/base/index.html") == [
        "https://example.test/docs/a.html",
        "https://other.test/x#frag",
        "https://example.test/base/relative/page.html",
        "https://example.test/spaced/link.html",
        "https://cdn.test/thing.png",
    ]


def test_extract_links_without_anchors_returns_empty_list() -> None:
    assert extract_links("<p>No links here.</p>", "https://example.test/") == []
    assert extract_links("", "https://example.test/") == []


def test_extract_links_ignores_base_when_href_is_absolute() -> None:
    html = '<a href="http://absolute.test/page">abs</a>'
    assert extract_links(html, "https://example.test/") == [
        "http://absolute.test/page"
    ]


# -- Live smoke (one small real fetch; env-gated) ----------------------------


@pytest.mark.live
@pytest.mark.skipif(
    not LIVE_ENABLED,
    reason="live connector smoke disabled; set RUN_LIVE_CONNECTORS=1 to run",
)
def test_live_web_fetch_returns_non_empty_text() -> None:
    records = WebConnector("https://example.com").search("example domain", max_results=1)
    print(f"live web results={len(records)}")
    assert records
    assert records[0].text.strip()
    assert records[0].title.strip()
    assert records[0].url == "https://example.com"
