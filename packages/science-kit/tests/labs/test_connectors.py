"""Live connectors (Europe PMC + arXiv): offline parsing + gated live smokes.

Offline tests monkeypatch ``urlopen`` and assert the parsed ``SourceRecord``
values exactly.  The two tests marked ``live`` do one small real query each
and are skipped unless ``RUN_LIVE_CONNECTORS=1`` is set in the environment.
"""

from __future__ import annotations

import json
import os
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlparse

import pytest

from dirgha_science.labs.connectors import (
    ArxivConnector,
    ConnectorError,
    EuropePMCConnector,
)
from dirgha_science.labs.deepresearch import SearchConnector, SourceRecord

LIVE_ENABLED = os.environ.get("RUN_LIVE_CONNECTORS") == "1"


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

    def __enter__(self) -> "FakeResponse":
        return self

    def __exit__(self, *exc) -> bool:
        return False


def _to_bytes(body) -> bytes:
    return body.encode("utf-8") if isinstance(body, str) else body


def install_fake_urlopen(monkeypatch, body, *, status: int = 200, captured: list | None = None):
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

    monkeypatch.setattr(
        "dirgha_science.labs.connectors.urlopen", fake_urlopen
    )
    return fake_urlopen


def install_raising_urlopen(monkeypatch, exc: BaseException) -> None:
    def fake_urlopen(request, timeout=None):
        raise exc

    monkeypatch.setattr(
        "dirgha_science.labs.connectors.urlopen", fake_urlopen
    )


def request_params(captured: list) -> tuple:
    parsed = urlparse(captured[0]["url"])
    return parsed, {key: values[0] for key, values in parse_qs(parsed.query).items()}


EUROPE_PMC_BODY = json.dumps(
    {
        "hitCount": 2,
        "resultList": {
            "result": [
                {
                    "id": "11111",
                    "source": "MED",
                    "title": "First Europe PMC title",
                    "abstractText": "First   abstract\n text.",
                    "fullTextUrlList": {
                        "fullTextUrl": [
                            {"url": "https://example.test/full-first.pdf"},
                            {"url": "https://example.test/full-first.html"},
                        ]
                    },
                },
                {
                    "id": "22222",
                    "source": "PMC",
                    "pmcid": "PMC22222",
                    "title": "Second Europe PMC title",
                    "abstractText": "Second abstract text.",
                },
            ]
        },
    }
)

ARXIV_BODY = """<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>http://arxiv.org/abs/2401.00001v1</id>
    <title>First arXiv title</title>
    <summary>First summary
      text.</summary>
  </entry>
  <entry>
    <id>http://arxiv.org/abs/2401.00002v2</id>
    <title>Second arXiv title</title>
    <summary>Second summary text.</summary>
  </entry>
</feed>
"""


# -- Europe PMC: offline parsing -------------------------------------------


def test_europepmc_parsing_exact(monkeypatch) -> None:
    captured: list = []
    install_fake_urlopen(monkeypatch, EUROPE_PMC_BODY, captured=captured)

    records = EuropePMCConnector().search("crispr gene editing", max_results=2)

    assert records == [
        SourceRecord(
            url="https://example.test/full-first.pdf",
            title="First Europe PMC title",
            text="First abstract text.",
        ),
        SourceRecord(
            url="https://europepmc.org/article/PMC/22222",
            title="Second Europe PMC title",
            text="Second abstract text.",
        ),
    ]
    parsed, params = request_params(captured)
    assert parsed.path == "/europepmc/webservices/rest/search"
    assert params == {
        "query": "crispr gene editing",
        "format": "json",
        "resultType": "core",
        "pageSize": "2",
    }
    assert captured[0]["timeout"] == 30


def test_europepmc_empty_results_returns_empty_list(monkeypatch) -> None:
    install_fake_urlopen(
        monkeypatch, '{"hitCount": 0, "resultList": {"result": []}}'
    )
    assert EuropePMCConnector().search("nothing-matches-this", 5) == []


def test_europepmc_skips_records_without_abstract(monkeypatch) -> None:
    body = json.dumps(
        {
            "hitCount": 2,
            "resultList": {
                "result": [
                    {"id": "1", "source": "MED", "title": "No abstract"},
                    {
                        "id": "2",
                        "source": "MED",
                        "title": "Has abstract",
                        "abstractText": "Usable abstract text.",
                    },
                ]
            },
        }
    )
    install_fake_urlopen(monkeypatch, body)

    records = EuropePMCConnector().search("q", max_results=5)

    assert records == [
        SourceRecord(
            url="https://europepmc.org/article/MED/2",
            title="Has abstract",
            text="Usable abstract text.",
        )
    ]


