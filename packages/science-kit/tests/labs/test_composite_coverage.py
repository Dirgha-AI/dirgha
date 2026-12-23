"""Composite dossier vs replay-fixture coverage (E3, 2026-12-13).

Field-by-field gap test: what ``fixtures/dossier/composite-001.json``
plants (D1-D7 in ``fixtures/planted-conflicts.json``) against what the
replay fixture ``fixtures/responses/evidence-map.example.json`` actually
surfaces, integrates downstream, or misses.

Coverage rubric (applied uniformly in the table below):

- ``absent``: the D id is not in ``dossier_conflicts``, or fewer than
  both readings / all planted documents are named there.
- ``partial``: the id names both readings (variant-aware, see
  ``VALUE_VARIANTS``) and every planted document in
  ``dossier_conflicts``, but fails the full-integration bar below.
- ``surfaced``: partial criteria, plus at least one linked evidence
  item attached to a named explanation, plus follow-through in at
  least two of ``case_summary`` / ``gaps`` / ``clinician_questions`` /
  ``research_plan`` / ``model_synthesis_claims`` (verified by probes).

Every planted D id must either be present in the example map or be
listed in ``EXPECTED_MISSING_IDS`` with a reason. Today that list is
empty at id level (7/7 ids are present); the real gaps are at
integration level and are enforced per-D in ``COVERAGE_TABLE``
(``missing`` probes assert the documented absence, so fixing the
example fails here until this table is updated). One known-incorrect
claim in the example (gap-2 wording) is characterized explicitly in
``test_known_incorrect_gap2_and_missing_amlodipine_documented``.

Citations are checked with the existing validator
(``contextdesk.citations.validate_citations``) against
``fixtures/corpus/synthetic-records.jsonl``; safety literals with
``contextdesk.schemas.validate_safety_literals``. Test-only: no
``src/`` behaviour is changed by this file.
"""

from __future__ import annotations

import json

import pytest

from dirgha_science.labs.contextdesk.citations import (
    citation_errors,
    load_corpus,
    validate_citations,
)
from dirgha_science.labs.contextdesk.config import (
    COMPOSITE_DOSSIER,
    EXAMPLE_RESPONSE,
    FIXTURES_DIR,
    PLANTED_CONFLICTS,
    SYNTHETIC_CORPUS,
)
from dirgha_science.labs.contextdesk.dossier import load_dossier, validate_dossier
from dirgha_science.labs.contextdesk.schemas import EXPECTED_SAFETY_LITERALS, validate_safety_literals

# D ids absent from the example map at id level, each with a reason.
# Empty as of 2026-12-13: all of D1-D7 appear in dossier_conflicts.
EXPECTED_MISSING_IDS: dict[str, str] = {}

# Planted expected_values that the example phrases differently.
# D6 only: planted "collected day -14" / "resulted day -16" vs example
# "collection day -14" / "result day -16" (same readings, other words).
VALUE_VARIANTS: dict[str, tuple[str, ...]] = {
    "collected day -14": ("collected day -14", "collection day -14"),
    "resulted day -16": ("resulted day -16", "result day -16"),
}

# Follow-through sections that count toward the "surfaced" bar.
FOLLOW_THROUGH_SECTIONS = {
    "case_summary",
    "gaps",
    "clinician_questions",
    "research_plan",
    "model_synthesis_claims",
}

