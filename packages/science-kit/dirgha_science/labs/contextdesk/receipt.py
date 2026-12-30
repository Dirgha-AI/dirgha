"""Signed run receipts and a pseudonymous FHIR-lite bundle.

A receipt binds a run's inputs and outputs by hash under an Ed25519 signature
over canonical JSON (RFC 8785-style: sorted keys, compact separators), so any
auditor can re-derive the hashes and verify the signature offline.

The FHIR-lite bundle is an interoperability export only: Provenance and
DocumentReference resources over hashes. It never contains Condition,
DiagnosticReport or any diagnosis, and identifiers are pseudonymous.
"""

from __future__ import annotations

import base64
import hashlib
import json
from typing import Any

ALGORITHM = "Ed25519"


def _ed25519():
    """Lazy import: the base venv does not ship cryptography (installs frozen)."""

    from cryptography.hazmat.primitives.asymmetric.ed25519 import (
        Ed25519PrivateKey,
        Ed25519PublicKey,
    )

    return Ed25519PrivateKey, Ed25519PublicKey


def canonical_json(payload: Any) -> bytes:
    return json.dumps(
        payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def build_receipt(
    *,
    run_id: str,
    model: str,
    manifest_sha256: str,
    evidence_map: dict[str, Any],
    verify_report: dict[str, Any] | None,
    private_key,
) -> dict[str, Any]:
    payload = {
        "run_id": run_id,
        "model": model,
        "manifest_sha256": manifest_sha256,
        "evidence_map_sha256": sha256_hex(canonical_json(evidence_map)),
        "verify_report_sha256": sha256_hex(canonical_json(verify_report))
        if verify_report is not None
        else None,
        "evidence_items": len(evidence_map.get("evidence_items", [])),
        "algorithm": ALGORITHM,
    }
    signature = private_key.sign(canonical_json(payload))
    public = private_key.public_key()
    raw_public = public.public_bytes_raw()
    return {
        "payload": payload,
        "signature": base64.b64encode(signature).decode("ascii"),
        "public_key": base64.b64encode(raw_public).decode("ascii"),
        "algorithm": ALGORITHM,
    }


def verify_receipt(receipt: dict[str, Any]) -> bool:
    """Verify a ContextDesk receipt via the canonical verifier.

    The historical embedded-key fallback is kept for compatibility; trust
    store callers should use ``dirgha_science.receipts.verify_for_ingest``.
    """

    from ...receipts import verify_receipt as _verify_canonical

    try:
        return _verify_canonical(receipt, trust_embedded_key=True).ok
    except Exception:  # noqa: BLE001 - any malformed receipt is simply invalid
        return False


def fhir_lite_bundle(
    *,
    run_id: str,
    pseudonym: str,
    evidence_map: dict[str, Any],
    receipt_sha256: str,
    recorded: str,
) -> dict[str, Any]:
    """FHIR R4-shaped lite bundle: Provenance + DocumentReference over hashes.

    Validator-informed shape (see sancho-labs audit 2026-12-14): Provenance
    requires `recorded` (1..1) and DocumentReference requires `content`.
    The attachment carries the receipt hash as its data - the export stays
    hash-only; the evidence map itself never travels in the bundle.
    """

    attachment_data = base64.b64encode(receipt_sha256.encode("ascii")).decode("ascii")
    # Deterministic valid UUIDs (validator requires fullUrl on entries and
    # absolute references; verified live against HL7 validator_cli 7.0.10
    # + ndhm.in#6.5.0 — urn:uuid values must be real lowercase UUIDs).
    import uuid as _uuid

    def _urn(kind: str, key: str) -> str:
        return f"urn:uuid:{_uuid.uuid5(_uuid.NAMESPACE_URL, f'sancho-labs:{kind}:{key}') }"

    doc_ref = _urn("document", run_id)
    patient_ref = f"urn:uuid:patient-{pseudonym}"  # readable pseudonym URN (not an entry fullUrl)
    provenance_ref = _urn("provenance", run_id)
    # ndhm.in#6.5.0 types Provenance.entity.role as a simple code value
    # (verified live against validator_cli 7.0.10; a CodeableConcept object
    # fails with "must be a simple value, not an Object").
    entity_role = "derivation"
    return {
        "resourceType": "Bundle",
        "type": "collection",
        "id": f"sancho-run-{run_id}",
        "entry": [
            {
                "fullUrl": provenance_ref,
                "resource": {
                    "resourceType": "Provenance",
                    "id": f"provenance-{run_id}",
                    "target": [{"reference": doc_ref}],
                    "recorded": recorded,
                    "agent": [{"who": {"display": "Sancho Personal Medical Lab"}}],
                    "entity": [
                        {
                            "role": entity_role,
                            "what": {"display": f"evidence-map sha256:{sha256_hex(canonical_json(evidence_map))}"},
                        },
                        {
                            "role": entity_role,
                            "what": {"display": f"receipt sha256:{receipt_sha256}"},
                        },
                    ],
                },
            },
            {
                "fullUrl": doc_ref,
                "resource": {
                    "resourceType": "DocumentReference",
                    "id": run_id,
                    "status": "current",
                    "subject": {"reference": patient_ref},
                    "description": "Cited evidence map for clinician review (fictional composite dossier).",
                    "content": [
                        {
                            "attachment": {
                                "contentType": "text/plain",
                                "data": attachment_data,
                                "title": "receipt-sha256 (hash-only export; evidence map not included)",
                            }
                        }
                    ],
                },
            },
        ],
    }
