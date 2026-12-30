"""Synthetic composite generator: determinism, shape, pseudonymity, validation."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

from dirgha_science.labs.synthetic import generate_composite

CONTEXTDESK_SRC = Path(__file__).resolve().parent.parent.parent / "dirgha_science" / "labs"

TOP_LEVEL_KEYS = [
    "_disclaimer",
    "dossier_id",
    "schema_version",
    "fictional",
    "composite",
    "no_real_person",
    "provenance",
    "demographics",
    "encounter",
    "history",
    "medications",
    "labs",
    "exams_and_tests",
    "documents",
    "data_quality",
]


def _contextdesk_validator():
    """Load validate_dossier via the sys.path pattern used in evidence.py.

    Returns None when contextdesk is not importable in this environment;
    callers then assert the mirrored contract instead of skipping.
    """
    try:
        from dirgha_science.labs.contextdesk.dossier import find_identifier_hits, validate_dossier

        return validate_dossier, find_identifier_hits
    except Exception:  # noqa: BLE001
        pass
    try:
        if str(CONTEXTDESK_SRC) not in sys.path:
            sys.path.insert(0, str(CONTEXTDESK_SRC))
        from dirgha_science.labs.contextdesk.dossier import find_identifier_hits, validate_dossier

        return validate_dossier, find_identifier_hits
    except Exception:  # noqa: BLE001
        return None


def _bytes(dossiers: list[dict]) -> bytes:
    return json.dumps(
        dossiers, sort_keys=True, separators=(",", ":"), ensure_ascii=True
    ).encode("utf-8")


def test_fixed_seed_byte_identical_output() -> None:
    first = generate_composite(42, 3)
    second = generate_composite(42, 3)
    assert first == second
    assert _bytes(first) == _bytes(second)
    # Insertion order is also stable, not just sorted-key output.
    assert json.dumps(first, ensure_ascii=True) == json.dumps(second, ensure_ascii=True)


def test_different_seed_differs_and_prefix_is_stable() -> None:
    assert generate_composite(1, 3) != generate_composite(2, 3)
    assert generate_composite(7, 2) == generate_composite(7, 5)[:2]


def test_length_and_zero() -> None:
    assert generate_composite(0, 0) == []
    assert len(generate_composite(9, 4)) == 4


def test_pseudonymous_ids_only() -> None:
    dossiers = generate_composite(123, 3)
    assert [d["dossier_id"] for d in dossiers] == [
        "composite-123-0",
        "composite-123-1",
        "composite-123-2",
    ]
    for dossier in dossiers:
        assert dossier["demographics"]["contact"] is None
        for document in dossier["documents"]:
            assert document["doc_id"].startswith(dossier["dossier_id"] + "-doc-")


def test_shape_mirrors_composite_fixture() -> None:
    dossier = generate_composite(5, 1)[0]
    assert list(dossier.keys()) == TOP_LEVEL_KEYS
    assert list(dossier["demographics"].keys()) == [
        "display_name",
        "age_band",
        "sex",
        "height_cm",
        "weight_kg",
        "bmi",
        "contact",
    ]
    assert list(dossier["encounter"].keys()) == [
        "setting",
        "presenting_concerns",
        "timeline_days",
        "vitals",
    ]
    assert list(dossier["encounter"]["timeline_days"].keys()) == [
        "old_note",
        "lab_collection",
        "lab_result",
        "discharge",
        "pharmacy_refill",
        "family_interview",
        "today",
    ]
    assert list(dossier["history"].keys()) == [
        "past_medical_history",
        "family_history_as_recorded",
        "social_history",
        "allergies",
        "immunisations",
    ]
    assert list(dossier["exams_and_tests"].keys()) == ["exam", "ecg", "imaging"]
    assert all(
        list(med.keys()) == ["name", "strength", "frequency", "source_document", "as_recorded"]
        for med in dossier["medications"]
    )
    assert all(
        list(lab.keys())
        == [
            "analyte",
            "value",
            "unit",
            "reference_range",
            "collection_day",
            "result_day",
            "source_document",
            "flag",
        ]
        for lab in dossier["labs"]
    )
    assert all(
        list(doc.keys()) == ["doc_id", "day", "type", "author_role", "text"]
        for doc in dossier["documents"]
    )
    assert list(dossier["data_quality"].keys()) == ["known_gaps", "planted_conflict_ids"]
    json.dumps(dossier)  # JSON-serializable artifact


def test_fictional_flags_and_disclaimer() -> None:
    for dossier in generate_composite(11, 2):
        assert dossier["fictional"] is True
        assert dossier["composite"] is True
        assert dossier["no_real_person"] is True
        assert "FICTIONAL COMPOSITE" in dossier["_disclaimer"]
        assert "no real person" in dossier["provenance"]


def test_contextdesk_validator_accepts_generated_dossiers() -> None:
    loaded = _contextdesk_validator()
    dossiers = generate_composite(2026, 3)
    if loaded is None:
        # Fallback contract: mirror validate_dossier's required keys/flags.
        for dossier in dossiers:
            assert dossier["fictional"] is True
            assert dossier["composite"] is True
            assert dossier["no_real_person"] is True
            for field in ("dossier_id", "schema_version", "provenance", "_disclaimer"):
                assert isinstance(dossier[field], str) and dossier[field].strip()
            assert dossier["demographics"]["contact"] is None
        return
    validate_dossier, find_identifier_hits = loaded
    for dossier in dossiers:
        validate_dossier(dossier)  # raises DossierError if invalid
        assert find_identifier_hits(dossier) == []


def test_internal_coherence() -> None:
    for dossier in generate_composite(77, 3):
        demo = dossier["demographics"]
        expected_bmi = round(demo["weight_kg"] / (demo["height_cm"] / 100) ** 2, 1)
        assert demo["bmi"] == expected_bmi

        vitals_by_day = {v["day"]: v for v in dossier["encounter"]["vitals"]}
        assert vitals_by_day[0]["weight_kg"] == demo["weight_kg"]

        doc_ids = {doc["doc_id"] for doc in dossier["documents"]}
        assert {med["source_document"] for med in dossier["medications"]} <= doc_ids
        assert {lab["source_document"] for lab in dossier["labs"]} <= doc_ids
        for lab in dossier["labs"]:
            assert lab["result_day"] >= lab["collection_day"]
            assert lab["flag"] in {"high", "normal", "low"}


@pytest.mark.parametrize(
    ("seed", "n", "error"),
    [
        (True, 1, TypeError),
        ("42", 1, TypeError),
        (42, True, TypeError),
        (42, 1.5, TypeError),
        (42, -1, ValueError),
    ],
)
def test_invalid_inputs_fail_closed(seed, n, error) -> None:
    with pytest.raises(error):
        generate_composite(seed, n)