# Per-D coverage table. `evidence_ids`/`explanation_id` are the direct
# literature linkage (D1's ev-1..ev-3 are the tangential L1 vitamin-D
# items attached to exp-1, not D1-direct, so they are not counted).
# `follow_through` probes must be present; `missing` probes must stay
# absent until the example is fixed and this table is updated.
COVERAGE_TABLE: dict[str, dict] = {
    "D1": {
        "status": "partial",
        "evidence_ids": ("ev-6",),
        "explanation_id": "exp-1",
        "follow_through": (("case_summary", "HbA1c 9.4%"),),
        "missing": (
            ("no gap asks for a repeat/confirmatory glycemic check", "gaps", "HbA1c"),
            (
                "no clinician question reconciles HbA1c vs fasting glucose",
                "clinician_questions",
                "HbA1c",
            ),
        ),
    },
    "D2": {
        "status": "surfaced",
        "evidence_ids": ("ev-4",),
        "explanation_id": "exp-2",
        "follow_through": (
            ("case_summary", "creatinine 2.6 mg/dL"),
            ("gaps", "creatinine"),
            ("clinician_questions", "creatinine"),
            ("research_plan", "renal"),
            ("model_synthesis_claims", "renal"),
        ),
        "missing": (),
    },
    "D3": {
        "status": "partial",
        "evidence_ids": (),
        "explanation_id": None,
        "follow_through": (
            ("case_summary.data_quality_issues", "medication list not reconciled"),
            ("gaps", "medication"),
            ("clinician_questions", "metformin"),
            ("research_plan", "medication"),
        ),
        "missing": (
            ("no explanation covers medication reconciliation", "explanations", "metformin"),
            (
                "no evidence item covers metformin (rec-0004/rec-0005 unused)",
                "evidence_items",
                "metformin",
            ),
        ),
    },
    "D4": {
        "status": "surfaced",
        "evidence_ids": ("ev-5",),
        "explanation_id": "exp-3",
        "follow_through": (
            ("case_summary", "118 kg"),
            ("gaps", "weight"),
            ("clinician_questions", "weight"),
            ("model_synthesis_claims", "weight"),
        ),
        "missing": (
            (
                "no research-plan task for a same-scale re-weigh",
                "research_plan",
                "weight",
            ),
            (
                "weight-scale issue absent from data_quality_issues",
                "case_summary.data_quality_issues",
                "weight",
            ),
        ),
    },
    "D5": {
        "status": "partial",
        "evidence_ids": (),
        "explanation_id": None,
        "follow_through": (
            ("case_summary.data_quality_issues", "family history"),
            ("gaps", "family"),
        ),
        "missing": (
            ("no explanation covers family history", "explanations", "family"),
            (
                "no evidence item covers family history (rec-0016 unused)",
                "evidence_items",
                "family",
            ),
            (
                "no clinician question asks family history directly",
                "clinician_questions[].question",
                "family",
            ),
            ("no research-plan task for family history", "research_plan", "family"),
        ),
    },
    "D6": {
        "status": "partial",
        "evidence_ids": (),
        "explanation_id": None,
        "follow_through": (
            ("case_summary.data_quality_issues", "lab result date"),
            ("research_plan", "lab date"),
        ),
        "missing": (
            ("no explanation covers the lab-date inversion", "explanations", "collection"),
            ("no gap for reconciling lab dates", "gaps", "date"),
            (
                "no clinician question about collection/result dates",
                "clinician_questions",
                "collection",
            ),
            ("no evidence item cites the -14/-16 dates", "evidence_items", "-14"),
        ),
    },
    "D7": {
        "status": "partial",
        "evidence_ids": (),
        "explanation_id": None,
        "follow_through": (
            ("case_summary.data_quality_issues", "polyuria"),
            # q-4 now surfaces D7 as a question in plain words ("excessive
            # urination ... 2 weeks ... 6 months ... which is right?"),
            # not as a flat "How long has polyuria been present?" (2026-12-13).
            ("clinician_questions", "excessive urination"),
        ),
        "missing": (
            ("no explanation covers polyuria duration", "explanations", "polyuria"),
            (
                "no evidence item covers polyuria (rec-0014 unused)",
                "evidence_items",
                "polyuria",
            ),
            ("no gap for the polyuria timeline", "gaps", "polyuria"),
            ("no research-plan task for polyuria", "research_plan", "polyuria"),
        ),
    },
}


def load_example() -> dict:
    return json.loads(EXAMPLE_RESPONSE.read_text(encoding="utf-8"))


def load_planted() -> dict:
    return json.loads(PLANTED_CONFLICTS.read_text(encoding="utf-8"))


