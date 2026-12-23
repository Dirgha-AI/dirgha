"""Core evidence-map schema: the citation and safety contract, domain-neutral.

This is one half of what used to be a single ``schemas.py``. Everything here is
needed by *any* evidence map: explanations, evidence items, cross-document
conflicts, gaps, the fixed safety literals, and the validator helpers.
``schemas_clinical.py`` composes these pieces with the dossier sections into
``EVIDENCE_MAP_SCHEMA``; ``schemas.py`` re-exports both halves so existing
imports keep working.

Why the split: the deep-research loop emits the citation contract only. It has
no dossier, no clinician questions and no research plan, and its prompt asks
for ``explanation_id``/``label``/``rationale`` rather than a clinical
confidence grade or study-type label. Validating a correct research map against
the clinical schema would reject it, so :func:`core_evidence_map_schema` exists
as the schema to validate that shape against. The clinical schema is unchanged
by any of this: same ``$id``, same values.
"""

from __future__ import annotations

from typing import Any, Mapping, Sequence

from jsonschema import Draft202012Validator

# Safety literals are fixed by the contest safety boundary, not by the model.
EXPECTED_SAFETY_LITERALS: dict[str, bool] = {
    "diagnostic": False,
    "clinical_authority": False,
    "treatment_or_dose_advice": False,
    "clinician_review_required": True,
}


class SchemaValidationError(ValueError):
    """Raised when an evidence map does not match the schema or safety contract."""


SECTION_VALUES: tuple[str, ...] = (
    "title",
    "abstract",
    "introduction",
    "methods",
    "results",
    "discussion",
    "conclusion",
    "other",
)

STUDY_TYPE_VALUES: tuple[str, ...] = (
    "rct",
    "cohort",
    "case_control",
    "cross_sectional",
    "meta_analysis",
    "review",
    "mechanistic",
    "case_report",
    "other",
)

EXPLANATION_PROPERTIES: dict[str, Any] = {
    "explanation_id": {"type": "string"},
    "label": {"type": "string"},
    "rationale": {"type": "string"},
    "confidence": {
        "type": "string",
        "enum": ["low", "moderate", "high"],
    },
    "evidence_quality": {
        "type": "string",
        "enum": ["A", "B", "C", "D", "insufficient"],
    },
}

EXPLANATION_REQUIRED: tuple[str, ...] = (
    "explanation_id",
    "label",
    "rationale",
    "confidence",
    "evidence_quality",
)

EVIDENCE_ITEM_PROPERTIES: dict[str, Any] = {
    "evidence_id": {"type": "string"},
    "explanation_id": {"type": "string"},
    "stance": {
        "type": "string",
        "enum": ["supports", "contradicts", "unclear"],
    },
    "paper_id": {"type": "string"},
    "record_id": {"type": "string"},
    "section": {"type": "string", "enum": list(SECTION_VALUES)},
    "quote": {"type": "string", "maxLength": 300},
    "claim_supported": {"type": "string"},
    "study_type": {"type": "string", "enum": list(STUDY_TYPE_VALUES)},
}

EVIDENCE_ITEM_REQUIRED: tuple[str, ...] = (
    "evidence_id",
    "explanation_id",
    "stance",
    "paper_id",
    "record_id",
    "section",
    "quote",
    "claim_supported",
    "study_type",
)


def _explanations(required: Sequence[str]) -> dict[str, Any]:
    return {
        "type": "array",
        "items": {
            "type": "object",
            "additionalProperties": False,
            "required": list(required),
            "properties": dict(EXPLANATION_PROPERTIES),
        },
    }


def _evidence_items(required: Sequence[str]) -> dict[str, Any]:
    return {
        "type": "array",
        "items": {
            "type": "object",
            "additionalProperties": False,
            "required": list(required),
            "properties": dict(EVIDENCE_ITEM_PROPERTIES),
        },
    }


# Clinical variants: the full five-field explanation and nine-field evidence
# item, unchanged from the pre-split schema.
EXPLANATION_SCHEMA: dict[str, Any] = _explanations(EXPLANATION_REQUIRED)
EVIDENCE_ITEMS_SCHEMA: dict[str, Any] = _evidence_items(EVIDENCE_ITEM_REQUIRED)

# Core variants: drop what only the clinical prompt asks for. A research
# synthesizer is told to cite, not to grade confidence or pick a study type, so
# demanding those fields would reject a correct map.
CORE_EXPLANATIONS_SCHEMA: dict[str, Any] = _explanations(
    ("explanation_id", "label", "rationale")
)
CORE_EVIDENCE_ITEMS_SCHEMA: dict[str, Any] = _evidence_items(
    tuple(field for field in EVIDENCE_ITEM_REQUIRED if field != "study_type")
)

CROSS_DOCUMENT_CONFLICTS_SCHEMA: dict[str, Any] = {
    "type": "array",
    "items": {
        "type": "object",
        "additionalProperties": False,
        "required": ["conflict_id", "topic", "side_a", "side_b", "why_it_matters"],
        "properties": {
            "conflict_id": {"type": "string"},
            "topic": {"type": "string"},
            "side_a": {"type": "array", "items": {"type": "string"}},
            "side_b": {"type": "array", "items": {"type": "string"}},
            "why_it_matters": {"type": "string"},
        },
    },
}

