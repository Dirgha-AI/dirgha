"""The evidence-map output schema: the single source of truth.

Every consumer (CLI replay, eval, tests, docs) validates against
`EVIDENCE_MAP_SCHEMA`; nothing hand-copies the shape.

The definition now lives in two modules, re-exported here so every existing
import keeps working:

* ``schemas_core`` - the citation and safety contract every evidence map
  shares, plus a domain-neutral map for generic research runs.
* ``schemas_clinical`` - the dossier sections, composed with the core parts
  into ``EVIDENCE_MAP_SCHEMA``. Its ``$id`` and its values are unchanged by
  the split, so artifacts validated before it keep validating after it.
"""

from __future__ import annotations

from .schemas_clinical import (
    CASE_SUMMARY_SCHEMA,
    CLINICIAN_QUESTIONS_SCHEMA,
    DOSSIER_CONFLICTS_SCHEMA,
    EVIDENCE_MAP_SCHEMA,
    MODEL_SYNTHESIS_CLAIMS_SCHEMA,
    RESEARCH_PLAN_SCHEMA,
    schema_errors,
    schema_validator,
    validate_evidence_map,
)
from .schemas_core import (
    CORE_EVIDENCE_ITEMS_SCHEMA,
    CORE_EVIDENCE_MAP_SCHEMA_ID,
    CORE_EVIDENCE_SECTIONS,
    CORE_EXPLANATIONS_SCHEMA,
    CROSS_DOCUMENT_CONFLICTS_SCHEMA,
    EVIDENCE_ITEMS_SCHEMA,
    EXPECTED_SAFETY_LITERALS,
    EXPLANATION_SCHEMA,
    GAPS_SCHEMA,
    SAFETY_SCHEMA,
    SECTION_VALUES,
    STUDY_TYPE_VALUES,
    SchemaValidationError,
    core_evidence_map_schema,
    validate_core_evidence_map,
    validate_safety_literals,
)

__all__ = [
    "CASE_SUMMARY_SCHEMA",
    "CLINICIAN_QUESTIONS_SCHEMA",
    "CORE_EVIDENCE_ITEMS_SCHEMA",
    "CORE_EVIDENCE_MAP_SCHEMA_ID",
    "CORE_EVIDENCE_SECTIONS",
    "CORE_EXPLANATIONS_SCHEMA",
    "CROSS_DOCUMENT_CONFLICTS_SCHEMA",
    "DOSSIER_CONFLICTS_SCHEMA",
    "EVIDENCE_ITEMS_SCHEMA",
    "EVIDENCE_MAP_SCHEMA",
    "EXPECTED_SAFETY_LITERALS",
    "EXPLANATION_SCHEMA",
    "GAPS_SCHEMA",
    "MODEL_SYNTHESIS_CLAIMS_SCHEMA",
    "RESEARCH_PLAN_SCHEMA",
    "SAFETY_SCHEMA",
    "SECTION_VALUES",
    "STUDY_TYPE_VALUES",
    "SchemaValidationError",
    "core_evidence_map_schema",
    "schema_errors",
    "schema_validator",
    "validate_core_evidence_map",
    "validate_evidence_map",
    "validate_safety_literals",
]