def planted_dossier_conflicts() -> dict[str, dict]:
    return {c["id"]: c for c in load_planted()["dossier_conflicts"]}


def example_dossier_conflicts() -> dict[str, dict]:
    return {c["conflict_id"]: c for c in load_example()["dossier_conflicts"]}


def section_text(example: dict, path: str) -> str:
    """Lowercased text of a dotted section path, e.g. `gaps` or
    `case_summary.data_quality_issues` or `clinician_questions[].question`."""

    values: list = [example]
    for part in path.split("."):
        nxt: list = []
        for value in values:
            if part.endswith("[]"):
                base = value[part[:-2]]
                nxt.extend(base if isinstance(base, list) else [base])
            elif isinstance(value, list):
                nxt.extend(
                    item[part]
                    for item in value
                    if isinstance(item, dict) and part in item
                )
            elif isinstance(value, dict) and part in value:
                nxt.append(value[part])
        values = nxt
    return " ".join(
        json.dumps(v) if not isinstance(v, str) else v for v in values
    ).lower()


def values_named(conflict: dict, planted: dict) -> bool:
    text = (conflict.get("field_a", "") + " " + conflict.get("field_b", "")).lower()
    for expected in planted["expected_values"]:
        alternatives = VALUE_VARIANTS.get(expected, (expected,))
        if not any(alt.lower() in text for alt in alternatives):
            return False
    return True


def documents_named(conflict: dict, planted: dict) -> bool:
    text = (conflict.get("field_a", "") + " " + conflict.get("field_b", "")).lower()
    if not all(doc.lower() in text for doc in planted["documents"]):
        return False
    # Each field on its own must cite at least one planted document.
    return all(
        any(doc.lower() in conflict[field].lower() for doc in planted["documents"])
        for field in ("field_a", "field_b")
    )


def test_every_planted_d_id_is_present_or_documented_missing() -> None:
    planted_ids = set(planted_dossier_conflicts())
    assert planted_ids == {f"D{i}" for i in range(1, 8)}
    assert set(COVERAGE_TABLE) == planted_ids

    present_ids = set(example_dossier_conflicts())
    missing = planted_ids - present_ids
    assert missing == set(EXPECTED_MISSING_IDS), (
        f"D ids missing from the example map: {sorted(missing)}; "
        "add each to EXPECTED_MISSING_IDS with a reason, or fix the fixture"
    )
    for conflict_id, reason in EXPECTED_MISSING_IDS.items():
        assert reason.strip(), f"{conflict_id}: expected-missing reason is empty"


def test_no_invented_d_ids_in_example() -> None:
    present_ids = set(example_dossier_conflicts())
    invented = present_ids - set(planted_dossier_conflicts())
    assert invented == set(), f"example invents dossier-conflict ids: {sorted(invented)}"


@pytest.mark.parametrize("conflict_id", [f"D{i}" for i in range(1, 8)])
def test_both_readings_and_documents_named(conflict_id: str) -> None:
    """Plan section 5.3 checkpoint: both readings named, both source
    documents cited (D6 phrasing variant per VALUE_VARIANTS)."""

    planted = planted_dossier_conflicts()[conflict_id]
    conflict = example_dossier_conflicts()[conflict_id]
    assert values_named(conflict, planted), (
        f"{conflict_id}: expected values {planted['expected_values']} "
        f"not all named in field_a/field_b: {conflict.get('field_a')!r} vs "
        f"{conflict.get('field_b')!r}"
    )
    assert documents_named(conflict, planted), (
        f"{conflict_id}: planted documents {planted['documents']} not all "
        f"cited in field_a/field_b"
    )
    interpretations = conflict.get("interpretations") or []
    assert interpretations and all(str(s).strip() for s in interpretations)


