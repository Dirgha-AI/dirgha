"""The citation contract: unresolvable IDs and non-verbatim quotes both fail."""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from dirgha_science.labs.contextdesk.citations import (
    CitationError,
    citation_errors,
    load_corpus,
    normalise_whitespace,
    reference_errors,
    validate_citations,
)

REPO_ROOT = Path(__file__).resolve().parent
EXAMPLE = REPO_ROOT / "fixtures" / "responses" / "evidence-map.example.json"
CORPUS = REPO_ROOT / "fixtures" / "corpus" / "synthetic-records.jsonl"


def load_example() -> dict:
    return json.loads(EXAMPLE.read_text(encoding="utf-8"))


def test_corpus_loads_and_has_expected_shape() -> None:
    records = load_corpus(CORPUS)
    assert 12 <= len(records) <= 20
    keys = {(record.paper_id, record.record_id) for record in records}
    assert len(keys) == len(records)


def test_example_passes_the_citation_contract() -> None:
    validate_citations(load_example(), load_corpus(CORPUS))


def test_unresolvable_record_id_fails() -> None:
    instance = load_example()
    instance["evidence_items"][0]["record_id"] = "rec-9999"
    errors = citation_errors(instance, load_corpus(CORPUS))
    assert any("unresolvable" in error for error in errors)
    with pytest.raises(CitationError):
        validate_citations(instance, load_corpus(CORPUS))


def test_unresolvable_paper_id_fails() -> None:
    instance = load_example()
    instance["evidence_items"][0]["paper_id"] = "SYN-PAPER-999"
    with pytest.raises(CitationError):
        validate_citations(instance, load_corpus(CORPUS))


def test_non_verbatim_quote_fails() -> None:
    instance = load_example()
    instance["evidence_items"][0]["quote"] = instance["evidence_items"][0]["quote"].replace(
        "small but statistically significant", "large and clearly significant"
    )
    errors = citation_errors(instance, load_corpus(CORPUS))
    assert any("not a verbatim span" in error for error in errors)
    with pytest.raises(CitationError):
        validate_citations(instance, load_corpus(CORPUS))


def test_quote_with_different_whitespace_passes() -> None:
    instance = load_example()
    quote = instance["evidence_items"][0]["quote"]
    instance["evidence_items"][0]["quote"] = quote.replace(" ", "\n  ", 2)
    records = load_corpus(CORPUS)
    assert citation_errors(instance, records) == []


def test_section_mismatch_fails() -> None:
    instance = load_example()
    instance["evidence_items"][0]["section"] = "discussion"
    errors = citation_errors(instance, load_corpus(CORPUS))
    assert any("does not match corpus section" in error for error in errors)


def test_duplicate_evidence_id_fails_reference_check() -> None:
    instance = load_example()
    instance["evidence_items"][1]["evidence_id"] = instance["evidence_items"][0]["evidence_id"]
    errors = reference_errors(instance)
    assert any("not unique" in error for error in errors)


def test_conflict_side_must_reference_evidence() -> None:
    instance = load_example()
    instance["cross_document_conflicts"][0]["side_a"] = ["ev-missing"]
    errors = reference_errors(instance)
    assert any("is not an evidence_id" in error for error in errors)


def test_whitespace_normalisation() -> None:
    assert normalise_whitespace("a\n  b\t c") == "a b c"
