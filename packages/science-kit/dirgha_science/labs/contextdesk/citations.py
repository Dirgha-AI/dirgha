"""The citation contract: identifiers must resolve and quotes must be verbatim.

This is enforced, not trusted. A failure is a validation error.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable

VALID_SECTIONS = {
    "title",
    "abstract",
    "introduction",
    "methods",
    "results",
    "discussion",
    "conclusion",
    "other",
}


class CitationError(ValueError):
    """Raised when an evidence item cannot be resolved to a verbatim corpus span."""


@dataclass(frozen=True)
class CorpusRecord:
    record_id: str
    paper_id: str
    licence: str
    section: str
    text: str


def load_corpus(path: str | Path) -> list[CorpusRecord]:
    """Load a JSONL corpus. Each line is one section-level record."""

    records: list[CorpusRecord] = []
    seen: set[tuple[str, str]] = set()
    with Path(path).open(encoding="utf-8") as handle:
        for line_number, line in enumerate(handle, start=1):
            if not line.strip():
                continue
            try:
                raw = json.loads(line)
            except json.JSONDecodeError as exc:
                raise CitationError(f"corpus line {line_number}: invalid JSON: {exc}") from exc
            missing = [
                key
                for key in ("record_id", "paper_id", "licence", "section", "text")
                if not isinstance(raw.get(key), str) or not raw.get(key)
            ]
            if missing:
                raise CitationError(
                    f"corpus line {line_number}: missing/non-string fields {missing}"
                )
            if raw["section"] not in VALID_SECTIONS:
                raise CitationError(
                    f"corpus line {line_number}: section {raw['section']!r} not in {sorted(VALID_SECTIONS)}"
                )
            key = (raw["paper_id"], raw["record_id"])
            if key in seen:
                raise CitationError(f"corpus line {line_number}: duplicate record {key}")
            seen.add(key)
            records.append(
                CorpusRecord(
                    record_id=raw["record_id"],
                    paper_id=raw["paper_id"],
                    licence=raw["licence"],
                    section=raw["section"],
                    text=raw["text"],
                )
            )
    if not records:
        raise CitationError(f"corpus {path} is empty")
    return records


def normalise_whitespace(text: str) -> str:
    """Collapse runs of whitespace so a quote can span a line break."""

    return " ".join(text.split())


def index_records(records: Iterable[CorpusRecord]) -> dict[tuple[str, str], CorpusRecord]:
    return {(record.paper_id, record.record_id): record for record in records}


def citation_errors(evidence_map: dict[str, Any], records: Iterable[CorpusRecord]) -> list[str]:
    """All citation-contract violations in an evidence map."""

    index = index_records(records)
    errors: list[str] = []
    for position, item in enumerate(evidence_map.get("evidence_items", [])):
        label = f"evidence_items[{position}] ({item.get('evidence_id', '?')})"
        key = (item.get("paper_id"), item.get("record_id"))
        record = index.get(key)
        if record is None:
            errors.append(
                f"{label}: unresolvable paper_id/record_id {key!r} "
                f"(known ids: {sorted(index)[:5]}{'...' if len(index) > 5 else ''})"
            )
            continue
        quote = item.get("quote", "")
        if not isinstance(quote, str) or not quote.strip():
            errors.append(f"{label}: quote is empty")
            continue
        if len(quote) > 300:
            errors.append(f"{label}: quote is {len(quote)} chars (max 300)")
        if normalise_whitespace(quote) not in normalise_whitespace(record.text):
            errors.append(
                f"{label}: quote is not a verbatim span of {key} after whitespace normalisation"
            )
        if item.get("section") != record.section:
            errors.append(
                f"{label}: section {item.get('section')!r} does not match corpus section "
                f"{record.section!r} for {key}"
            )
    return errors


def reference_errors(evidence_map: dict[str, Any]) -> list[str]:
    """Internal consistency: ids are unique and cross-references resolve."""

    errors: list[str] = []
    explanations = evidence_map.get("explanations", [])
    explanation_ids = [item.get("explanation_id") for item in explanations]
    if len(explanation_ids) != len(set(explanation_ids)):
        errors.append("explanations: explanation_id values are not unique")
    known_explanations = set(explanation_ids)

    evidence = evidence_map.get("evidence_items", [])
    evidence_ids = [item.get("evidence_id") for item in evidence]
    if len(evidence_ids) != len(set(evidence_ids)):
        errors.append("evidence_items: evidence_id values are not unique")
    known_evidence = set(evidence_ids)

    for position, item in enumerate(evidence):
        if item.get("explanation_id") not in known_explanations:
            errors.append(
                f"evidence_items[{position}]: explanation_id "
                f"{item.get('explanation_id')!r} does not resolve"
            )
    for position, conflict in enumerate(evidence_map.get("cross_document_conflicts", [])):
        for side in ("side_a", "side_b"):
            for evidence_id in conflict.get(side, []):
                if evidence_id not in known_evidence:
                    errors.append(
                        f"cross_document_conflicts[{position}].{side}: "
                        f"{evidence_id!r} is not an evidence_id"
                    )
    return errors


def validate_citations(evidence_map: dict[str, Any], records: Iterable[CorpusRecord]) -> None:
    """Raise `CitationError` listing every contract violation."""

    errors = citation_errors(evidence_map, records) + reference_errors(evidence_map)
    if errors:
        raise CitationError("citation contract failed:\n- " + "\n- ".join(errors))