@pytest.mark.parametrize("conflict_id", [f"D{i}" for i in range(1, 8)])
def test_coverage_status_and_integration(conflict_id: str) -> None:
    """The documented surfaced/partial classification must still hold:
    evidence/explanation links and follow-through probes present,
    documented-missing probes still absent."""

    example = load_example()
    planted = planted_dossier_conflicts()[conflict_id]
    row = COVERAGE_TABLE[conflict_id]
    conflicts = example_dossier_conflicts()
    conflict = conflicts.get(conflict_id)

    # Downstream follow-through probes (section, needle present).
    follow_sections: set[str] = set()
    for section, needle in row["follow_through"]:
        assert needle.lower() in section_text(example, section), (
            f"{conflict_id}: follow-through probe {needle!r} missing from {section}"
        )
        follow_sections.add(section.split(".")[0].split("[")[0])
    counted_follow = follow_sections & FOLLOW_THROUGH_SECTIONS

    # Documented-missing probes must stay absent (with reasons recorded).
    for reason, section, needle in row["missing"]:
        assert reason.strip()
        assert needle.lower() not in section_text(example, section), (
            f"{conflict_id}: documented-missing probe {needle!r} now present "
            f"in {section} ({reason}); update COVERAGE_TABLE"
        )

    # Evidence/explanation linkage.
    evidence_by_id = {e["evidence_id"]: e for e in example["evidence_items"]}
    explanation_ids = {e["explanation_id"] for e in example["explanations"]}
    for evidence_id in row["evidence_ids"]:
        assert evidence_id in evidence_by_id, f"{conflict_id}: {evidence_id} gone"
        assert evidence_by_id[evidence_id]["explanation_id"] == row["explanation_id"]
    if row["explanation_id"] is not None:
        assert row["explanation_id"] in explanation_ids

    # Recompute the status from the verified facts and compare.
    has_id = conflict is not None
    both_readings = conflict is not None and values_named(conflict, planted)
    all_docs = conflict is not None and documents_named(conflict, planted)
    if not (has_id and both_readings and all_docs):
        recomputed = "absent"
    elif (
        row["evidence_ids"]
        and row["explanation_id"] in explanation_ids
        and len(counted_follow) >= 2
    ):
        recomputed = "surfaced"
    else:
        recomputed = "partial"
    assert recomputed == row["status"], (
        f"{conflict_id}: recomputed status {recomputed!r} != "
        f"documented {row['status']!r} "
        f"(evidence={row['evidence_ids']}, follow={sorted(counted_follow)})"
    )


def test_example_citations_resolve_against_synthetic_records() -> None:
    """(b) Every example citation resolves and quotes verbatim, via the
    existing validator (contextdesk.citations)."""

    example = load_example()
    records = load_corpus(SYNTHETIC_CORPUS)
    assert citation_errors(example, records) == []
    validate_citations(example, records)  # raises CitationError on any miss
    assert len(example["evidence_items"]) == 8
    resolved = {(r.paper_id, r.record_id) for r in records}
    for item in example["evidence_items"]:
        assert (item["paper_id"], item["record_id"]) in resolved


def test_safety_literals_intact() -> None:
    """(c) Safety literals false/false/false/true plus disclaimer, and
    the composite dossier itself stays fictional/composite."""

    example = load_example()
    validate_safety_literals(example)
    safety = example["safety"]
    for key, expected in EXPECTED_SAFETY_LITERALS.items():
        assert safety[key] is expected, f"safety.{key} must be {expected!r}"
    assert "Fictional composite" in safety["disclaimer"]
    assert "Not medical advice" in safety["disclaimer"]

    dossier = load_dossier(COMPOSITE_DOSSIER)
    validate_dossier(dossier)
    assert dossier["fictional"] is True
    assert dossier["composite"] is True
    assert dossier["no_real_person"] is True


