"""Structural checker for FHIR-lite bundles -- NOT the NRCeS validator.

This module guards the interoperability-export shape emitted by
``fhir_lite_bundle`` in sancho-personal-lab's ``contextdesk/receipt.py``
(referenced read-only; nothing here imports it): a ``Bundle`` of type
``collection`` containing only ``Provenance`` and ``DocumentReference``
resources over hashes, with a pseudonymous ``Patient/composite-*`` or ``urn:uuid:patient-composite-*`` (validator-clean absolute form)
subject. That generator's own contract is that the export "never
contains Condition, DiagnosticReport or any diagnosis, and identifiers
are pseudonymous"; ``check_bundle`` turns that contract into checks.

Honest scope limits:

* This is a small structural/literal checker written for this export
  shape. It is **not** India's NRCeS FHIR validator, nor any official
  FHIR validator: it does not validate FHIR R4/R5 profiles,
  StructureDefinitions, terminology bindings, or full cardinality.
* Passing (an empty violation list) means only that none of the checks
  below fired. It is not a clinical-safety claim and not evidence of
  NRCeS/FHIR conformance.
* Checks performed: top-level ``resourceType Bundle`` / ``type
  collection``; entries are ``Provenance``/``DocumentReference`` only
  (``Condition`` and ``DiagnosticReport`` are named forbidden types,
  and an ``Observation`` carrying values -- ``value[x]`` fields,
  including inside ``component`` -- is called out specifically);
  no diagnosis-ish or treatment-recommendation literals in any string
  key/value; and any ``subject.reference`` present (required on
  ``DocumentReference``) matches ``Patient/composite-*`` or ``urn:uuid:patient-composite-*`` (validator-clean absolute form).

Fail-closed behaviour: malformed shapes produce violations rather than
raising, and every violation found is collected instead of stopping at
the first, so callers can treat a non-empty result as "do not export".
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from typing import Any

__all__ = [
    "ALLOWED_RESOURCE_TYPES",
    "FORBIDDEN_RESOURCE_TYPES",
    "check_bundle",
]

ALLOWED_RESOURCE_TYPES = frozenset({"Provenance", "DocumentReference"})
FORBIDDEN_RESOURCE_TYPES = frozenset({"Condition", "DiagnosticReport"})

_PSEUDONYMOUS_SUBJECT_RE = re.compile(r"^(Patient/composite-[A-Za-z0-9._-]+|urn:uuid:patient-composite-[A-Za-z0-9._-]+)$")
_DIAGNOSIS_LITERAL_RE = re.compile(r"diagnos", re.IGNORECASE)
_TREATMENT_RECOMMENDATION_RE = re.compile(r"treatment\s+recommendations?", re.IGNORECASE)
_OBSERVATION_VALUE_KEY_RE = re.compile(r"^value($|[A-Z])")


def _preview(text: str) -> str:
    return repr(text if len(text) <= 80 else text[:77] + "...")


def _check_literal(text: str, location: str, violations: list[str]) -> None:
    if _DIAGNOSIS_LITERAL_RE.search(text):
        violations.append(
            f"forbidden diagnosis-ish literal ('diagnos*') at {location}: {_preview(text)}"
        )
    if _TREATMENT_RECOMMENDATION_RE.search(text):
        violations.append(
            f"forbidden 'treatment recommendation' literal at {location}: {_preview(text)}"
        )


def _walk_literals(
    node: Any, path: str, violations: list[str], *, key_name: str | None = None
) -> None:
    """Recursively scan every string key/value for forbidden literals.

    Values of ``resourceType`` keys are skipped: type identifiers are
    checked separately, and ``DiagnosticReport`` would otherwise be
    reported twice (once as a forbidden type, once as a literal).
    """

    if isinstance(node, Mapping):
        for key, value in node.items():
            child_path = f"{path}.{key}" if isinstance(key, str) else f"{path}[{key!r}]"
            if isinstance(key, str):
                _check_literal(key, f"{path} (key)", violations)
            _walk_literals(
                value,
                child_path,
                violations,
                key_name=key if isinstance(key, str) else None,
            )
    elif isinstance(node, (list, tuple)):
        for index, item in enumerate(node):
            _walk_literals(item, f"{path}[{index}]", violations)
    elif isinstance(node, str):
        if key_name != "resourceType":
            _check_literal(node, path, violations)


def _has_observation_values(node: Any) -> bool:
    """True if any ``value[x]`` key occurs anywhere in ``node``."""

    if isinstance(node, Mapping):
        return any(
            (isinstance(key, str) and _OBSERVATION_VALUE_KEY_RE.match(key))
            or _has_observation_values(value)
            for key, value in node.items()
        )
    if isinstance(node, (list, tuple)):
        return any(_has_observation_values(item) for item in node)
    return False


def _check_subject(resource: Mapping[str, Any], where: str, violations: list[str]) -> None:
    if "subject" not in resource:
        if resource.get("resourceType") == "DocumentReference":
            violations.append(
                f"{where}.subject.reference must match the pseudonymous "
                f"'Patient/composite-*' pattern; DocumentReference subject is missing"
            )
        return
    subject = resource["subject"]
    reference = subject.get("reference") if isinstance(subject, Mapping) else None
    if not isinstance(reference, str) or not _PSEUDONYMOUS_SUBJECT_RE.match(reference):
        violations.append(
            f"{where}.subject.reference must match the pseudonymous "
            f"'Patient/composite-*' pattern, got {reference!r}"
        )


def _check_entry(entry: Any, index: int, violations: list[str]) -> None:
    where = f"entry[{index}]"
    if not isinstance(entry, Mapping):
        violations.append(f"{where} must be an object with a resource, got {entry!r}")
        return
    resource = entry.get("resource")
    if not isinstance(resource, Mapping):
        violations.append(f"{where}.resource must be an object, got {resource!r}")
        return

    resource_type = resource.get("resourceType")
    if not isinstance(resource_type, str) or not resource_type:
        violations.append(
            f"{where}.resource.resourceType must be 'Provenance' or "
            f"'DocumentReference', got {resource_type!r}"
        )
    elif resource_type in FORBIDDEN_RESOURCE_TYPES:
        violations.append(
            f"{where}.resource.resourceType is the forbidden type {resource_type!r}; "
            f"only Provenance and DocumentReference are allowed"
        )
    elif resource_type == "Observation" and _has_observation_values(resource):
        violations.append(
            f"{where}.resource.resourceType is 'Observation' with values, which is "
            f"forbidden; only Provenance and DocumentReference are allowed"
        )
    elif resource_type not in ALLOWED_RESOURCE_TYPES:
        violations.append(
            f"{where}.resource.resourceType {resource_type!r} is not allowed; "
            f"only Provenance and DocumentReference are permitted"
        )

    _check_subject(resource, f"{where}.resource", violations)


def check_bundle(bundle: dict) -> list[str]:
    """Return structural violations in a FHIR-lite ``bundle`` ([] = clean).

    Mirrors the shape of ``fhir_lite_bundle`` in sancho-personal-lab:
    ``resourceType: Bundle``, ``type: collection``, entries holding only
    ``Provenance``/``DocumentReference`` resources, and a
    ``Patient/composite-*`` or ``urn:uuid:patient-composite-*`` (validator-clean absolute form) pseudonymous subject. This is a structural
    checker only, NOT the NRCeS validator -- see the module docstring.
    """

    violations: list[str] = []
    if not isinstance(bundle, Mapping):
        return [f"bundle must be an object with resourceType 'Bundle', got {bundle!r}"]

    resource_type = bundle.get("resourceType")
    if resource_type != "Bundle":
        violations.append(f"resourceType must be 'Bundle', got {resource_type!r}")

    bundle_type = bundle.get("type")
    if bundle_type != "collection":
        violations.append(f"type must be 'collection', got {bundle_type!r}")

    entry = bundle.get("entry")
    if not isinstance(entry, list):
        violations.append(
            f"entry must be a list of Provenance/DocumentReference entries, got {entry!r}"
        )
    elif not entry:
        violations.append(
            "entry must not be empty; expected Provenance and DocumentReference entries"
        )
    else:
        for index, item in enumerate(entry):
            _check_entry(item, index, violations)

    _walk_literals(bundle, "bundle", violations)
    return violations
