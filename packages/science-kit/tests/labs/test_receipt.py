"""Receipts verify offline; tampering fails; FHIR-lite carries no clinical content."""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

Ed25519PrivateKey = pytest.importorskip(
    "cryptography.hazmat.primitives.asymmetric.ed25519"
).Ed25519PrivateKey

from dirgha_science.labs.contextdesk.receipt import build_receipt, fhir_lite_bundle, verify_receipt

REPO_ROOT = Path(__file__).resolve().parent
EXAMPLE = REPO_ROOT / "fixtures" / "responses" / "evidence-map.example.json"


def _receipt() -> tuple[dict, dict]:
    evidence_map = json.loads(EXAMPLE.read_text(encoding="utf-8"))
    key = Ed25519PrivateKey.generate()
    receipt = build_receipt(
        run_id="run-test-1",
        model="opencode/subq-savant-1.4-free",
        manifest_sha256="abc123",
        evidence_map=evidence_map,
        verify_report={"passed": True},
        private_key=key,
    )
    return receipt, evidence_map


def test_receipt_verifies_and_tampering_fails() -> None:
    receipt, _ = _receipt()
    assert verify_receipt(receipt) is True
    tampered = copy.deepcopy(receipt)
    tampered["payload"]["evidence_items"] = 999
    assert verify_receipt(tampered) is False
    broken = copy.deepcopy(receipt)
    broken["signature"] = "not-base64!!"
    assert verify_receipt(broken) is False


def test_fhir_lite_bundle_has_no_clinical_content() -> None:
    receipt, evidence_map = _receipt()
    bundle = fhir_lite_bundle(
        run_id="run-test-1",
        pseudonym="composite-001",
        evidence_map=evidence_map,
        receipt_sha256="deadbeef",
        recorded="2026-12-14T00:00:00Z",
    )
    types = [entry["resource"]["resourceType"] for entry in bundle["entry"]]
    assert "Condition" not in types
    assert "DiagnosticReport" not in types
    prov = bundle["entry"][0]["resource"]
    assert prov["recorded"] == "2026-12-14T00:00:00Z"
    docref = bundle["entry"][1]["resource"]
    assert docref["content"][0]["attachment"]["data"]
    text = json.dumps(bundle).lower()
    assert "diagnos" not in text.replace("diagnosticreport", "")
