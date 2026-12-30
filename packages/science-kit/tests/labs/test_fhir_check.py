"""Tests for trust_plane.fhir_check: the structural FHIR-lite bundle checker.

The valid bundle is constructed locally in exactly the shape emitted by
``fhir_lite_bundle`` in sancho-personal-lab's ``contextdesk/receipt.py``
(run id, ``composite-001`` pseudonym, sha256 display strings): a Bundle /
collection with one Provenance and one DocumentReference. The checker is
a structural guard, NOT the NRCeS validator (see fhir_check.py).
"""

from __future__ import annotations

import copy
import hashlib
import json

import pytest

from dirgha_science.labs.fhir_check import check_bundle


def _sha256(payload: object) -> str:
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def _valid_bundle() -> dict:
    """Minimal bundle mirroring fhir_lite_bundle's output shape."""

    run_id = "run-test-1"
    pseudonym = "composite-001"
    evidence_map = {"evidence_items": [{"id": "ev-1", "sha256": "b" * 64}]}
    receipt_sha256 = "a" * 64
    return {
        "resourceType": "Bundle",
        "type": "collection",
        "id": f"sancho-run-{run_id}",
        "entry": [
            {
                "resource": {
                    "resourceType": "Provenance",
                    "id": f"provenance-{run_id}",
                    "target": [{"reference": f"DocumentReference/{run_id}"}],
                    "recorded": None,
                    "agent": [{"who": {"display": "Sancho Personal Medical Lab"}}],
                    "entity": [
                        {"what": {"display": f"evidence-map sha256:{_sha256(evidence_map)}"}},
                        {"what": {"display": f"receipt sha256:{receipt_sha256}"}},
                    ],
                }
            },
            {
                "resource": {
                    "resourceType": "DocumentReference",
                    "id": run_id,
                    "status": "current",
                    "subject": {"reference": f"Patient/{pseudonym}"},
                    "description": "Cited evidence map for clinician review (fictional composite dossier).",
                }
            },
        ],
    }


def _violations(bundle: object) -> list[str]:
    return check_bundle(bundle)  # type: ignore[arg-type]


def _joined(bundle: object) -> str:
    return "\n".join(_violations(bundle))


def _document_reference(bundle: dict) -> dict:
    return bundle["entry"][1]["resource"]


# --- valid bundle ------------------------------------------------------------


def test_valid_bundle_passes() -> None:
    assert _violations(_valid_bundle()) == []


# --- Bundle / collection -----------------------------------------------------


@pytest.mark.parametrize("resource_type", ["Patient", "collection", "", None, 42])
def test_wrong_bundle_resource_type(resource_type: object) -> None:
    bundle = _valid_bundle()
    bundle["resourceType"] = resource_type
    violations = _violations(bundle)
    assert violations
    assert any("resourceType" in v and "Bundle" in v for v in violations)


def test_missing_bundle_resource_type() -> None:
    bundle = _valid_bundle()
    del bundle["resourceType"]
    assert "Bundle" in _joined(bundle)


@pytest.mark.parametrize("bundle_type", ["transaction", "history", "", None])
def test_wrong_bundle_type_not_collection(bundle_type: object) -> None:
    bundle = _valid_bundle()
    bundle["type"] = bundle_type
    violations = _violations(bundle)
    assert violations
    assert any("collection" in v for v in violations)


def test_missing_bundle_type() -> None:
    bundle = _valid_bundle()
    del bundle["type"]
    assert "collection" in _joined(bundle)


# --- malformed bundle / entry shapes -----------------------------------------


@pytest.mark.parametrize("bundle", [None, [], "Bundle", 42])
def test_bundle_not_an_object(bundle: object) -> None:
    violations = _violations(bundle)
    assert len(violations) == 1
    assert "Bundle" in violations[0]


@pytest.mark.parametrize("entry", [None, {"resource": {}}, "entry"])
def test_entry_not_a_list(entry: object) -> None:
    bundle = _valid_bundle()
    bundle["entry"] = entry
    assert "entry must be a list" in _joined(bundle)


def test_missing_entry() -> None:
    bundle = _valid_bundle()
    del bundle["entry"]
    assert "entry must be a list" in _joined(bundle)


