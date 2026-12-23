"""Live search connectors: Europe PMC, arXiv and OpenAlex, stdlib ``urllib`` only.

Every connector implements the ``SearchConnector`` protocol from
``deepresearch`` (``search(query, max_results) -> list[SourceRecord]``), so they
drop straight into ``DeepResearchLoop`` (or ``MultiConnector``) in place of
``FakeConnector``.

Each connector fills the bibliographic identity fields of ``SourceRecord``
(``doi``, ``year``, ``authors``) wherever its API exposes them, because the
fan-out merges duplicates on that identity and DOI-first matching is what makes
a Europe PMC abstract and an OpenAlex abstract of one paper collapse into a
single record.

OpenAlex serves abstracts as an inverted index (``abstract_inverted_index``:
word -> positions); :func:`reconstruct_abstract` rebuilds the sentence and
raises rather than returning half of one.

Contracts shared by all:

* HTTP failures, transport errors, and unparseable bodies raise
  :class:`ConnectorError` with a ``status`` attribute (the HTTP status code
  when the server sent one, else ``None``) and a ``url`` attribute.
* An empty result set (no hits) returns ``[]`` -- never an exception.
* Records with empty text are skipped: they cannot support a verbatim
  quote downstream (``archive_sources`` would drop them anyway).

No third-party dependency is used; requests go through
``urllib.request.urlopen`` so tests can monkeypatch it offline.
"""

from __future__ import annotations

import json
import urllib.request
import xml.etree.ElementTree as ET
from typing import Any, Mapping
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

from .deepresearch import SourceRecord

__all__ = [
    "ArxivConnector",
    "ConnectorError",
    "EuropePMCConnector",
    "OpenAlexConnector",
    "reconstruct_abstract",
]

EUROPE_PMC_BASE_URL = "https://www.ebi.ac.uk/europepmc/webservices/rest"
ARXIV_BASE_URL = "https://export.arxiv.org"
OPENALEX_BASE_URL = "https://api.openalex.org"
_USER_AGENT = "dirgha-science-connectors/0.1 (deep-research search)"

# Patch point: tests may replace ``connectors.urlopen`` *or*
# ``urllib.request.urlopen``; ``_open_url`` honours either (see below).
_DEFAULT_URLOPEN = urllib.request.urlopen


class ConnectorError(RuntimeError):
    """A live search request failed (HTTP, transport, or unparsable body)."""

    def __init__(
        self,
        message: str,
        *,
        status: int | None = None,
        url: str | None = None,
    ) -> None:
        super().__init__(message)
        self.status = status
        # Alias matching the vendored EuropePMCError attribute name.
        self.status_code = status
        self.url = url


def _open_url(request: Request, *, timeout: float):
    """Call ``urlopen``, honouring a monkeypatch on either module."""

    patched = urllib.request.urlopen
    if patched is not _DEFAULT_URLOPEN:
        return patched(request, timeout=timeout)
    return urlopen(request, timeout=timeout)


def _clean(value: Any) -> str:
    """Collapse all whitespace runs (titles/abstracts/summaries)."""

    if value is None:
        return ""
    return " ".join(str(value).split())


def _split_authors(value: Any) -> tuple[str, ...]:
    """Author entries from a ``"Smith AB, Jones CD."`` style string."""

    if not isinstance(value, str):
        return ()
    parts = (part.strip().strip(".").strip() for part in value.replace(";", ",").split(","))
    return tuple(part for part in parts if part)


def _response_status(response: Any) -> int | None:
    for attr in ("status", "code"):
        value = getattr(response, attr, None)
        if isinstance(value, int):
            return value
    getcode = getattr(response, "getcode", None)
    if callable(getcode):
        try:
            value = getcode()
        except Exception:
            return None
        if isinstance(value, int):
            return value
    return None


