"""Budget-driven corpus fetch over Europe PMC.

Search metadata is collected first (cheap), deduped with DOI > PMCID > PMID
preference, then full texts and abstracts are pulled in order until the token
target is reached. The corpus JSONL and its manifest are written under the
gitignored `out/` directory by default.
"""

from __future__ import annotations

import json
from collections import Counter
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence

from ..config import (
    CORPUS_TARGET_TOKENS,
    DEFAULT_CORPUS,
    DEFAULT_MANIFEST,
    TOKENIZER_SAFETY_MARGIN,
)
from .europepmc import EuropePMCClient, EuropePMCError
from .licence import classify_licences
from .manifest import build_manifest, sha256_text, utc_now_iso, write_manifest
from .normalise import (
    MAX_ABSTRACT_TOKENS,
    MAX_FULL_TEXT_TOKENS,
    NormalisedArticle,
    NormaliseError,
    article_to_sections,
    dedupe_records,
    metadata_from_search_record,
    paper_id_for,
    parse_jats,
)

BASE_QUERY = '("type 2 diabetes" OR "type 2 diabetic") AND OPEN_ACCESS:y'
CONDITION = "type 2 diabetes"


@dataclass(frozen=True)
class FetchResult:
    records: tuple[dict[str, Any], ...]
    manifest: dict[str, Any]
    hits_total: int
    candidates_seen: int
    pages_fetched: int
    exclusions: Mapping[str, int]
    stopped_at_budget: bool


def describe_fetch(result: FetchResult) -> str:
    selection = result.manifest["selection"]
    reasons = ", ".join(
        f"{item['reason']}={item['count']}" for item in result.manifest["exclusions"]
    ) or "none"
    return (
        f"corpus: {len(result.records)} records / {selection['n_papers']} papers, "
        f"~{selection['estimated_tokens']:,} estimated tokens "
        f"(target {selection['target_tokens']:,}); "
        f"{result.pages_fetched} search page(s), {result.candidates_seen} candidates, "
        f"{result.hits_total:,} hits; stopped_at_budget={result.stopped_at_budget}; "
        f"exclusions: {reasons}; manifest sha256 {result.manifest['manifest_sha256']}"
    )


def _is_retracted(record: Mapping[str, Any]) -> bool:
    value = record.get("isRetracted")
    if value is True:
        return True
    if isinstance(value, str) and value.strip().lower() in {"y", "yes", "true", "1"}:
        return True
    return False


def _is_english(record: Mapping[str, Any]) -> bool:
    language = record.get("language")
    if not language:
        return True
    return str(language).strip().lower() in {"eng", "english", "en"}


