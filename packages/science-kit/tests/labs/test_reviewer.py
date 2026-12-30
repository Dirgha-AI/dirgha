"""Independent reviewer: no self-approval, deterministic findings, critic merge."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from dirgha_science.labs.contextdesk.citations import CorpusRecord, load_corpus
from dirgha_science.labs.reviewer import (
    Finding,
    IndependenceError,
    review_evidence_map,
)

REPO_ROOT = Path(__file__).resolve().parent
EXAMPLE = REPO_ROOT / "fixtures" / "responses" / "evidence-map.example.json"
CORPUS = REPO_ROOT / "fixtures" / "corpus" / "synthetic-records.jsonl"

PRODUCER = "producer-run-1"
REVIEWER = "reviewer-run-1"


def load_example() -> dict:
    return json.loads(EXAMPLE.read_text(encoding="utf-8"))


def records() -> list[CorpusRecord]:
    return load_corpus(CORPUS)


def review(evidence_map: dict, **kwargs):
    kwargs.setdefault("producer_run_id", PRODUCER)
    kwargs.setdefault("reviewer_run_id", REVIEWER)
    return review_evidence_map(evidence_map, records(), **kwargs)


def test_self_review_raises_and_critic_is_not_called() -> None:
    calls: list[object] = []

    def critic(evidence_map, corpus_records):  # pragma: no cover - must not run
        calls.append(evidence_map)
        return [Finding("minor", None, "should never be reached")]

    with pytest.raises(IndependenceError, match="self-review"):
        review_evidence_map(
            load_example(),
            records(),
            producer_run_id="run-1",
            reviewer_run_id="run-1",
            critic=critic,
        )
    assert calls == []


def test_clean_fixture_map_approves_without_critic() -> None:
    outcome = review(load_example())
    assert outcome.producer_run_id == PRODUCER
    assert outcome.reviewer_run_id == REVIEWER
    assert outcome.verdict == "approve"
    assert outcome.approved
    assert outcome.findings == ()
    assert outcome.to_dict()["verdict"] == "approve"
    assert outcome.to_dict()["findings"] == []


def test_tampered_quote_is_critical_and_requests_changes() -> None:
    instance = load_example()
    instance["evidence_items"][0]["quote"] = instance["evidence_items"][0][
        "quote"
    ].replace("small but statistically significant", "large and clearly significant")

    outcome = review(instance)

    assert outcome.verdict == "request_changes"
    critical = [f for f in outcome.findings if f.severity == "critical"]
    assert [f.evidence_id for f in critical] == ["ev-1"]
    assert "dropped" in critical[0].message


def test_unresolved_reference_is_critical() -> None:
    instance = load_example()
    instance["evidence_items"][0]["explanation_id"] = "exp-missing"

    outcome = review(instance)

    assert outcome.verdict == "request_changes"
    critical = [f for f in outcome.findings if f.severity == "critical"]
    assert critical
    assert any(f.evidence_id == "ev-1" for f in critical)
    assert any("unresolved after verification" in f.message for f in critical)


def test_conflict_referencing_missing_evidence_is_major() -> None:
    instance = load_example()
    instance["cross_document_conflicts"][0]["side_a"].append("ev-missing")

    outcome = review(instance)

    assert outcome.verdict == "request_changes"
    majors = [f for f in outcome.findings if f.severity == "major"]
    assert [f.evidence_id for f in majors] == ["ev-missing"]
    assert "conf-1" in majors[0].message
    # Nothing else is wrong with the map, so the major is the only finding.
    assert outcome.findings == tuple(majors)


def test_corrected_edge_drift_is_minor_and_still_approves() -> None:
    instance = load_example()
    instance["evidence_items"][1]["quote"] = f"Result: {instance['evidence_items'][1]['quote']}"

    outcome = review(instance)

    assert outcome.verdict == "approve"
    assert [(f.severity, f.evidence_id) for f in outcome.findings] == [("minor", "ev-2")]


def test_critic_findings_are_merged_and_major_blocks() -> None:
    seen: dict[str, object] = {}

    def critic(evidence_map, corpus_records):
        seen["evidence_map"] = evidence_map
        seen["records"] = corpus_records
        return [
            Finding("minor", "ev-1", "quote is longer than the claim needs"),
            Finding("major", None, "synthesis overstates the vitamin D result"),
        ]

    instance = load_example()
    outcome = review(instance, critic=critic)

    assert seen["evidence_map"] == instance
    assert seen["records"] == records()
    assert outcome.verdict == "request_changes"
    assert [f.message for f in outcome.findings] == [
        "quote is longer than the claim needs",
        "synthesis overstates the vitamin D result",
    ]
    assert [f.severity for f in outcome.blocking_findings] == ["major"]


def test_critic_minor_only_still_approves() -> None:
    def critic(evidence_map):
        return [Finding("minor", None, "consider a shorter summary")]

    outcome = review(load_example(), critic=critic)

    assert outcome.verdict == "approve"
    assert [(f.severity, f.message) for f in outcome.findings] == [
        ("minor", "consider a shorter summary")
    ]


def test_critic_returning_none_adds_no_findings() -> None:
    outcome = review(load_example(), critic=lambda evidence_map, corpus_records: None)
    assert outcome.verdict == "approve"
    assert outcome.findings == ()


def test_finding_rejects_unknown_severity() -> None:
    with pytest.raises(ValueError, match="severity"):
        Finding("blocker", None, "not a real severity")