def _fetch(
    url: str,
    *,
    timeout: float,
    headers: Mapping[str, str],
    source: str,
) -> tuple[bytes, int | None]:
    """GET ``url`` and return ``(body, status)``; failures -> ConnectorError."""

    request = Request(url, headers=dict(headers))
    try:
        response = _open_url(request, timeout=timeout)
    except HTTPError as exc:
        raise ConnectorError(
            f"{source} search failed with HTTP {exc.code} for {url}: "
            f"{getattr(exc, 'reason', None) or exc}",
            status=exc.code,
            url=url,
        ) from exc
    except URLError as exc:
        raise ConnectorError(
            f"{source} search failed for {url}: {exc.reason or exc}",
            status=None,
            url=url,
        ) from exc
    except (TimeoutError, OSError) as exc:
        raise ConnectorError(
            f"{source} search failed for {url}: {exc}",
            status=None,
            url=url,
        ) from exc

    try:
        status = _response_status(response)
        if status is not None and status >= 400:
            raise ConnectorError(
                f"{source} search failed with HTTP {status} for {url}",
                status=status,
                url=url,
            )
        data = response.read()
    except ConnectorError:
        raise
    except (TimeoutError, OSError) as exc:
        raise ConnectorError(
            f"{source} search failed for {url}: {exc}",
            status=None,
            url=url,
        ) from exc
    finally:
        close = getattr(response, "close", None)
        if callable(close):
            try:
                close()
            except Exception:
                pass

    if data is None:
        body = b""
    elif isinstance(data, str):
        body = data.encode("utf-8")
    else:
        body = bytes(data)
    return body, status


def _endpoint_url(base_url: str, suffix: str) -> str:
    """Join ``suffix`` (e.g. ``/search``) without duplicating it."""

    base = str(base_url).rstrip("/")
    if base.endswith(suffix):
        return base
    return base + suffix


def _full_text_url(record: Mapping[str, Any]) -> str:
    """First full-text URL from an Europe PMC record, if the API sent one."""

    def _from_value(value: Any) -> str:
        if isinstance(value, str) and value.strip():
            return value.strip()
        if isinstance(value, Mapping):
            url = value.get("url")
            if isinstance(url, str) and url.strip():
                return url.strip()
        if isinstance(value, list):
            for item in value:
                found = _from_value(item)
                if found:
                    return found
        return ""

    full_text_list = record.get("fullTextUrlList")
    if isinstance(full_text_list, Mapping):
        found = _from_value(full_text_list.get("fullTextUrl"))
        if found:
            return found
    return _from_value(record.get("fullTextUrl"))


def _europepmc_record_url(record: Mapping[str, Any]) -> str:
    """Full-text URL if present, else the Europe PMC id URL for the record."""

    url = _full_text_url(record)
    if url:
        return url
    identifier = record.get("id")
    if identifier is not None and str(identifier).strip():
        source = str(
            record.get("source") or ("PMC" if record.get("pmcid") else "MED")
        ).upper()
        return f"https://europepmc.org/article/{source}/{str(identifier).strip()}"
    pmcid = record.get("pmcid")
    if pmcid is not None and str(pmcid).strip():
        pmcid_text = str(pmcid).strip()
        if not pmcid_text.upper().startswith("PMC"):
            pmcid_text = f"PMC{pmcid_text}"
        return f"https://europepmc.org/article/PMC/{pmcid_text}"
    doi = record.get("doi")
    if isinstance(doi, str) and doi.strip():
        return f"https://doi.org/{doi.strip()}"
    url_value = record.get("url")
    if isinstance(url_value, str) and url_value.strip():
        return url_value.strip()
    return ""


class EuropePMCConnector:
    """Search Europe PMC and return abstracts as SourceRecords.

    ``GET {base_url}/search?query=...&format=json&resultType=core&pageSize=...``
    (``resultType=core`` is what makes the API include ``abstractText`` and
    ``fullTextUrlList``, as in the vendored ``contextdesk`` corpus client).
    """

    name = "europepmc"

    def __init__(
        self,
        base_url: str = EUROPE_PMC_BASE_URL,
        timeout: float = 30,
    ) -> None:
        self.base_url = str(base_url)
        self.timeout = timeout

    def search(self, query: str, max_results: int = 5) -> list[SourceRecord]:
        limit = int(max_results)
        if limit <= 0 or not str(query).strip():
            return []
        url = _endpoint_url(self.base_url, "/search") + "?" + urlencode(
            {
                "query": str(query),
                "format": "json",
                "resultType": "core",
                "pageSize": limit,
            }
        )
        body, status = _fetch(
            url,
            timeout=self.timeout,
            headers={"User-Agent": _USER_AGENT, "Accept": "application/json"},
            source="Europe PMC",
        )
        try:
            payload = json.loads(body)
        except (ValueError, UnicodeDecodeError) as exc:
            raise ConnectorError(
                f"Europe PMC search returned invalid JSON for {url}: {exc}",
                status=status,
                url=url,
            ) from exc
        if not isinstance(payload, dict):
            raise ConnectorError(
                f"Europe PMC search returned a non-object JSON payload for {url}",
                status=status,
                url=url,
            )
        result_list = payload.get("resultList") or {}
        if not isinstance(result_list, Mapping):
            raise ConnectorError(
                f"Europe PMC search resultList is not an object for {url}",
                status=status,
                url=url,
            )
        raw_records = result_list.get("result") or []
        if not isinstance(raw_records, list):
            raise ConnectorError(
                f"Europe PMC search resultList.result is not a list for {url}",
                status=status,
                url=url,
            )

        records: list[SourceRecord] = []
        for raw in raw_records:
            if not isinstance(raw, Mapping):
                continue
            text = _clean(raw.get("abstractText"))
            if not text:
                continue
            records.append(
                SourceRecord(
                    url=_europepmc_record_url(raw),
                    title=_clean(raw.get("title")),
                    text=text,
                    doi=_clean(raw.get("doi")),
                    year=_clean(raw.get("pubYear")),
                    authors=_split_authors(raw.get("authorString")),
                )
            )
        return records[:limit]