def test_empty_entry_list() -> None:
    bundle = _valid_bundle()
    bundle["entry"] = []
    assert "entry must not be empty" in _joined(bundle)


@pytest.mark.parametrize("entry", [None, "resource", 42])
def test_entry_not_an_object(entry: object) -> None:
    bundle = _valid_bundle()
    bundle["entry"] = [entry]
    assert "entry[0] must be an object" in _joined(bundle)


def test_entry_missing_resource() -> None:
    bundle = _valid_bundle()
    bundle["entry"] = [{}]
    assert "entry[0].resource must be an object" in _joined(bundle)


def test_entry_resource_not_an_object() -> None:
    bundle = _valid_bundle()
    bundle["entry"][0]["resource"] = "Provenance"
    assert "entry[0].resource must be an object" in _joined(bundle)


@pytest.mark.parametrize("resource_type", [None, "", 42])
def test_resource_missing_resource_type(resource_type: object) -> None:
    bundle = _valid_bundle()
    bundle["entry"][0]["resource"]["resourceType"] = resource_type
    violations = _violations(bundle)
    assert any("Provenance" in v and "DocumentReference" in v for v in violations)


def test_resource_type_key_absent() -> None:
    bundle = _valid_bundle()
    del bundle["entry"][0]["resource"]["resourceType"]
    assert "resourceType" in _joined(bundle)


# --- forbidden / disallowed entry resource types ------------------------------


def test_forbidden_condition() -> None:
    bundle = _valid_bundle()
    bundle["entry"].append({"resource": {"resourceType": "Condition", "code": {"text": "x"}}})
    violations = _violations(bundle)
    assert any("Condition" in v and "forbidden" in v for v in violations)


def test_forbidden_diagnostic_report() -> None:
    bundle = _valid_bundle()
    bundle["entry"].append({"resource": {"resourceType": "DiagnosticReport"}})
    violations = _violations(bundle)
    assert any("DiagnosticReport" in v and "forbidden" in v for v in violations)


def test_diagnostic_report_type_is_not_double_counted_as_a_literal() -> None:
    # resourceType values are type-checked, not literal-scanned, so this
    # otherwise-valid bundle yields exactly the one forbidden-type violation.
    bundle = _valid_bundle()
    _document_reference(bundle)["resourceType"] = "DiagnosticReport"
    violations = _violations(bundle)
    assert len(violations) == 1
    assert "DiagnosticReport" in violations[0]


def test_forbidden_observation_with_value_quantity() -> None:
    bundle = _valid_bundle()
    bundle["entry"].append(
        {
            "resource": {
                "resourceType": "Observation",
                "status": "final",
                "code": {"text": "measure"},
                "valueQuantity": {"value": 3.2, "unit": "mg/dL"},
            }
        }
    )
    violations = _violations(bundle)
    assert any("Observation" in v and "with values" in v for v in violations)


def test_forbidden_observation_with_component_value() -> None:
    bundle = _valid_bundle()
    bundle["entry"].append(
        {
            "resource": {
                "resourceType": "Observation",
                "status": "final",
                "component": [{"code": {"text": "part"}, "valueString": "high"}],
            }
        }
    )
    assert "Observation" in _joined(bundle)
    assert "with values" in _joined(bundle)


def test_observation_without_values_is_still_not_an_allowed_entry() -> None:
    bundle = _valid_bundle()
    bundle["entry"].append({"resource": {"resourceType": "Observation", "status": "final"}})
    violations = _violations(bundle)
    assert any("Observation" in v and "not allowed" in v for v in violations)


def test_other_resource_type_not_allowed() -> None:
    bundle = _valid_bundle()
    bundle["entry"].append({"resource": {"resourceType": "Patient"}})
    violations = _violations(bundle)
    assert any("Patient" in v and "not allowed" in v for v in violations)


# --- diagnosis-ish / treatment-recommendation literals ------------------------


