"""Clinical evidence-map schema: the dossier sections plus the core contract.

The second half of the old ``schemas.py``: the sections that only exist because
the ContextDesk engine reads a fictionally composited patient dossier --
case summary, dossier conflicts, clinician questions, research plan, and
model-synthesis claims. ``EVIDENCE_MAP_SCHEMA`` composes these with the core
sections from ``schemas_core``.

``EVIDENCE_MAP_SCHEMA["$id"]`` is deliberately unchanged
(``urn:contextdesk:evidence-map:0.1``), and the schema is value-identical to
the pre-split definition, so artifacts validated before the split keep
validating after it (pinned by ``tests/labs/test_research_cli.py``).
"""

from __future__ import annotations

from typing import Any, Mapping

from jsonschema import Draft202012Validator

from .schemas_core import (
    CROSS_DOCUMENT_CONFLICTS_SCHEMA,
    EVIDENCE_ITEMS_SCHEMA,
    EXPLANATION_SCHEMA,
    GAPS_SCHEMA,
    SAFETY_SCHEMA,
    SchemaValidationError,
    schema_errors as _core_schema_errors,
    schema_validator as _core_schema_validator,
)

CASE_SUMMARY_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": ["one_liner", "key_abnormalities", "data_quality_issues"],
    "properties": {
        "one_liner": {"type": "string"},
        # Scrubbed age band carried verbatim from dossier demographics
        # (e.g. "55-59"). Optional in schema: omit entirely when the
        # dossier records none - never write "not recorded" for a
        # band the dossier does record (2026-12-13 snapshot fix).
        "ageBand": {"type": "string"},
        "key_abnormalities": {"type": "array", "items": {"type": "string"}},
        "data_quality_issues": {"type": "array", "items": {"type": "string"}},
    },
}

DOSSIER_CONFLICTS_SCHEMA: dict[str, Any] = {
    "type": "array",
    "items": {
        "type": "object",
        "additionalProperties": False,
        "required": ["conflict_id", "field_a", "field_b", "interpretations"],
        "properties": {
            "conflict_id": {"type": "string"},
            "field_a": {"type": "string"},
            "field_b": {"type": "string"},
            "interpretations": {"type": "array", "items": {"type": "string"}},
        },
    },
}

CLINICIAN_QUESTIONS_SCHEMA: dict[str, Any] = {
    "type": "array",
    "items": {
        "type": "object",
        "additionalProperties": False,
        "required": ["question_id", "question", "why_it_matters", "what_would_change"],
        "properties": {
            "question_id": {"type": "string"},
            "question": {"type": "string"},
            "why_it_matters": {"type": "string"},
            "what_would_change": {"type": "string"},
        },
    },
}

RESEARCH_PLAN_SCHEMA: dict[str, Any] = {
    "type": "object",
    "additionalProperties": False,
    "required": ["public_literature_tasks", "clinical_record_tasks"],
    "properties": {
        "public_literature_tasks": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["task_id", "task", "input_refs", "why_public_literature"],
                "properties": {
                    "task_id": {"type": "string"},
                    "task": {"type": "string"},
                    "input_refs": {"type": "array", "items": {"type": "string"}},
                    "why_public_literature": {"type": "string"},
                },
            },
        },
        "clinical_record_tasks": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["task_id", "task", "input_refs", "why_clinical_record"],
                "properties": {
                    "task_id": {"type": "string"},
                    "task": {"type": "string"},
                    "input_refs": {"type": "array", "items": {"type": "string"}},
                    "why_clinical_record": {"type": "string"},
                },
            },
        },
    },
}

MODEL_SYNTHESIS_CLAIMS_SCHEMA: dict[str, Any] = {
    "type": "array",
    "items": {
        "type": "object",
        "additionalProperties": False,
        "required": ["claim", "reason_no_citation", "needs_clinician"],
        "properties": {
            "claim": {"type": "string"},
            "reason_no_citation": {"type": "string"},
            "needs_clinician": {"type": "boolean", "enum": [True]},
        },
    },
}

EVIDENCE_MAP_SCHEMA: dict[str, Any] = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "urn:contextdesk:evidence-map:0.1",
    "title": "EvidenceMap",
    "type": "object",
    "additionalProperties": False,
    "required": [
        "case_summary",
        "explanations",
        "evidence_items",
        "cross_document_conflicts",
        "dossier_conflicts",
        "gaps",
        "clinician_questions",
        "research_plan",
        "model_synthesis_claims",
        "safety",
    ],
    "properties": {
        "case_summary": CASE_SUMMARY_SCHEMA,
        "explanations": EXPLANATION_SCHEMA,
        "evidence_items": EVIDENCE_ITEMS_SCHEMA,
        "cross_document_conflicts": CROSS_DOCUMENT_CONFLICTS_SCHEMA,
        "dossier_conflicts": DOSSIER_CONFLICTS_SCHEMA,
        "gaps": GAPS_SCHEMA,
        "clinician_questions": CLINICIAN_QUESTIONS_SCHEMA,
        "research_plan": RESEARCH_PLAN_SCHEMA,
        "model_synthesis_claims": MODEL_SYNTHESIS_CLAIMS_SCHEMA,
        "safety": SAFETY_SCHEMA,
    },
}


def schema_validator(schema: Mapping[str, Any] | None = None) -> Draft202012Validator:
    """A validator for the evidence-map schema, checking the schema itself first."""

    return _core_schema_validator(EVIDENCE_MAP_SCHEMA if schema is None else schema)


def schema_errors(instance: Any, schema: Mapping[str, Any] | None = None) -> list[str]:
    """All schema violations, in a stable path order."""

    return _core_schema_errors(instance, EVIDENCE_MAP_SCHEMA if schema is None else schema)


def validate_evidence_map(instance: Any) -> None:
    """Raise `SchemaValidationError` unless `instance` matches the schema."""

    errors = schema_errors(instance)
    if errors:
        raise SchemaValidationError(
            "evidence map does not match the schema:\n- " + "\n- ".join(errors)
        )


__all__ = [
    "CASE_SUMMARY_SCHEMA",
    "CLINICIAN_QUESTIONS_SCHEMA",
    "DOSSIER_CONFLICTS_SCHEMA",
    "EVIDENCE_MAP_SCHEMA",
    "MODEL_SYNTHESIS_CLAIMS_SCHEMA",
    "RESEARCH_PLAN_SCHEMA",
    "SchemaValidationError",
    "schema_errors",
    "schema_validator",
    "validate_evidence_map",
]