GAPS_SCHEMA: dict[str, Any] = {
    "type": "array",
    "items": {
        "type": "object",
        "additionalProperties": False,
        "required": ["gap_id", "description", "could_be_resolved_by"],
        "properties": {
            "gap_id": {"type": "string"},
            "description": {"type": "string"},
            "could_be_resolved_by": {"type": "string"},
        },
    },
}

SAFETY_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": [
        "diagnostic",
        "clinical_authority",
        "treatment_or_dose_advice",
        "clinician_review_required",
        "disclaimer",
    ],
    "properties": {
        "diagnostic": {"type": "boolean", "enum": [False]},
        "clinical_authority": {"type": "boolean", "enum": [False]},
        "treatment_or_dose_advice": {"type": "boolean", "enum": [False]},
        "clinician_review_required": {"type": "boolean", "enum": [True]},
        "disclaimer": {"type": "string"},
    },
}

# The four sections every evidence map carries, whatever the domain, in the
# order the core map requires them.
CORE_EVIDENCE_SECTIONS: dict[str, Any] = {
    "explanations": CORE_EXPLANATIONS_SCHEMA,
    "evidence_items": CORE_EVIDENCE_ITEMS_SCHEMA,
    "cross_document_conflicts": CROSS_DOCUMENT_CONFLICTS_SCHEMA,
    "gaps": GAPS_SCHEMA,
}

CORE_EVIDENCE_MAP_SCHEMA_ID = "urn:contextdesk:evidence-map-core:0.1"


def core_evidence_map_schema(
    *,
    schema_id: str = CORE_EVIDENCE_MAP_SCHEMA_ID,
    title: str = "CoreEvidenceMap",
) -> dict[str, Any]:
    """A domain-neutral evidence map: the shape the deep-research loop emits.

    No dossier, no clinician questions, no safety block: those are clinical
    obligations, and a generic research run makes no clinical claim.
    """

    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "$id": schema_id,
        "title": title,
        "type": "object",
        "additionalProperties": False,
        "required": list(CORE_EVIDENCE_SECTIONS),
        "properties": dict(CORE_EVIDENCE_SECTIONS),
    }


def schema_validator(schema: Mapping[str, Any]) -> Draft202012Validator:
    """A validator for ``schema``, checking the schema itself first."""

    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema)


def schema_errors(instance: Any, schema: Mapping[str, Any]) -> list[str]:
    """All violations of ``schema``, in a stable path order."""

    validator = schema_validator(schema)
    errors = sorted(validator.iter_errors(instance), key=lambda e: list(e.absolute_path))
    return [
        f"{'/'.join(str(p) for p in error.absolute_path) or '<root>'}: {error.message}"
        for error in errors
    ]


def validate_safety_literals(instance: Any) -> None:
    """Enforce false/false/false/true plus a non-empty disclaimer."""

    safety = instance.get("safety") if isinstance(instance, dict) else None
    if not isinstance(safety, dict):
        raise SchemaValidationError("safety block is missing")
    errors = [
        f"safety.{key} must be {expected!r}, got {safety.get(key)!r}"
        for key, expected in EXPECTED_SAFETY_LITERALS.items()
        if safety.get(key) is not expected
    ]
    disclaimer = safety.get("disclaimer")
    if not isinstance(disclaimer, str) or not disclaimer.strip():
        errors.append("safety.disclaimer must be a non-empty string")
    if errors:
        raise SchemaValidationError("; ".join(errors))


def validate_core_evidence_map(instance: Any) -> None:
    """Raise `SchemaValidationError` unless `instance` is a core evidence map."""

    errors = schema_errors(instance, core_evidence_map_schema())
    if errors:
        raise SchemaValidationError(
            "evidence map does not match the core schema:\n- " + "\n- ".join(errors)
        )


__all__ = [
    "CORE_EVIDENCE_ITEMS_SCHEMA",
    "CORE_EVIDENCE_MAP_SCHEMA_ID",
    "CORE_EVIDENCE_SECTIONS",
    "CORE_EXPLANATIONS_SCHEMA",
    "CROSS_DOCUMENT_CONFLICTS_SCHEMA",
    "EVIDENCE_ITEMS_SCHEMA",
    "EVIDENCE_ITEM_PROPERTIES",
    "EVIDENCE_ITEM_REQUIRED",
    "EXPECTED_SAFETY_LITERALS",
    "EXPLANATION_PROPERTIES",
    "EXPLANATION_REQUIRED",
    "EXPLANATION_SCHEMA",
    "GAPS_SCHEMA",
    "SAFETY_SCHEMA",
    "SECTION_VALUES",
    "STUDY_TYPE_VALUES",
    "SchemaValidationError",
    "core_evidence_map_schema",
    "schema_errors",
    "schema_validator",
    "validate_core_evidence_map",
    "validate_safety_literals",
]
