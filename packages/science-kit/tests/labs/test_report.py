"""The verifier-gated evidence report: clean maps render, tampered maps refuse."""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from dirgha_science.labs.contextdesk.citations import CorpusRecord, load_corpus
from dirgha_science.labs.report import ReportRefused, render_report

REPO_ROOT = Path(__file__).resolve().parent
EXAMPLE = REPO_ROOT / "fixtures" / "responses" / "evidence-map.example.json"
CORPUS = REPO_ROOT / "fixtures" / "corpus" / "synthetic-records.jsonl"

SECTION_HEADINGS = (
    "## Summary",
    "## Findings",
    "## Conflicts",
    "## Gaps",
    "## Clinician questions",
)


def load_example() -> dict:
    return json.loads(EXAMPLE.read_text(encoding="utf-8"))


def records() -> list[CorpusRecord]:
    return load_corpus(CORPUS)


def section(markdown: str, heading: str, next_heading: str | None = None) -> str:
    start = markdown.index(heading)
    if next_heading is None:
        return markdown[start:]
    return markdown[start : markdown.index(next_heading, start + len(heading))]


def test_fixture_map_renders_with_citations_and_all_sections() -> None:
    instance = load_example()
    before = copy.deepcopy(instance)

    markdown = render_report(instance, records(), title="Evidence report")

    assert instance == before  # rendering/verifying never mutates the caller's map
    assert markdown.startswith("# Evidence report\n")
    positions = [markdown.index(heading) for heading in SECTION_HEADINGS]
    assert positions == sorted(positions)

    summary = section(markdown, "## Summary", "## Findings")
    assert instance["case_summary"]["one_liner"] in summary
    for abnormality in instance["case_summary"]["key_abnormalities"]:
        assert abnormality in summary

    findings = section(markdown, "## Findings", "## Conflicts")
    for explanation in instance["explanations"]:
        assert explanation["label"] in findings
        assert explanation["explanation_id"] in findings
        assert explanation["rationale"] in findings
    for item in instance["evidence_items"]:
        assert item["evidence_id"] in findings
        assert f"> {item['quote']}" in findings
        assert f"[{item['paper_id']}/{item['record_id']}]" in findings
        assert item["claim_supported"] in findings

    conflicts = section(markdown, "## Conflicts", "## Gaps")
    for conflict in instance["cross_document_conflicts"]:
        assert conflict["topic"] in conflicts
        assert conflict["conflict_id"] in conflicts
        assert conflict["why_it_matters"] in conflicts
        for evidence_id in conflict["side_a"] + conflict["side_b"]:
            assert evidence_id in conflicts

    gaps = section(markdown, "## Gaps", "## Clinician questions")
    for gap in instance["gaps"]:
        assert gap["description"] in gaps
        assert gap["could_be_resolved_by"] in gaps

    questions = section(markdown, "## Clinician questions")
    for question in instance["clinician_questions"]:
        assert question["question"] in questions
        assert question["why_it_matters"] in questions
        assert question["what_would_change"] in questions

    # Deterministic: identical inputs (fresh loads) render byte-identically.
    assert markdown == render_report(load_example(), records(), title="Evidence report")


def test_tampered_quote_is_refused_with_counts_and_no_quote_leak() -> None:
    instance = load_example()
    tampered = instance["evidence_items"][0]["quote"].replace(
        "small but statistically significant", "large and clearly significant"
    )
    instance["evidence_items"][0]["quote"] = tampered

    with pytest.raises(ReportRefused) as excinfo:
        render_report(instance, records(), title="Evidence report")

    refused = excinfo.value
    assert refused.dropped == 1
    assert refused.counts["dropped"] == 1
    assert refused.counts["evidence_items_in"] == len(load_example()["evidence_items"])
    assert refused.counts["kept"] == len(load_example()["evidence_items"]) - 1
    assert refused.counts["conflicts_pruned"] >= 1
    assert refused.dropped_ids == ("ev-1",)
    assert "dropped=1" in str(refused)
    assert "ev-1" in str(refused)
    # Refused items are listed by id only: the unverified quote never leaks.
    assert "large and clearly significant" not in str(refused)
    assert tampered not in str(refused)


def test_edge_drift_correction_is_also_refused() -> None:
    # The verifier could salvage this to a verbatim span, but this renderer is
    # fail-closed: it renders only maps that verify unchanged.
    instance = load_example()
    instance["evidence_items"][1]["quote"] = f"Result: {instance['evidence_items'][1]['quote']}"

    with pytest.raises(ReportRefused) as excinfo:
        render_report(instance, records(), title="Evidence report")

    assert excinfo.value.corrected == 1
    assert excinfo.value.corrected_ids == ("ev-2",)
    assert excinfo.value.counts["corrected"] == 1


def test_empty_conflicts_section_is_handled() -> None:
    instance = load_example()
    instance["cross_document_conflicts"] = []

    markdown = render_report(instance, records(), title="Evidence report")

    conflicts = section(markdown, "## Conflicts", "## Gaps")
    assert "No cross-document conflicts" in conflicts
    assert "## Gaps" in markdown  # following sections still render after the empty one
    assert "No gaps recorded" not in section(markdown, "## Gaps", "## Clinician questions")


def test_summary_falls_back_to_explanations_count_without_case_summary() -> None:
    instance = load_example()
    del instance["case_summary"]

    markdown = render_report(instance, records(), title="Evidence report")

    summary = section(markdown, "## Summary", "## Findings")
    assert f"{len(instance['explanations'])} explanations" in summary
    assert instance["explanations"][0]["label"] in section(markdown, "## Findings", "## Conflicts")