def _local_name(tag: Any) -> str:
    if not isinstance(tag, str):
        return ""
    return tag.rsplit("}", 1)[-1]


def _entry_child_text(entry: ET.Element, name: str) -> str:
    for child in entry:
        if _local_name(child.tag) == name:
            return _clean("".join(child.itertext()))
    return ""


def _entry_authors(entry: ET.Element) -> tuple[str, ...]:
    authors: list[str] = []
    for child in entry:
        if _local_name(child.tag) != "author":
            continue
        name = _entry_child_text(child, "name")
        if name:
            authors.append(name)
    return tuple(authors)


def _entry_year(entry: ET.Element) -> str:
    """First four characters of ``<published>`` (an ISO-8601 timestamp)."""

    published = _entry_child_text(entry, "published")
    return published[:4] if len(published) >= 4 else ""


class ArxivConnector:
    """Search arXiv and return abstracts (``<summary>``) as SourceRecords.

    ``GET {base_url}/api/query?search_query=all:<q>&max_results=<n>``,
    parsed as Atom XML with ``xml.etree`` (namespace-agnostic local names).
    """

    name = "arxiv"

    def __init__(
        self,
        base_url: str = ARXIV_BASE_URL,
        timeout: float = 30,
    ) -> None:
        self.base_url = str(base_url)
        self.timeout = timeout

    def search(self, query: str, max_results: int = 5) -> list[SourceRecord]:
        limit = int(max_results)
        if limit <= 0 or not str(query).strip():
            return []
        url = _endpoint_url(self.base_url, "/api/query") + "?" + urlencode(
            {
                "search_query": f"all:{query}",
                "max_results": limit,
            }
        )
        body, status = _fetch(
            url,
            timeout=self.timeout,
            headers={
                "User-Agent": _USER_AGENT,
                "Accept": "application/atom+xml, application/xml",
            },
            source="arXiv",
        )
        try:
            root = ET.fromstring(body)
        except ET.ParseError as exc:
            raise ConnectorError(
                f"arXiv search returned invalid Atom XML for {url}: {exc}",
                status=status,
                url=url,
            ) from exc

        records: list[SourceRecord] = []
        for element in root.iter():
            if _local_name(element.tag) != "entry":
                continue
            text = _entry_child_text(element, "summary")
            if not text:
                continue
            records.append(
                SourceRecord(
                    url=_entry_child_text(element, "id"),
                    title=_entry_child_text(element, "title"),
                    text=text,
                    year=_entry_year(element),
                    authors=_entry_authors(element),
                )
            )
        return records[:limit]


def reconstruct_abstract(index: Any, *, url: str = "", status: int | None = None) -> str:
    """Rebuild abstract text from an OpenAlex ``abstract_inverted_index``.

    The index maps each word to the positions it occupies, so the sentence is
    recovered by sorting words back into position order. A malformed index (not
    an object, a word mapped to something other than a non-empty list of
    non-negative integers, two words claiming one position, or a gap in the
    positions) raises :class:`ConnectorError` instead of returning text with a
    hole in it: a silently truncated abstract would be quotable downstream and
    the quote would look verbatim against a corpus record built from it.
    """

    def fail(reason: str) -> ConnectorError:
        return ConnectorError(
            f"OpenAlex abstract_inverted_index is malformed ({reason}) for {url}",
            status=status,
            url=url or None,
        )

    if not isinstance(index, Mapping) or not index:
        raise fail("expected a non-empty object")
    by_position: dict[int, str] = {}
    for word, positions in index.items():
        if not isinstance(word, str) or not word.strip():
            raise fail(f"word {word!r} is not a non-empty string")
        if isinstance(positions, (str, bytes)) or not isinstance(positions, (list, tuple)):
            raise fail(f"positions for {word!r} are not a list")
        if not positions:
            raise fail(f"positions for {word!r} are empty")
        for position in positions:
            if isinstance(position, bool) or not isinstance(position, int) or position < 0:
                raise fail(f"position {position!r} for {word!r} is not a non-negative integer")
            if position in by_position:
                raise fail(
                    f"position {position} claimed by both {by_position[position]!r} and {word!r}"
                )
            by_position[position] = word
    missing = [position for position in range(len(by_position)) if position not in by_position]
    if missing:
        raise fail(f"positions {missing[:5]} are missing from {len(by_position)} total")
    return _clean(" ".join(by_position[position] for position in range(len(by_position))))


