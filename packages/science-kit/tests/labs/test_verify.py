"""The deterministic verifier: verbatim kept, edge drift corrected, invention dropped."""

from __future__ import annotations

import copy
import json
from pathlib import Path

from dirgha_science.labs.contextdesk.citations import CorpusRecord, load_corpus, validate_citations
from dirgha_science.labs.contextdesk.verify import verify_evidence_map

REPO_ROOT = Path(__file__).resolve().parent
EXAMPLE = REPO_ROOT / "fixtures" / "responses" / "evidence-map.example.json"
CORPUS = REPO_ROOT / "fixtures" / "corpus" / "synthetic-records.jsonl"


def load_example() -> dict:
    return json.loads(EXAMPLE.read_text(encoding="utf-8"))


def records() -> list[CorpusRecord]:
    return load_corpus(CORPUS)


def verdict(report, evidence_id: str):
    return next(v for v in report.verdicts if v.evidence_id == evidence_id)


def test_clean_example_is_fully_kept_and_validates() -> None:
    verified, report = verify_evidence_map(load_example(), records())
    assert report.passed
    assert report.dropped == 0
    assert report.corrected == 0
    assert len(verified["evidence_items"]) == len(load_example()["evidence_items"])
    validate_citations(verified, records())


def test_middle_word_change_is_dropped_not_rewritten() -> None:
    instance = load_example()
    instance["evidence_items"][0]["quote"] = instance["evidence_items"][0]["quote"].replace(
        "small but statistically significant", "large and clearly significant"
    )
    verified, report = verify_evidence_map(instance, records())
    assert verdict(report, "ev-1").action == "dropped"
    assert all(item["evidence_id"] != "ev-1" for item in verified["evidence_items"])
    # conf-1 side_a referenced only ev-1; it is pruned, side_b survives.
    conflict = next(c for c in verified["cross_document_conflicts"] if c["conflict_id"] == "conf-1")
    assert conflict["side_a"] == []
    assert report.conflicts_pruned >= 1
    validate_citations(verified, records())


def test_edge_drift_is_corrected_to_the_verbatim_span() -> None:
    instance = load_example()
    original = instance["evidence_items"][1]["quote"]
    instance["evidence_items"][1]["quote"] = f"Result: {original}"
    verified, report = verify_evidence_map(instance, records())
    item = next(i for i in verified["evidence_items"] if i["evidence_id"] == "ev-2")
    assert verdict(report, "ev-2").action == "corrected"
    assert item["quote"] == original
    validate_citations(verified, records())


def test_unresolvable_record_is_dropped() -> None:
    instance = load_example()
    instance["evidence_items"][2]["record_id"] = "rec-9999"
    verified, report = verify_evidence_map(instance, records())
    assert verdict(report, "ev-3").action == "dropped"
    assert "does not resolve" in verdict(report, "ev-3").reason
    validate_citations(verified, records())


def test_section_mismatch_is_corrected() -> None:
    instance = load_example()
    instance["evidence_items"][0]["section"] = "discussion"
    verified, report = verify_evidence_map(instance, records())
    assert verdict(report, "ev-1").action == "corrected"
    assert verified["evidence_items"][0]["section"] == "results"
    validate_citations(verified, records())


def test_fetcher_can_resolve_a_record_outside_the_loaded_index() -> None:
    instance = load_example()
    extra = copy.deepcopy(instance["evidence_items"][0])
    extra.update(
        evidence_id="ev-extra",
        paper_id="EXT-1",
        record_id="rec-ext-1",
        section="results",
        quote="An external record that the verifier fetches by id and checks verbatim.",
    )
    instance["evidence_items"].append(extra)

    def fetcher(paper_id: str, record_id: str) -> CorpusRecord | None:
        if (paper_id, record_id) == ("EXT-1", "rec-ext-1"):
            return CorpusRecord(
                record_id=record_id,
                paper_id=paper_id,
                licence="CC-BY",
                section="results",
                text="An external record that the verifier fetches by id and checks verbatim.",
            )
        return None

    verified, report = verify_evidence_map(instance, records(), fetcher=fetcher)
    assert verdict(report, "ev-extra").action == "kept"
    validate_citations(verified, records() + [fetcher("EXT-1", "rec-ext-1")])


def test_mostly_invented_quote_with_a_small_fragment_is_dropped() -> None:
    instance = load_example()
    instance["evidence_items"][0]["quote"] = (
        "The vitamin D group showed a benefit and every clinician agreed the "
        "treatment should now be adopted for all patients everywhere today."
    )
    _, report = verify_evidence_map(instance, records())
    assert verdict(report, "ev-1").action == "dropped"
