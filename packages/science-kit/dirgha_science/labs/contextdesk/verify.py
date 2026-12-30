"""Deterministic citation verifier: resolve every citation, check every quote.

The model's evidence map is never accepted on trust. Every evidence item is
resolved to a corpus record by ``(paper_id, record_id)`` and its quote must be a
verbatim span of that record after whitespace normalisation.

Three outcomes are possible, in this order:

* ``kept``      - the quote is verbatim, the section matches, the length is legal.
* ``corrected`` - the quote only drifted at its edges: the longest verbatim span
                  (at least ``min_correction_chars`` long) is kept instead; a
                  wrong section is set to the record's section.
* ``dropped``   - the quote cannot be made verbatim without inventing text, the
                  record cannot be resolved, or the quote is empty.

Nothing unverified survives: the returned map is re-checked with the citation
contract before it is returned. The report records why each item was kept,
corrected or dropped, so a run can prove what happened.
"""

from __future__ import annotations

import argparse
import copy
import json
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable

from .citations import (
    CorpusRecord,
    citation_errors,
    index_records,
    load_corpus,
    normalise_whitespace,
    reference_errors,
)

MAX_QUOTE_CHARS = 300
MIN_CORRECTION_CHARS = 60
MIN_CORRECTION_RATIO = 0.8

Fetcher = Callable[[str, str], CorpusRecord | None]


@dataclass(frozen=True)
class ItemVerdict:
    evidence_id: str
    paper_id: str
    record_id: str
    action: str
    reason: str
    original_chars: int
    final_chars: int

    def to_dict(self) -> dict[str, Any]:
        return {
            "evidence_id": self.evidence_id,
            "paper_id": self.paper_id,
            "record_id": self.record_id,
            "action": self.action,
            "reason": self.reason,
            "original_chars": self.original_chars,
            "final_chars": self.final_chars,
        }


@dataclass(frozen=True)
class VerifyReport:
    verdicts: tuple[ItemVerdict, ...]
    conflicts_pruned: int
    unresolved_after: int

    @property
    def kept(self) -> int:
        return sum(1 for verdict in self.verdicts if verdict.action == "kept")

    @property
    def corrected(self) -> int:
        return sum(1 for verdict in self.verdicts if verdict.action == "corrected")

    @property
    def dropped(self) -> int:
        return sum(1 for verdict in self.verdicts if verdict.action == "dropped")

    @property
    def passed(self) -> bool:
        return self.unresolved_after == 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "evidence_items_in": len(self.verdicts),
            "kept": self.kept,
            "corrected": self.corrected,
            "dropped": self.dropped,
            "conflicts_pruned": self.conflicts_pruned,
            "unresolved_after": self.unresolved_after,
            "passed": self.passed,
            "verdicts": [verdict.to_dict() for verdict in self.verdicts],
        }


def longest_verbatim_span(
    quote: str,
    record_text: str,
    *,
    min_chars: int = MIN_CORRECTION_CHARS,
    max_chars: int = MAX_QUOTE_CHARS,
) -> str | None:
    """Longest word-boundary span of ``quote`` that is verbatim in ``record_text``.

    Trimming only the edges is deliberate: a changed word in the middle is not a
    formatting drift, it is a different claim, so it must be dropped, not
    silently rewritten.
    """

    target = normalise_whitespace(record_text)
    words = quote.split()
    best: str | None = None
    for start in range(len(words)):
        for end in range(len(words), start, -1):
            candidate = " ".join(words[start:end])
            if len(candidate) < min_chars:
                break
            if len(candidate) > max_chars:
                continue
            if best is not None and len(candidate) <= len(best):
                break
            if normalise_whitespace(candidate) in target:
                best = candidate
                break
    return best


def _resolve(
    key: tuple[str, str],
    index: dict[tuple[str, str], CorpusRecord],
    fetcher: Fetcher | None,
) -> CorpusRecord | None:
    record = index.get(key)
    if record is None and fetcher is not None:
        record = fetcher(*key)
        if record is not None:
            index[key] = record
    return record


