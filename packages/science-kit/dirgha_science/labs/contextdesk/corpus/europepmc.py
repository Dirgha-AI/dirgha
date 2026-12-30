"""Europe PMC REST access: cursor paging, full-text XML, retry with backoff.

The client takes an `httpx` transport, so every branch is testable offline with
`httpx.MockTransport` and no API key.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from typing import Any, Callable, Iterator, Mapping

import httpx

EUROPE_PMC_BASE_URL = "https://www.ebi.ac.uk/europepmc/webservices/rest/"
DEFAULT_PAGE_SIZE = 1000
DEFAULT_RESULT_TYPE = "core"
RETRY_STATUSES = frozenset({429, 500, 502, 503, 504})
USER_AGENT = "sancho-context-desk/0.1 (offline-testable corpus client)"


class EuropePMCError(RuntimeError):
    """A Europe PMC request failed after retries, or returned an HTTP error."""

    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        url: str | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.url = url


@dataclass(frozen=True)
class RetryPolicy:
    """Exponential backoff, capped. `Retry-After` wins when the server sends it."""

    max_attempts: int = 5
    base_delay: float = 1.0
    max_delay: float = 30.0

    def delay_for(self, attempt: int, retry_after: float | None = None) -> float:
        if retry_after is not None:
            return min(max(retry_after, 0.0), self.max_delay)
        return min(self.base_delay * (2 ** max(attempt - 1, 0)), self.max_delay)


@dataclass(frozen=True)
class SearchPage:
    query: str
    cursor_mark: str
    next_cursor_mark: str
    hit_count: int
    records: tuple[dict[str, Any], ...]


def _retry_after(response: httpx.Response) -> float | None:
    value = response.headers.get("retry-after")
    if not value:
        return None
    try:
        return float(value.strip())
    except ValueError:
        return None


def _join_url(base_url: str, path: str) -> str:
    return base_url.rstrip("/") + "/" + path.lstrip("/")


class EuropePMCClient:
    """Small, polite Europe PMC client with injectable transport and clock."""

    def __init__(
        self,
        base_url: str = EUROPE_PMC_BASE_URL,
        *,
        transport: httpx.BaseTransport | None = None,
        client: httpx.Client | None = None,
        timeout: float = 60.0,
        retry: RetryPolicy | None = None,
        sleep: Callable[[float], None] = time.sleep,
        clock: Callable[[], float] = time.monotonic,
        min_interval: float = 1.0,
    ) -> None:
        if transport is not None and client is not None:
            raise ValueError("pass either transport or client, not both")
        self.base_url = base_url
        self.retry = retry or RetryPolicy()
        self._sleep = sleep
        self._clock = clock
        self._min_interval = max(min_interval, 0.0)
        self._last_request_at: float | None = None
        self._owns_client = client is None
        self._client = client or httpx.Client(
            transport=transport,
            timeout=timeout,
            headers={"User-Agent": USER_AGENT},
        )

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def __enter__(self) -> "EuropePMCClient":
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()

    def _pace(self) -> None:
        if self._min_interval <= 0:
            return
        now = self._clock()
        if self._last_request_at is not None:
            wait = self._min_interval - (now - self._last_request_at)
            if wait > 0:
                self._sleep(wait)
        self._last_request_at = self._clock()

    def _request(self, path: str, params: Mapping[str, str] | None = None) -> httpx.Response:
        url = _join_url(self.base_url, path)
        last_transport_error: Exception | None = None
        for attempt in range(1, self.retry.max_attempts + 1):
            self._pace()
            try:
                response = self._client.get(url, params=dict(params or {}))
            except httpx.TransportError as exc:
                last_transport_error = exc
                if attempt >= self.retry.max_attempts:
                    raise EuropePMCError(
                        f"Europe PMC transport error after {attempt} attempts: {exc}",
                        url=url,
                    ) from exc
                self._sleep(self.retry.delay_for(attempt))
                continue

            if response.status_code in RETRY_STATUSES and attempt < self.retry.max_attempts:
                self._sleep(
                    self.retry.delay_for(attempt, retry_after=_retry_after(response))
                )
                continue
            if response.status_code >= 400:
                raise EuropePMCError(
                    f"Europe PMC returned HTTP {response.status_code} for {url}",
                    status_code=response.status_code,
                    url=url,
                )
            return response

        raise EuropePMCError(
            f"Europe PMC request failed after {self.retry.max_attempts} attempts: "
            f"{last_transport_error}",
            url=url,
        )

    def search_page(
        self,
        query: str,
        *,
        cursor_mark: str = "*",
        page_size: int = DEFAULT_PAGE_SIZE,
        result_type: str = DEFAULT_RESULT_TYPE,
    ) -> SearchPage:
        """One page of `resultType=core` search results."""

        if page_size <= 0:
            raise ValueError("page_size must be positive")
        response = self._request(
            "search",
            {
                "query": query,
                "format": "json",
                "resultType": result_type,
                "pageSize": str(page_size),
                "cursorMark": cursor_mark,
            },
        )
        try:
            payload = response.json()
        except ValueError as exc:
            raise EuropePMCError(f"Europe PMC search returned non-JSON: {exc}") from exc
        result_list = payload.get("resultList") or {}
        raw_records = result_list.get("result") or []
        if not isinstance(raw_records, list):
            raise EuropePMCError("Europe PMC search resultList.result is not a list")
        next_cursor = str(payload.get("nextCursorMark") or cursor_mark)
        hit_count = int(payload.get("hitCount") or 0)
        return SearchPage(
            query=query,
            cursor_mark=cursor_mark,
            next_cursor_mark=next_cursor,
            hit_count=hit_count,
            records=tuple(
                record for record in raw_records if isinstance(record, dict)
            ),
        )

    def iter_search(
        self,
        query: str,
        *,
        page_size: int = DEFAULT_PAGE_SIZE,
        result_type: str = DEFAULT_RESULT_TYPE,
        max_pages: int | None = None,
    ) -> Iterator[SearchPage]:
        """Cursor paging until the cursor stops moving or a page is empty."""

        cursor = "*"
        pages = 0
        while True:
            page = self.search_page(
                query,
                cursor_mark=cursor,
                page_size=page_size,
                result_type=result_type,
            )
            yield page
            pages += 1
            if not page.records:
                return
            if page.next_cursor_mark == cursor:
                return
            if max_pages is not None and pages >= max_pages:
                return
            cursor = page.next_cursor_mark

    def fetch_full_text(self, pmcid: str) -> str:
        """JATS XML for one PMC record, with the same retry policy."""

        identifier = str(pmcid).strip().upper()
        if not identifier.startswith("PMC"):
            raise ValueError(f"pmcid must look like PMC1234567, got {pmcid!r}")
        response = self._request(f"{identifier}/fullTextXML")
        return response.text
