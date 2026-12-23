"""Offline deep-research loop v1: injected search + synthesis, verified citations.

Flow (no network, no model call in this module)::

    question -> subquestions -> connector.search() per subquestion
             -> archive_sources()    (sha256 of text, dedupe by hash)
             -> CorpusRecord list    (built in memory, see below)
             -> synthesizer(prompt, records)   (injected, raw JSON string)
             -> contextdesk.verify.verify_evidence_map()

Reuse from the vendored ContextDesk engine: ``CorpusRecord`` and
``verify_evidence_map`` are the citation contract (identifiers must resolve,
quotes must be verbatim after whitespace normalisation, <= 300 chars).  The
dossier-specific ``SYSTEM_PROMPT``/``TASK_TEXT`` in ``contextdesk/prompt.py``
are deliberately *not* reused here: they are written for a fictional patient
dossier, whereas this loop answers a generic research question.  Only the
citation/evidence-map contract is carried over, via ``build_prompt`` below.

Licence note: corpus records are constructed directly as ``CorpusRecord``
objects in memory, bypassing ``contextdesk.citations.load_corpus`` (a JSONL
file loader).  The loader's checks -- non-empty string fields, section
allowlist, duplicate ``(paper_id, record_id)``, non-empty corpus -- are not
run on this path; ``build_corpus_records`` instead hardcodes the valid
section ``"abstract"`` and assigns unique sequential record ids. fetching
web text does not confer a known licence, so ``licence="UNKNOWN"`` is used
honestly rather than inventing rights metadata.  (``load_corpus`` itself only
requires a non-empty licence string; the in-memory construction is what
bypasses file validation here.)

Nothing is fabricated: with no synthesizer the loop returns
``evidence_map=None`` and ``status="awaiting_synthesis"``; a synthesizer that
raises or returns unparseable output yields ``status="synthesis_failed"``.

Fan-out identity rule (``MultiConnector`` + :func:`identity_key`)
----------------------------------------------------------------
When several connectors are queried for one subquestion, two hits are the same
work when their **DOI matches**, and only when neither has a DOI falls back to
a bibliographic tuple: lowercased, whitespace-collapsed title + year + first
author. The sha256 is taken over that identity string.

Why the DOI first: it is an assigned persistent identifier that two databases
agree on independently of how each renders a title (punctuation, subtitle
truncation, HTML entities) or which year it files an online-first article
under. Why the tuple as the fallback instead of the title alone: the same title
appears across preprint, conference and journal versions with different years,
and version confusion is exactly what a research run must not hide. Why not
dedupe on retrieved text: the same paper served by two databases arrives with
two different abstracts (truncation, markup, section joins), so text equality
finds almost nothing.

The honest limit: the first-author component is compared as the connector
reported it, so ``"Lovelace A"`` and ``"Ada Lovelace"`` do not match in the
fallback path. Records without a DOI therefore only collapse when both
connectors name the author the same way. A record with neither a DOI nor a
title has no bibliographic identity to compare and falls back to its url, so
blank records never collapse into one.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, replace
from typing import Any, Callable, Iterable, Mapping, Protocol, Sequence, runtime_checkable

from .contextdesk.citations import CorpusRecord
from .contextdesk.verify import verify_evidence_map

__all__ = [
    "ArchivedSource",
    "DeepResearchLoop",
    "FakeConnector",
    "MultiConnector",
    "SearchConnector",
    "SourceRecord",
    "Synthesizer",
    "archive_sources",
    "build_corpus_records",
    "build_prompt",
    "identity_key",
    "normalise_doi",
    "paper_id_for_url",
]


@dataclass(frozen=True)
class SourceRecord:
    """One retrieved source: where it came from and its exact text.

    ``doi``/``year``/``authors`` are optional bibliographic identity fields.
    Connectors fill them where the source API exposes them, because
    ``MultiConnector`` needs them to tell two records of one work (which must
    merge) from two different works (which must not). ``sources`` names the
    connectors that returned the record; the fan-out fills it, so a merged
    record can still say where its evidence came from. Neither field is used to
    build a quote: the text is what a citation is checked against.
    """

    url: str
    title: str
    text: str
    retrieved_at: str = ""
    doi: str = ""
    year: str = ""
    authors: tuple[str, ...] = ()
    sources: tuple[str, ...] = ()


@runtime_checkable
class SearchConnector(Protocol):
    """Injected search backend. Implementations must not be assumed online."""

    def search(self, query: str, max_results: int = 5) -> list[SourceRecord]:
        ...


# A synthesizer receives the prompt text and the in-memory corpus records and
# returns a raw JSON string (a mapping is also accepted for convenience).
Synthesizer = Callable[[str, list[CorpusRecord]], "str | Mapping[str, Any]"]


@dataclass(frozen=True)
class ArchivedSource:
    """A source after archiving: identity + content hash, text preserved."""

    url: str
    title: str
    text: str
    sha256: str
    retrieved_at: str = ""
    sources: tuple[str, ...] = ()

    @property
    def chars(self) -> int:
        return len(self.text)

    def to_dict(self, *, include_text: bool = False) -> dict[str, Any]:
        """Manifest shape ``{url, title, sha256, chars}`` used in run output.

        ``sources`` is added only when a named connector produced the record,
        so single-connector manifests keep the four-key shape they always had
        while a fan-out run can still name where a merged record came from.
        """

        payload: dict[str, Any] = {
            "url": self.url,
            "title": self.title,
            "sha256": self.sha256,
            "chars": self.chars,
        }
        if self.sources:
            payload["sources"] = list(self.sources)
        if include_text:
            payload["text"] = self.text
            payload["retrieved_at"] = self.retrieved_at
        return payload

    # Mapping-style access (``a["sha256"]``, ``a.get("url")``) alongside the
    # attributes, so archived entries work as both records and dicts.
    def __getitem__(self, key: str) -> Any:
        return self.to_dict(include_text=True)[key]

    def __contains__(self, key: object) -> bool:
        return key in self.to_dict(include_text=True)

    def get(self, key: str, default: Any = None) -> Any:
        return self.to_dict(include_text=True).get(key, default)

    def keys(self):
        return self.to_dict(include_text=True).keys()

    def items(self):
        return self.to_dict(include_text=True).items()

    def values(self):
        return self.to_dict(include_text=True).values()


def _as_text_tuple(value: Any) -> tuple[str, ...]:
    """Non-empty string tuple from a sequence or a single string."""

    if value is None:
        return ()
    if isinstance(value, str):
        return (value,) if value.strip() else ()
    return tuple(str(item) for item in value if str(item).strip())


def _coerce_source(record: Any) -> SourceRecord:
    if isinstance(record, SourceRecord):
        return record
    if isinstance(record, ArchivedSource):
        return SourceRecord(
            url=record.url,
            title=record.title,
            text=record.text,
            retrieved_at=record.retrieved_at,
            sources=tuple(record.sources),
        )
    if isinstance(record, Mapping):
        return SourceRecord(
            url=str(record.get("url", "")),
            title=str(record.get("title", "")),
            text=str(record.get("text", "")),
            retrieved_at=str(record.get("retrieved_at", "") or ""),
            doi=str(record.get("doi", "") or ""),
            year=str(record.get("year", "") or ""),
            authors=_as_text_tuple(record.get("authors")),
            sources=_as_text_tuple(record.get("sources")),
        )
    if hasattr(record, "text") and hasattr(record, "url"):
        return SourceRecord(
            url=str(record.url),
            title=str(getattr(record, "title", "")),
            text=str(record.text),
            retrieved_at=str(getattr(record, "retrieved_at", "") or ""),
            doi=str(getattr(record, "doi", "") or ""),
            year=str(getattr(record, "year", "") or ""),
            authors=_as_text_tuple(getattr(record, "authors", ())),
            sources=_as_text_tuple(getattr(record, "sources", ())),
        )
    raise TypeError(f"cannot interpret source record of type {type(record).__name__!r}")


_DOI_PREFIXES = (
    "https://doi.org/",
    "http://doi.org/",
    "https://dx.doi.org/",
    "http://dx.doi.org/",
    "doi:",
)


def normalise_doi(value: Any) -> str:
    """Lower-cased DOI with any resolver URL or ``doi:`` prefix stripped."""

    text = " ".join(str(value or "").split()).lower()
    for prefix in _DOI_PREFIXES:
        if text.startswith(prefix):
            return text[len(prefix):].strip()
    return text


def _normalised_title(value: Any) -> str:
    return " ".join(str(value or "").lower().split())


def identity_key(source: Any) -> str:
    """sha256 over a record's identity: the DOI, else title + year + first author.

    The rule and the reason it is this one are in the module docstring. The
    identity string is hashed so a grouping key stays a fixed-length value
    rather than a long composite that would leak into manifests.
    """

    record = _coerce_source(source)
    doi = normalise_doi(record.doi)
    if doi:
        basis = "doi:" + doi
    elif _normalised_title(record.title):
        first_author = ""
        if record.authors:
            first_author = " ".join(str(record.authors[0]).split()).lower()
        basis = "\x1f".join(
            ("bib", _normalised_title(record.title), str(record.year).strip(), first_author)
        )
    else:
        # No DOI and no title: there is no bibliographic identity to compare,
        # so fall back to the url rather than collapsing every blank record
        # into one.
        basis = "url:" + str(record.url).strip()
    return hashlib.sha256(basis.encode("utf-8")).hexdigest()


class FakeConnector:
    """Offline connector serving canned ``query -> records`` results.

    Unknown queries return ``[]`` (never raise), which is what makes the
    loop's unknown-subquestion path graceful.  Every query is recorded in
    ``queries`` for inspection by tests/callers.
    """

    def __init__(
        self,
        canned: Mapping[str, Any] | None = None,
        *,
        default_max_results: int = 5,
    ) -> None:
        self._canned: dict[str, list[SourceRecord]] = {}
        for query, records in (canned or {}).items():
            if isinstance(records, (SourceRecord, ArchivedSource, Mapping)):
                items: list[Any] = [records]
            else:
                items = list(records)
            self._canned[str(query)] = [_coerce_source(item) for item in items]
        self.default_max_results = default_max_results
        self.queries: list[str] = []

    def search(self, query: str, max_results: int | None = None) -> list[SourceRecord]:
        self.queries.append(query)
        if max_results is None:
            max_results = self.default_max_results
        limit = max(0, int(max_results))
        return list(self._canned.get(query, []))[:limit]


def archive_sources(records: Iterable[Any]) -> list[ArchivedSource]:
    """Archive sources, computing sha256 of each text and deduping by hash.

    First occurrence wins (its url/title/retrieved_at are kept); later
    records with byte-identical text are dropped regardless of url/title.
    Records with empty/whitespace-only text are skipped -- they can never
    support a verbatim quote.
    """

    seen: set[str] = set()
    archived: list[ArchivedSource] = []
    for raw in records:
        source = _coerce_source(raw)
        if not source.text.strip():
            continue
        digest = hashlib.sha256(source.text.encode("utf-8")).hexdigest()
        if digest in seen:
            continue
        seen.add(digest)
        archived.append(
            ArchivedSource(
                url=source.url,
                title=source.title,
                text=source.text,
                sha256=digest,
                retrieved_at=source.retrieved_at,
                sources=tuple(source.sources),
            )
        )
    return archived


def _tag_source(source: SourceRecord, name: str) -> SourceRecord:
    """``source`` with ``name`` added to its provenance, order preserved."""

    if not name or name in source.sources:
        return source
    return replace(source, sources=(*source.sources, name))


class MultiConnector:
    """Fan one query out to several connectors and merge duplicates by identity.

    * Every connector is queried in construction order. A merged record keeps
      the first connector's url/title/text verbatim and names *every* connector
      that returned the work in ``sources``, so nothing is silently rewritten
      and provenance survives the merge.
    * Dedupe is on :func:`identity_key` (DOI, else title + year + first
      author), never on the retrieved text: see the module docstring.
    * A connector that raises does not abort the fan-out. The failure is kept
      in ``errors`` as ``{connector, error, status}`` so the caller reports a
      partial search instead of claiming every connector answered.
    * ``max_results`` is the per-connector limit; the merged list can hold up
      to that many distinct works per connector.

    Connectors may be given as bare objects (named by their ``name`` attribute
    or class name) or as ``(name, connector)`` pairs when one class is queried
    twice; names must be unique.
    """

    def __init__(self, connectors: Sequence[Any]) -> None:
        entries: list[tuple[str, SearchConnector]] = []
        for item in connectors:
            if isinstance(item, tuple):
                if len(item) != 2:
                    raise ValueError("a (name, connector) pair needs exactly two items")
                name, connector = str(item[0]), item[1]
            else:
                connector = item
                name = str(getattr(item, "name", "") or type(item).__name__)
            if not callable(getattr(connector, "search", None)):
                raise TypeError(f"connector {name!r} has no callable search()")
            if any(name == existing for existing, _ in entries):
                raise ValueError(f"duplicate connector name {name!r}")
            entries.append((name, connector))
        self.connectors: tuple[tuple[str, SearchConnector], ...] = tuple(entries)
        self.errors: list[dict[str, Any]] = []
        self.stats: dict[str, int] = {
            "queries": 0,
            "returned": 0,
            "unique": 0,
            "duplicates_collapsed": 0,
        }

    @property
    def names(self) -> tuple[str, ...]:
        return tuple(name for name, _ in self.connectors)

    def search(self, query: str, max_results: int = 5) -> list[SourceRecord]:
        limit = int(max_results)
        if limit <= 0 or not str(query).strip():
            return []
        merged: dict[str, SourceRecord] = {}
        order: list[str] = []
        for name, connector in self.connectors:
            self.stats["queries"] += 1
            try:
                results = connector.search(query, limit)
            except Exception as exc:  # one dead connector must not lose the rest
                self.errors.append(
                    {
                        "connector": name,
                        "error": f"{type(exc).__name__}: {exc}",
                        "status": getattr(exc, "status", None),
                    }
                )
                continue
            if results is None:
                continue
            raws = [results] if isinstance(results, (SourceRecord, ArchivedSource, Mapping)) else list(results)
            for raw in raws:
                source = _coerce_source(raw)
                if not source.text.strip():
                    continue  # cannot support a verbatim quote; archive drops it too
                self.stats["returned"] += 1
                key = identity_key(source)
                if key in merged:
                    kept = _tag_source(merged[key], name)
                    for earlier in source.sources:
                        kept = _tag_source(kept, earlier)
                    merged[key] = kept
                    self.stats["duplicates_collapsed"] += 1
                    continue
                merged[key] = _tag_source(source, name)
                order.append(key)
        self.stats["unique"] = len(order)
        return [merged[key] for key in order]


def paper_id_for_url(url: str) -> str:
    """Stable short paper id derived from the url hash: ``src-<12 hex>``."""

    return f"src-{hashlib.sha256(str(url).encode('utf-8')).hexdigest()[:12]}"


def build_corpus_records(archived: Sequence[ArchivedSource]) -> list[CorpusRecord]:
    """Build in-memory corpus records from archived sources.

    ``record_id`` is ``rec-<i>`` (0-based, in archive order), ``paper_id``
    is derived from the url hash, ``section`` is ``"abstract"`` (the whole
    retrieved text is treated as the source's abstract/body span), and
    ``licence`` is ``"UNKNOWN"``.  Records are constructed directly --
    ``load_corpus`` file validation is bypassed; see the module docstring.
    """

    return [
        CorpusRecord(
            record_id=f"rec-{index}",
            paper_id=paper_id_for_url(source.url),
            licence="UNKNOWN",
            section="abstract",
            text=source.text,
        )
        for index, source in enumerate(archived)
    ]


def build_prompt(
    question: str,
    subquestions: Sequence[str],
    records: Sequence[CorpusRecord],
    archived_sources: Sequence[ArchivedSource] | None = None,
) -> str:
    """Synthesis prompt carrying the ContextDesk citation contract."""

    lines = [
        "You are a deep-research synthesiser. Answer the question using only "
        "the records listed below. Never invent identifiers or quotes.",
        "",
        "Every evidence item must cite paper_id AND record_id from the "
        "records below, with section exactly \"abstract\" and a verbatim "
        "quote (<= 300 characters) copied exactly from that record's text.",
        "Every evidence item's explanation_id must match an entry in "
        "explanations. cross_document_conflicts side_a/side_b may contain "
        "only evidence_id values that appear in evidence_items. If a claim "
        "cannot be cited, omit it from evidence_items and note it in gaps.",
        "Output only JSON shaped like: {\"explanations\": [{\"explanation_id\": "
        "\"exp-1\", \"label\": ..., \"rationale\": ...}], \"evidence_items\": "
        "[{\"evidence_id\": \"ev-1\", \"explanation_id\": \"exp-1\", \"stance\": "
        "\"supports\", \"paper_id\": ..., \"record_id\": ..., \"section\": "
        "\"abstract\", \"quote\": ..., \"claim_supported\": ...}], "
        "\"cross_document_conflicts\": [], \"gaps\": []}.",
        "",
        f"Question: {question}",
        "Subquestions:",
    ]
    lines.extend(f"- {subquestion}" for subquestion in subquestions)
    lines.append("")
    lines.append("Records:")
    if not records:
        lines.append("(no sources retrieved)")
    for index, record in enumerate(records):
        extra = ""
        if archived_sources is not None and index < len(archived_sources):
            source = archived_sources[index]
            extra = f" url={source.url} title={source.title!r} sha256={source.sha256}"
        lines.append(
            f"[{record.record_id} paper_id={record.paper_id} "
            f"section={record.section}{extra}]"
        )
        lines.append(record.text)
        lines.append("")
    return "\n".join(lines)


class DeepResearchLoop:
    """Collect -> archive/dedupe -> synthesise (injected) -> verify.

    ``connector`` is any ``SearchConnector``; ``synthesizer`` is an optional
    callable ``(prompt, records) -> raw JSON str``.  Without a synthesizer,
    :meth:`run` still collects and archives sources but never fabricates an
    evidence map: it returns ``evidence_map=None``, ``verify_report=None``
    and ``status="awaiting_synthesis"``.
    """

    def __init__(
        self,
        connector: SearchConnector,
        synthesizer: Synthesizer | None = None,
        *,
        max_results: int = 5,
        max_results_per_subquestion: int | None = None,
    ) -> None:
        if connector is None:
            raise TypeError("connector is required")
        if synthesizer is not None and not callable(synthesizer):
            raise TypeError("synthesizer must be callable or None")
        self.connector = connector
        self.synthesizer = synthesizer
        effective = (
            max_results if max_results_per_subquestion is None else max_results_per_subquestion
        )
        if int(effective) < 0:
            raise ValueError("max_results must be >= 0")
        self.max_results = int(effective)

    def run(
        self,
        question: str,
        subquestions: Sequence[str] | None = None,
        *,
        max_results: int | None = None,
    ) -> dict[str, Any]:
        if not isinstance(question, str) or not question.strip():
            raise ValueError("question must be a non-empty string")

        # Decompose: explicit subquestions, else the question itself.
        subs: list[str] = []
        for subquestion in list(subquestions) if subquestions else [question]:
            text = str(subquestion).strip()
            if text:
                subs.append(text)
        if not subs:
            subs = [question.strip()]

        limit = self.max_results if max_results is None else int(max_results)
        if limit < 0:
            raise ValueError("max_results must be >= 0")

        collected: list[Any] = []
        for subquestion in subs:
            results = self.connector.search(subquestion, limit)
            if results is None:
                continue
            if isinstance(results, (SourceRecord, ArchivedSource, Mapping)):
                collected.append(results)
            else:
                collected.extend(results)

        archived = archive_sources(collected)
        records = build_corpus_records(archived)

        # The prompt is built even when synthesis is deferred: a deferred run
        # hands this exact text to whatever synthesises later.
        prompt = build_prompt(question, subs, records, archived)
        result: dict[str, Any] = {
            "question": question,
            "subquestions": subs,
            "archived_sources": [source.to_dict() for source in archived],
            "evidence_map": None,
            "verify_report": None,
            "status": "awaiting_synthesis",
            "prompt": prompt,
        }
        if self.synthesizer is None:
            return result

        try:
            raw = self.synthesizer(prompt, records)
        except Exception as exc:  # never fabricate on synthesizer failure
            result["status"] = "synthesis_failed"
            result["error"] = f"synthesizer raised {type(exc).__name__}: {exc}"
            return result

        try:
            if isinstance(raw, Mapping):
                parsed: Any = dict(raw)
            elif isinstance(raw, str):
                parsed = json.loads(raw)
            else:
                raise TypeError(f"synthesizer returned {type(raw).__name__}, expected JSON str")
            if not isinstance(parsed, dict):
                raise ValueError("synthesizer output is not a JSON object")
        except Exception as exc:
            result["status"] = "synthesis_failed"
            result["error"] = f"synthesizer output is not a JSON object: {exc}"
            return result

        verified, report = verify_evidence_map(parsed, records)
        result["evidence_map"] = verified
        result["verify_report"] = report.to_dict()
        result["status"] = "synthesized"
        return result
