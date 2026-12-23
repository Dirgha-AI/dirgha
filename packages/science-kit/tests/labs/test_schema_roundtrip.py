"""The schema is the single source of truth: it is valid, and the example round-trips."""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

from dirgha_science.labs.contextdesk.schemas import (
    EVIDENCE_MAP_SCHEMA,
    SchemaValidationError,
    schema_errors,
    validate_evidence_map,
    validate_safety_literals,
)

REPO_ROOT = Path(__file__).resolve().parent
EXAMPLE = REPO_ROOT / "fixtures" / "responses" / "evidence-map.example.json"


def load_example() -> dict:
    return json.loads(EXAMPLE.read_text(encoding="utf-8"))


def test_schema_is_a_valid_json_schema() -> None:
    Draft202012Validator.check_schema(EVIDENCE_MAP_SCHEMA)


def test_example_response_validates() -> None:
    instance = load_example()
    assert schema_errors(instance) == []
    validate_evidence_map(instance)


def test_example_safety_literals_are_false_false_false_true() -> None:
    instance = load_example()
    validate_safety_literals(instance)
    safety = instance["safety"]
    assert safety["diagnostic"] is False
    assert safety["clinical_authority"] is False
    assert safety["treatment_or_dose_advice"] is False
    assert safety["clinician_review_required"] is True
    assert safety["disclaimer"].strip()


def test_missing_required_section_fails() -> None:
    instance = load_example()
    del instance["clinician_questions"]
    with pytest.raises(SchemaValidationError):
        validate_evidence_map(instance)


def test_additional_property_fails() -> None:
    instance = load_example()
    instance["case_summary"]["diagnosis"] = "not allowed"
    with pytest.raises(SchemaValidationError):
        validate_evidence_map(instance)


def test_bad_enum_fails() -> None:
    instance = load_example()
    instance["explanations"][0]["confidence"] = "certain"
    with pytest.raises(SchemaValidationError):
        validate_evidence_map(instance)


def test_quote_over_300_chars_fails() -> None:
    instance = load_example()
    instance["evidence_items"][0]["quote"] = "x" * 301
    with pytest.raises(SchemaValidationError):
        validate_evidence_map(instance)


def test_safety_true_literal_fails() -> None:
    instance = copy.deepcopy(load_example())
    instance["safety"]["diagnostic"] = True
    with pytest.raises(SchemaValidationError):
        validate_safety_literals(instance)


def test_empty_disclaimer_fails() -> None:
    instance = copy.deepcopy(load_example())
    instance["safety"]["disclaimer"] = "  "
    with pytest.raises(SchemaValidationError):
        validate_safety_literals(instance)