def test_europepmc_http_error_raises_connector_error_with_status(monkeypatch) -> None:
    install_raising_urlopen(
        monkeypatch,
        HTTPError(
            url="https://www.ebi.ac.uk/europepmc/webservices/rest/search",
            code=503,
            msg="Service Unavailable",
            hdrs=None,
            fp=None,
        ),
    )
    with pytest.raises(ConnectorError) as raised:
        EuropePMCConnector().search("q", 5)
    assert raised.value.status == 503
    assert raised.value.status_code == 503
    assert "503" in str(raised.value)


def test_europepmc_http_status_response_raises_connector_error(monkeypatch) -> None:
    install_fake_urlopen(monkeypatch, b"oops", status=500)
    with pytest.raises(ConnectorError) as raised:
        EuropePMCConnector().search("q", 5)
    assert raised.value.status == 500
    assert "500" in str(raised.value)


def test_europepmc_invalid_json_raises_connector_error(monkeypatch) -> None:
    install_fake_urlopen(monkeypatch, b"not json")
    with pytest.raises(ConnectorError) as raised:
        EuropePMCConnector().search("q", 5)
    assert raised.value.status == 200


def test_europepmc_custom_base_url_and_timeout(monkeypatch) -> None:
    captured: list = []
    install_fake_urlopen(monkeypatch, EUROPE_PMC_BODY, captured=captured)

    connector = EuropePMCConnector(
        base_url="https://example.test/epmc/", timeout=7
    )
    records = connector.search("q", max_results=1)

    assert len(records) == 1
    parsed, params = request_params(captured)
    assert parsed.scheme == "https"
    assert parsed.netloc == "example.test"
    assert parsed.path == "/epmc/search"
    assert params["pageSize"] == "1"
    assert captured[0]["timeout"] == 7


# -- arXiv: offline parsing -------------------------------------------------


def test_arxiv_parsing_exact(monkeypatch) -> None:
    captured: list = []
    install_fake_urlopen(monkeypatch, ARXIV_BODY, captured=captured)

    records = ArxivConnector().search(
        "quantum error correction", max_results=2
    )

    assert records == [
        SourceRecord(
            url="http://arxiv.org/abs/2401.00001v1",
            title="First arXiv title",
            text="First summary text.",
        ),
        SourceRecord(
            url="http://arxiv.org/abs/2401.00002v2",
            title="Second arXiv title",
            text="Second summary text.",
        ),
    ]
    parsed, params = request_params(captured)
    assert parsed.scheme == "https"
    assert parsed.netloc == "export.arxiv.org"
    assert parsed.path == "/api/query"
    assert params == {
        "search_query": "all:quantum error correction",
        "max_results": "2",
    }
    assert captured[0]["timeout"] == 30


def test_arxiv_empty_feed_returns_empty_list(monkeypatch) -> None:
    install_fake_urlopen(
        monkeypatch,
        '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"></feed>',
    )
    assert ArxivConnector().search("nothing-matches-this", 5) == []


def test_arxiv_skips_entry_without_summary(monkeypatch) -> None:
    body = """<feed xmlns="http://www.w3.org/2005/Atom">
      <entry>
        <id>http://arxiv.org/abs/2401.00009v1</id>
        <title>No summary</title>
      </entry>
      <entry>
        <id>http://arxiv.org/abs/2401.00010v1</id>
        <title>Has summary</title>
        <summary>Usable summary text.</summary>
      </entry>
    </feed>"""
    install_fake_urlopen(monkeypatch, body)

    records = ArxivConnector().search("q", max_results=5)

    assert records == [
        SourceRecord(
            url="http://arxiv.org/abs/2401.00010v1",
            title="Has summary",
            text="Usable summary text.",
        )
    ]


def test_arxiv_http_error_raises_connector_error_with_status(monkeypatch) -> None:
    install_raising_urlopen(
        monkeypatch,
        HTTPError(
            url="https://export.arxiv.org/api/query",
            code=429,
            msg="Too Many Requests",
            hdrs=None,
            fp=None,
        ),
    )
    with pytest.raises(ConnectorError) as raised:
        ArxivConnector().search("q", 5)
    assert raised.value.status == 429
    assert raised.value.status_code == 429
    assert "429" in str(raised.value)


