"""T12 slice with a fake transport: lifecycle, verifier and receipt wire up."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from dirgha_science.labs.evidence import run_evidence_job
from dirgha_science.labs.lifecycle import LabRun, PipelineKind

PERSONAL = Path(__file__).resolve().parent
EXAMPLE_MAP = PERSONAL / "fixtures/responses/evidence-map.example.json"
FIXTURE_CORPUS = PERSONAL / "fixtures/corpus/synthetic-records.jsonl"


def _run() -> LabRun:
    return LabRun(pipeline_kind=PipelineKind.EVIDENCE)


def test_slice_done_with_fake_transport() -> None:
    raw = EXAMPLE_MAP.read_text(encoding="utf-8")

    def transport(prompt: str, corpus: Path) -> str:
        assert corpus.exists()
        return raw

    result = run_evidence_job(
        run=_run(), prompt_text="build the map", corpus_path=FIXTURE_CORPUS, transport=transport
    )
    assert result["status"] == "done"
    assert result["run"].state.value == "done"
    assert result["verify_report"]["passed"] is True
    states = [t.to_state.value for t in result["run"].history]
    assert states == ["policy_check", "running", "verifying", "done"]


def test_slice_failed_run_is_recorded_not_raised() -> None:
    def transport(prompt: str, corpus: Path) -> str:
        return "not json at all"

    result = run_evidence_job(
        run=_run(), prompt_text="x", corpus_path=FIXTURE_CORPUS, transport=transport
    )
    assert result["status"] == "failed"
    assert result["run"].state.value == "failed"
    assert "transport/parse" in result["run"].history[-1].reason


def test_slice_signs_receipt_when_key_given() -> None:
    cryptography = pytest.importorskip("cryptography")
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    from dirgha_science.labs.receipts import verify_receipt

    raw = EXAMPLE_MAP.read_text(encoding="utf-8")
    result = run_evidence_job(
        run=_run(),
        prompt_text="x",
        corpus_path=FIXTURE_CORPUS,
        transport=lambda prompt, corpus: raw,
        receipt_key=Ed25519PrivateKey.generate(),
    )
    assert result["status"] == "done"
    assert verify_receipt(result["receipt"]) is True
    json.dumps(result["receipt"])  # JSON-serializable artifact