@pytest.mark.parametrize(
    "text",
    [
        "diagnosis: influenza",
        "Diagnosed with influenza",
        "DIAGNOSTIC impression noted",
        "patient diagnosys pending review",
    ],
)
def test_diagnosis_literal_in_string(text: str) -> None:
    bundle = _valid_bundle()
    _document_reference(bundle)["description"] = text
    violations = _violations(bundle)
    assert any("diagnos" in v.lower() for v in violations)


def test_diagnosis_literal_nested_in_string() -> None:
    bundle = _valid_bundle()
    bundle["entry"][0]["resource"]["entity"].append(
        {"what": {"display": "diagnosis code attached"}}
    )
    assert "diagnos" in _joined(bundle).lower()


def test_diagnosis_literal_in_key() -> None:
    bundle = _valid_bundle()
    _document_reference(bundle)["diagnosisCode"] = "X"
    assert "diagnos" in _joined(bundle).lower()


@pytest.mark.parametrize(
    "text",
    [
        "treatment recommendation: start therapy",
        "Treatment Recommendations enclosed",
        "see TREATMENT   RECOMMENDATION 2",
    ],
)
def test_treatment_recommendation_literal(text: str) -> None:
    bundle = _valid_bundle()
    _document_reference(bundle)["description"] = text
    violations = _violations(bundle)
    assert any("treatment recommendation" in v.lower() for v in violations)


# --- pseudonymous subject ------------------------------------------------------


@pytest.mark.parametrize(
    "reference",
    [
        "Patient/real-123",
        "Patient/patient-1",
        "Patient/composite-",
        "Patient/composite",
        "patient/composite-001",
        "Patient/Composite-001",
        "Group/composite-001",
        "urn:uuid:123e4567-e89b-12d3-a456-426614174000",
        "composite-001",
        "",
        None,
        42,
    ],
)
def test_non_pseudonymous_subject_reference(reference: object) -> None:
    bundle = _valid_bundle()
    _document_reference(bundle)["subject"] = {"reference": reference}
    violations = _violations(bundle)
    assert any("Patient/composite-" in v for v in violations)


def test_document_reference_missing_subject() -> None:
    bundle = _valid_bundle()
    del _document_reference(bundle)["subject"]
    violations = _violations(bundle)
    assert any("Patient/composite-" in v and "missing" in v for v in violations)


def test_document_reference_subject_not_an_object() -> None:
    bundle = _valid_bundle()
    _document_reference(bundle)["subject"] = "Patient/composite-001"
    assert "Patient/composite-" in _joined(bundle)


def test_subject_missing_reference() -> None:
    bundle = _valid_bundle()
    _document_reference(bundle)["subject"] = {"display": "someone"}
    assert "Patient/composite-" in _joined(bundle)


def test_subject_on_other_resource_must_also_be_pseudonymous() -> None:
    bundle = _valid_bundle()
    bundle["entry"][0]["resource"]["subject"] = {"reference": "Patient/real-123"}
    assert "Patient/composite-" in _joined(bundle)


@pytest.mark.parametrize("reference", ["Patient/composite-001", "Patient/composite-abc-2", "Patient/composite-a1"])
def test_pseudonymous_subject_variants_pass(reference: str) -> None:
    bundle = _valid_bundle()
    _document_reference(bundle)["subject"] = {"reference": reference}
    assert _violations(bundle) == []


# --- collection of violations ---------------------------------------------------


def test_multiple_violations_are_collected_not_fast_failed() -> None:
    bundle = _valid_bundle()
    bundle["type"] = "transaction"
    bundle["entry"].append({"resource": {"resourceType": "Condition"}})
    _document_reference(bundle)["subject"] = {"reference": "Patient/real-123"}
    _document_reference(bundle)["description"] = "diagnosis and treatment recommendation"
    violations = _violations(bundle)
    joined = "\n".join(violations)
    assert "collection" in joined
    assert "Condition" in joined
    assert "Patient/composite-" in joined
    assert "diagnos" in joined.lower()
    assert "treatment recommendation" in joined.lower()
    assert len(violations) >= 4


def test_violations_are_strings() -> None:
    bundle = copy.deepcopy(_valid_bundle())
    bundle["entry"] = []
    violations = _violations(bundle)
    assert violations
    assert all(isinstance(v, str) for v in violations)