def test_arxiv_invalid_xml_raises_connector_error(monkeypatch) -> None:
    install_fake_urlopen(monkeypatch, b"<feed><entry>unclosed")
    with pytest.raises(ConnectorError) as raised:
        ArxivConnector().search("q", 5)
    assert raised.value.status == 200


def test_arxiv_base_url_with_endpoint_suffix_is_not_doubled(monkeypatch) -> None:
    captured: list = []
    install_fake_urlopen(monkeypatch, ARXIV_BODY, captured=captured)

    ArxivConnector(base_url="https://export.arxiv.org/api/query/").search(
        "q", max_results=1
    )

    parsed, _params = request_params(captured)
    assert parsed.path == "/api/query"


# -- Shared contract ---------------------------------------------------------


def test_connectors_satisfy_search_connector_protocol() -> None:
    europepmc = EuropePMCConnector()
    arxiv = ArxivConnector()
    assert isinstance(europepmc, SearchConnector)
    assert isinstance(arxiv, SearchConnector)
    assert europepmc.base_url == "https://www.ebi.ac.uk/europepmc/webservices/rest"
    assert europepmc.timeout == 30
    assert arxiv.timeout == 30


@pytest.mark.parametrize(
    "connector", [EuropePMCConnector(), ArxivConnector()], ids=["europepmc", "arxiv"]
)
def test_transport_error_raises_connector_error_with_status_none(
    monkeypatch, connector
) -> None:
    install_raising_urlopen(monkeypatch, URLError("dns boom"))
    with pytest.raises(ConnectorError) as raised:
        connector.search("q", 5)
    assert raised.value.status is None
    assert raised.value.status_code is None
    assert "dns boom" in str(raised.value)


def test_zero_max_results_and_blank_query_return_empty_without_network(
    monkeypatch,
) -> None:
    def forbidden_urlopen(request, timeout=None):  # pragma: no cover - must not run
        raise AssertionError("urlopen must not be called")

    monkeypatch.setattr(
        "dirgha_science.labs.connectors.urlopen", forbidden_urlopen
    )
    assert EuropePMCConnector().search("q", max_results=0) == []
    assert ArxivConnector().search("q", max_results=0) == []
    assert EuropePMCConnector().search("   ", max_results=5) == []
    assert ArxivConnector().search("", max_results=5) == []


def test_urllib_request_urlopen_patch_is_honoured(monkeypatch) -> None:
    captured: list = []
    install_fake_urlopen(monkeypatch, EUROPE_PMC_BODY, captured=captured)
    # Re-patch through the stdlib module instead of the connectors module.
    monkeypatch.undo()
    captured.clear()

    def fake_urlopen(request, timeout=None):
        captured.append(
            {"timeout": timeout, "url": getattr(request, "full_url", str(request))}
        )
        return FakeResponse(_to_bytes(EUROPE_PMC_BODY))

    monkeypatch.setattr("urllib.request.urlopen", fake_urlopen)
    records = EuropePMCConnector().search("q", max_results=1)
    assert len(records) == 1
    assert captured[0]["timeout"] == 30


# -- Live smokes (one small query each; env-gated) ---------------------------


@pytest.mark.live
@pytest.mark.skipif(
    not LIVE_ENABLED,
    reason="live connector smoke disabled; set RUN_LIVE_CONNECTORS=1 to run",
)
def test_live_europepmc_search_returns_non_empty_text() -> None:
    records = EuropePMCConnector().search(
        "CRISPR-Cas9 gene editing", max_results=1
    )
    print(f"live EuropePMC results={len(records)}")
    assert records
    assert records[0].text.strip()
    assert records[0].title.strip()
    assert records[0].url.startswith("http")


@pytest.mark.live
@pytest.mark.skipif(
    not LIVE_ENABLED,
    reason="live connector smoke disabled; set RUN_LIVE_CONNECTORS=1 to run",
)
def test_live_arxiv_search_returns_non_empty_text() -> None:
    records = ArxivConnector().search(
        "quantum error correction", max_results=1
    )
    print(f"live arXiv results={len(records)}")
    assert records
    assert records[0].text.strip()
    assert records[0].title.strip()
    assert records[0].url.startswith("http")