def _openalex_record_url(record: Mapping[str, Any]) -> str:
    primary = record.get("primary_location")
    if isinstance(primary, Mapping):
        landing = primary.get("landing_page_url")
        if isinstance(landing, str) and landing.strip():
            return landing.strip()
    doi = record.get("doi")
    if isinstance(doi, str) and doi.strip():
        return doi.strip()
    identifier = record.get("id")
    if isinstance(identifier, str) and identifier.strip():
        return identifier.strip()
    return ""


def _openalex_authors(record: Mapping[str, Any]) -> tuple[str, ...]:
    authorships = record.get("authorships")
    if not isinstance(authorships, list):
        return ()
    authors: list[str] = []
    for authorship in authorships:
        if not isinstance(authorship, Mapping):
            continue
        author = authorship.get("author")
        if not isinstance(author, Mapping):
            continue
        name = author.get("display_name")
        if isinstance(name, str) and name.strip():
            authors.append(_clean(name))
    return tuple(authors)


class OpenAlexConnector:
    """Search OpenAlex works and return rebuilt abstracts as SourceRecords.

    ``GET {base_url}/works?search=<q>&per-page=<n>``, with ``mailto`` added
    when configured (OpenAlex's polite pool). Abstracts arrive as an inverted
    index and are rebuilt with :func:`reconstruct_abstract`; the raw map never
    leaves this module. Works with no abstract are skipped, like the other
    connectors skip empty text.
    """

    name = "openalex"

    def __init__(
        self,
        base_url: str = OPENALEX_BASE_URL,
        timeout: float = 30,
        mailto: str = "",
    ) -> None:
        self.base_url = str(base_url)
        self.timeout = timeout
        self.mailto = str(mailto or "")

    def search(self, query: str, max_results: int = 5) -> list[SourceRecord]:
        limit = int(max_results)
        if limit <= 0 or not str(query).strip():
            return []
        params: dict[str, Any] = {"search": str(query), "per-page": limit}
        if self.mailto:
            params["mailto"] = self.mailto
        url = _endpoint_url(self.base_url, "/works") + "?" + urlencode(params)
        body, status = _fetch(
            url,
            timeout=self.timeout,
            headers={"User-Agent": _USER_AGENT, "Accept": "application/json"},
            source="OpenAlex",
        )
        try:
            payload = json.loads(body)
        except (ValueError, UnicodeDecodeError) as exc:
            raise ConnectorError(
                f"OpenAlex search returned invalid JSON for {url}: {exc}",
                status=status,
                url=url,
            ) from exc
        if not isinstance(payload, Mapping):
            raise ConnectorError(
                f"OpenAlex search returned a non-object JSON payload for {url}",
                status=status,
                url=url,
            )
        raw_records = payload.get("results") or []
        if not isinstance(raw_records, list):
            raise ConnectorError(
                f"OpenAlex search results is not a list for {url}",
                status=status,
                url=url,
            )

        records: list[SourceRecord] = []
        for raw in raw_records:
            if not isinstance(raw, Mapping):
                continue
            index = raw.get("abstract_inverted_index")
            if index is None:
                continue
            text = _clean(reconstruct_abstract(index, url=url, status=status))
            if not text:
                continue
            title = raw.get("display_name") or raw.get("title")
            records.append(
                SourceRecord(
                    url=_openalex_record_url(raw),
                    title=_clean(title),
                    text=text,
                    doi=_clean(raw.get("doi")),
                    year=_clean(raw.get("publication_year")),
                    authors=_openalex_authors(raw),
                )
            )
        return records[:limit]