def fetch_corpus(
    client: EuropePMCClient,
    *,
    query: str = BASE_QUERY,
    target_tokens: int = CORPUS_TARGET_TOKENS,
    page_size: int = 1000,
    max_candidates: int = 2000,
    abstracts_only: bool = False,
    full_text_cap: int = MAX_FULL_TEXT_TOKENS,
    abstract_cap: int = MAX_ABSTRACT_TOKENS,
    fetched_at: str | None = None,
    condition: str | None = None,
    seeded_papers: Sequence[str] = (),
    require_abstract: bool = True,
) -> FetchResult:
    """Fetch until the estimated corpus reaches `target_tokens`."""

    if condition is None:
        lowered = query.lower()
        if "polycystic" in lowered or "pcos" in lowered:
            condition = "polycystic ovary syndrome"
        elif "diabetes" in lowered:
            condition = "type 2 diabetes"
        else:
            condition = "unspecified"

    if target_tokens <= 0:
        raise ValueError("target_tokens must be positive")
    if max_candidates <= 0:
        raise ValueError("max_candidates must be positive")

    raw_records: list[dict[str, Any]] = []
    hits_total = 0
    pages = 0
    for page in client.iter_search(query, page_size=page_size):
        pages += 1
        hits_total = page.hit_count or hits_total
        raw_records.extend(page.records)
        if len(raw_records) >= max_candidates:
            break

    unique = dedupe_records(raw_records)
    exclusions: Counter[str] = Counter(
        {"duplicate_records": len(raw_records) - len(unique)}
    )
    records_out: list[dict[str, Any]] = []
    total_tokens = 0
    record_counter = 0
    stopped_at_budget = False
    timestamp = fetched_at or utc_now_iso()

    for position, record in enumerate(unique):
        if total_tokens >= target_tokens:
            exclusions["budget"] += len(unique) - position
            stopped_at_budget = True
            break
        metadata = metadata_from_search_record(record)

        if _is_retracted(record):
            exclusions["retracted"] += 1
            continue
        if not _is_english(record):
            exclusions["non_english"] += 1
            continue
        abstract = str(record.get("abstractText") or "").strip()
        if require_abstract and not abstract:
            exclusions["no_abstract"] += 1
            continue

        article: NormalisedArticle | None = None
        if not abstracts_only and metadata.pmcid:
            try:
                article = parse_jats(client.fetch_full_text(metadata.pmcid))
            except (EuropePMCError, NormaliseError):
                exclusions["full_text_unavailable"] += 1
                article = None

        licence_texts = (*metadata.record_licences, *(article.licence_texts if article else ()))
        decision = classify_licences(licence_texts)
        if not licence_texts:
            exclusions["no_licence"] += 1
            continue
        if not decision.analysis_allowed:
            exclusions["licence_not_allowed"] += 1
            continue

        source_article = article or NormalisedArticle(
            title=metadata.title,
            abstract=abstract,
            sections=(),
            licence_texts=(),
        )
        sections = article_to_sections(
            source_article,
            max_full_text_tokens=full_text_cap,
            max_abstract_tokens=abstract_cap,
        )
        if not sections:
            exclusions["no_text"] += 1
            continue

        paper_tokens = sum(section.est_tokens for section in sections)
        if total_tokens + paper_tokens > target_tokens and total_tokens > 0:
            exclusions["budget"] += len(unique) - position
            stopped_at_budget = True
            break

        paper_id = paper_id_for(metadata)
        for section in sections:
            record_counter += 1
            records_out.append(
                {
                    "record_id": f"rec-{record_counter:06d}",
                    "paper_id": paper_id,
                    "source": metadata.source,
                    "pmid": metadata.pmid,
                    "pmcid": metadata.pmcid,
                    "doi": metadata.doi,
                    "title": metadata.title or source_article.title,
                    "first_authors": list(metadata.first_authors),
                    "journal": metadata.journal,
                    "year": metadata.year,
                    "licence": decision.canonical or "UNKNOWN",
                    "licence_family": decision.family,
                    "committed_content_allowed": decision.committed_allowed,
                    "has_full_text": article is not None,
                    "section": section.section,
                    "n_chars": len(section.text),
                    "est_tokens": section.est_tokens,
                    "sha256": sha256_text(section.text),
                    "url": metadata.url,
                    "fetched_at": timestamp,
                    "text": section.text,
                }
            )
        total_tokens += paper_tokens

    if not stopped_at_budget and total_tokens >= target_tokens:
        stopped_at_budget = True

    manifest = build_manifest(
        records_out,
        query=query,
        condition=condition,
        hits_total=hits_total,
        target_tokens=target_tokens,
        margin=TOKENIZER_SAFETY_MARGIN,
        generated_at=timestamp,
        exclusions=exclusions,
        seeded_papers=seeded_papers,
    )
    return FetchResult(
        records=tuple(records_out),
        manifest=manifest,
        hits_total=hits_total,
        candidates_seen=len(raw_records),
        pages_fetched=pages,
        exclusions=dict(sorted(exclusions.items())),
        stopped_at_budget=stopped_at_budget,
    )


def write_corpus_jsonl(path: str | Path, records: Sequence[Mapping[str, Any]]) -> Path:
    destination = Path(path)
    destination.parent.mkdir(parents=True, exist_ok=True)
    with destination.open("w", encoding="utf-8") as handle:
        for record in records:
            handle.write(json.dumps(record, ensure_ascii=False, sort_keys=True) + "\n")
    return destination


def fetch_and_write(
    *,
    query: str = BASE_QUERY,
    target_tokens: int = CORPUS_TARGET_TOKENS,
    corpus_path: str | Path = DEFAULT_CORPUS,
    manifest_path: str | Path = DEFAULT_MANIFEST,
    page_size: int = 1000,
    max_candidates: int = 2000,
    abstracts_only: bool = False,
    fetched_at: str | None = None,
    client: EuropePMCClient | None = None,
) -> FetchResult:
    """Fetch, then write the corpus JSONL and manifest. Returns the result."""

    owns_client = client is None
    active_client = client or EuropePMCClient()
    try:
        result = fetch_corpus(
            active_client,
            query=query,
            target_tokens=target_tokens,
            page_size=page_size,
            max_candidates=max_candidates,
            abstracts_only=abstracts_only,
            fetched_at=fetched_at,
        )
    finally:
        if owns_client:
            active_client.close()
    write_corpus_jsonl(corpus_path, result.records)
    write_manifest(manifest_path, result.manifest)
    return result