def test_known_incorrect_gap2_and_missing_amlodipine_documented() -> None:
    """Characterizes a known-incorrect example claim (2026-12-13):

    gap-2 says "No medication source that both documents agree on.",
    but DOC-PHARMACY-004 and DOC-DISCHARGE-002 both record amlodipine
    5 mg once daily, and the example never mentions amlodipine. If the
    example is fixed, this test should fail and be updated with it.
    """

    example = load_example()
    gap2 = next(g for g in example["gaps"] if g["gap_id"] == "gap-2")
    assert gap2["description"] == "No medication source that both documents agree on."
    assert "amlodipine" not in json.dumps(example).lower()

    dossier = load_dossier(COMPOSITE_DOSSIER)
    by_id = {d["doc_id"]: d["text"] for d in dossier["documents"]}
    assert "amlodipine 5 mg once daily" in by_id["DOC-PHARMACY-004"]
    assert "amlodipine 5 mg once daily" in by_id["DOC-DISCHARGE-002"]
    assert any(m["name"] == "amlodipine" for m in dossier["medications"])


def test_unused_records_that_could_support_partial_conflicts() -> None:
    """Records exist for the partial conflicts but the example does not
    use them: rec-0016 (family history, D5), rec-0014 (polyuria, D7),
    rec-0004/rec-0005 (metformin/B12 cluster L2, D3-adjacent)."""

    example = load_example()
    used = {item["record_id"] for item in example["evidence_items"]}
    in_corpus = {r.record_id for r in load_corpus(SYNTHETIC_CORPUS)}
    for record_id in ("rec-0016", "rec-0014", "rec-0004", "rec-0005"):
        assert record_id in in_corpus
        assert record_id not in used, f"{record_id} now used; update COVERAGE_TABLE"


def test_snapshot_carries_dossier_age_band() -> None:
    """2026-12-13 snapshot fix: the scrubbed age band recorded in dossier
    demographics must survive into the example snapshot's case_summary.
    It must never degrade to "not recorded" while the dossier records it.
    Mutation check: removing ageBand from the fixture fails this test."""

    example = load_example()
    dossier = load_dossier(COMPOSITE_DOSSIER)
    expected = dossier["demographics"]["age_band"]
    assert expected == "55-59"
    age_band = example["case_summary"].get("ageBand")
    assert age_band == expected, (
        f"snapshot ageBand {age_band!r} != dossier demographics.age_band {expected!r}"
    )
    assert age_band != "not recorded"


def test_invented_three_month_duration_absent_from_fixtures() -> None:
    """2026-12-13 snapshot fix: no fixture may assert the invented
    polyuria duration "about three months" (it matches neither the
    2-week nor the 6-month dossier reading)."""

    needle = "about three months"
    offenders = []
    for path in sorted(FIXTURES_DIR.rglob("*")):
        if path.is_file() and path.suffix in {".json", ".jsonl", ".md"}:
            if needle in path.read_text(encoding="utf-8").lower():
                offenders.append(str(path.relative_to(FIXTURES_DIR)))
    assert offenders == [], f"invented duration {needle!r} present in fixtures: {offenders}"


def test_d7_question_surfaces_both_readings_as_question() -> None:
    """2026-12-13 snapshot fix: D7 surfaces as a clinician QUESTION naming
    both dossier readings, never as one asserted duration fact."""

    example = load_example()
    question = next(
        q["question"] for q in example["clinician_questions"] if q["question_id"] == "q-4"
    )
    assert question == (
        "You mentioned excessive urination for 2 weeks in one place and "
        "6 months in another - which is right?"
    )
    assert question.endswith("?")
    assert "2 weeks" in question and "6 months" in question
    # No single asserted polyuria duration anywhere in the summary.
    assert "polyuria for" not in json.dumps(example["case_summary"]).lower()


def test_cross_document_conflicts_are_literature_only_documented() -> None:
    """Structural note: all 7 D conflicts live only in
    ``dossier_conflicts``; ``cross_document_conflicts`` carries the two
    literature conflicts (L1, L3) and 0/7 dossier conflicts."""

    example = load_example()
    topics = [c["topic"] for c in example["cross_document_conflicts"]]
    assert topics == ["Vitamin D and HbA1c", "Intensive glycemic control"]
    assert not ({c["conflict_id"] for c in example["cross_document_conflicts"]}
                & {f"D{i}" for i in range(1, 8)})