def _verify_item(
    item: Any,
    index: dict[tuple[str, str], CorpusRecord],
    fetcher: Fetcher | None,
    min_correction_chars: int,
    min_correction_ratio: float,
) -> tuple[dict[str, Any] | None, ItemVerdict]:
    if not isinstance(item, dict):
        return None, ItemVerdict("?", "?", "?", "dropped", "item is not an object", 0, 0)
    evidence_id = str(item.get("evidence_id", "?"))
    paper_id = str(item.get("paper_id", ""))
    record_id = str(item.get("record_id", ""))
    quote = item.get("quote")
    original_chars = len(quote) if isinstance(quote, str) else 0
    if not isinstance(quote, str) or not quote.strip():
        return None, ItemVerdict(
            evidence_id, paper_id, record_id, "dropped", "quote is empty", original_chars, 0
        )

    record = _resolve((paper_id, record_id), index, fetcher)
    if record is None:
        return None, ItemVerdict(
            evidence_id,
            paper_id,
            record_id,
            "dropped",
            "paper_id/record_id does not resolve",
            original_chars,
            0,
        )

    fixed = copy.deepcopy(item)
    reason_parts: list[str] = []
    if fixed.get("section") != record.section:
        reason_parts.append(f"section {fixed.get('section')!r} -> {record.section!r}")
        fixed["section"] = record.section

    verbatim = normalise_whitespace(quote) in normalise_whitespace(record.text)
    if verbatim and len(quote) <= MAX_QUOTE_CHARS:
        action = "kept"
        reason = "quote is verbatim" + ("; " + "; ".join(reason_parts) if reason_parts else "")
        if reason_parts:
            action = "corrected"
        return fixed, ItemVerdict(
            evidence_id, paper_id, record_id, action, reason, original_chars, len(quote)
        )

    span = longest_verbatim_span(
        quote, record.text, min_chars=min_correction_chars, max_chars=MAX_QUOTE_CHARS
    )
    needed = min(len(normalise_whitespace(quote)), MAX_QUOTE_CHARS) * min_correction_ratio
    if span is None or len(span) < needed:
        reason = "quote is not a verbatim span and no safe correction exists"
        if len(quote) > MAX_QUOTE_CHARS:
            reason = f"quote is {len(quote)} chars (max {MAX_QUOTE_CHARS}) and no shorter verbatim span exists"
        elif span is not None:
            reason = (
                "quote is not a verbatim span; the longest verbatim span "
                f"({len(span)} chars) is too short to preserve the claim"
            )
        return None, ItemVerdict(
            evidence_id, paper_id, record_id, "dropped", reason, original_chars, 0
        )

    fixed["quote"] = span
    reason_parts.append(
        f"quote {original_chars} -> {len(span)} chars (longest verbatim span)"
    )
    return fixed, ItemVerdict(
        evidence_id,
        paper_id,
        record_id,
        "corrected",
        "; ".join(reason_parts),
        original_chars,
        len(span),
    )


def _prune_conflicts(evidence_map: dict[str, Any], kept_ids: set[str]) -> int:
    pruned = 0
    kept_conflicts: list[dict[str, Any]] = []
    for conflict in evidence_map.get("cross_document_conflicts", []):
        if not isinstance(conflict, dict):
            continue
        before = 0
        after = 0
        for side in ("side_a", "side_b"):
            values = [value for value in conflict.get(side, []) if isinstance(value, str)]
            kept = [value for value in values if value in kept_ids]
            before += len(values)
            after += len(kept)
            conflict[side] = kept
        pruned += before - after
        if conflict["side_a"] or conflict["side_b"]:
            kept_conflicts.append(conflict)
    evidence_map["cross_document_conflicts"] = kept_conflicts
    return pruned


def verify_evidence_map(
    evidence_map: dict[str, Any],
    records: Iterable[CorpusRecord],
    *,
    fetcher: Fetcher | None = None,
    min_correction_chars: int = MIN_CORRECTION_CHARS,
    min_correction_ratio: float = MIN_CORRECTION_RATIO,
) -> tuple[dict[str, Any], VerifyReport]:
    """Return a citation-clean copy of the map and a per-item report."""

    if not 0 < min_correction_ratio <= 1:
        raise ValueError("min_correction_ratio must be in (0, 1]")
    index = index_records(records)
    verified = copy.deepcopy(evidence_map)
    kept_items: list[dict[str, Any]] = []
    verdicts: list[ItemVerdict] = []
    for item in evidence_map.get("evidence_items", []):
        fixed, verdict = _verify_item(
            item, index, fetcher, min_correction_chars, min_correction_ratio
        )
        verdicts.append(verdict)
        if fixed is not None:
            kept_items.append(fixed)
    verified["evidence_items"] = kept_items
    kept_ids = {str(item.get("evidence_id")) for item in kept_items}
    conflicts_pruned = _prune_conflicts(verified, kept_ids)

    unresolved = citation_errors(verified, index.values()) + reference_errors(verified)
    return verified, VerifyReport(
        verdicts=tuple(verdicts),
        conflicts_pruned=conflicts_pruned,
        unresolved_after=len(unresolved),
    )


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="contextdesk.verify",
        description="Resolve every citation and check every quote; keep, correct or drop.",
    )
    parser.add_argument("--map", type=Path, required=True, help="evidence map JSON")
    parser.add_argument("--corpus", type=Path, required=True, help="corpus JSONL")
    parser.add_argument("--out", type=Path, default=None, help="write the verified map here")
    parser.add_argument("--report", type=Path, default=None, help="write the JSON report here")
    parser.add_argument("--min-correction-chars", type=int, default=MIN_CORRECTION_CHARS)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    evidence_map = json.loads(args.map.read_text(encoding="utf-8"))
    records = load_corpus(args.corpus)
    verified, report = verify_evidence_map(
        evidence_map, records, min_correction_chars=args.min_correction_chars
    )
    if args.out is not None:
        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(json.dumps(verified, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    if args.report is not None:
        args.report.parent.mkdir(parents=True, exist_ok=True)
        args.report.write_text(json.dumps(report.to_dict(), indent=2, sort_keys=True) + "\n", encoding="utf-8")
    print(
        f"{'PASS' if report.passed else 'FAIL'} verify: {len(report.verdicts)} items, "
        f"kept={report.kept} corrected={report.corrected} dropped={report.dropped}, "
        f"conflicts_pruned={report.conflicts_pruned}, unresolved={report.unresolved_after}"
    )
    return 0 if report.passed else 1


if __name__ == "__main__":
    sys.exit(main())
