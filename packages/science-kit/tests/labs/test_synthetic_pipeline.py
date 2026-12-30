"""Synthetic pipeline into the lifecycle: DONE payload, kind gate, failures."""

from __future__ import annotations

import copy
import hashlib
import json

import pytest

from dirgha_science.labs import synthetic_pipeline
from dirgha_science.labs.lifecycle import LabRun, LabState, PipelineKind
from dirgha_science.labs.synthetic import generate_composite
from dirgha_science.labs.synthetic_pipeline import run_synthetic_job


def _run(kind: PipelineKind = PipelineKind.SYNTHETIC_CLINICAL) -> LabRun:
    return LabRun(pipeline_kind=kind)


def _canonical_sha256(dossiers: list) -> str:
    canonical = json.dumps(
        dossiers, sort_keys=True, separators=(",", ":"), ensure_ascii=True
    ).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def test_done_transitions_and_payload() -> None:
    run = _run()
    result = run_synthetic_job(run, seed=42, n=3)

    assert result["status"] == "done"
    assert result["state"] == "done"
    assert result["run"] is run
    assert run.state is LabState.DONE
    assert [record.to_state.value for record in run.history] == [
        "policy_check",
        "running",
        "verifying",
        "done",
    ]
    assert result["count"] == 3
    assert result["dossier_ids"] == [
        "composite-42-0",
        "composite-42-1",
        "composite-42-2",
    ]
    assert result["sha256"] == _canonical_sha256(generate_composite(42, 3))
    assert result["dossiers"] == generate_composite(42, 3)
    json.dumps(result["dossiers"])  # JSON-serializable artifact


def test_determinism_same_seed_same_hash() -> None:
    first = run_synthetic_job(_run(), 7, 3)
    second = run_synthetic_job(_run(), 7, 3)
    assert first["status"] == second["status"] == "done"
    assert first["sha256"] == second["sha256"]
    assert first["dossier_ids"] == second["dossier_ids"]
    assert first["dossiers"] == second["dossiers"]

    different = run_synthetic_job(_run(), 8, 3)
    assert different["sha256"] != first["sha256"]


@pytest.mark.parametrize("kind", [PipelineKind.EVIDENCE, PipelineKind.MOLECULE])
def test_wrong_kind_raises_before_any_transition(kind: PipelineKind) -> None:
    run = _run(kind)
    with pytest.raises(ValueError, match="SYNTHETIC_CLINICAL"):
        run_synthetic_job(run, seed=1, n=1)
    assert run.state is LabState.DRAFT
    assert run.history == []


def test_n_zero_edge_is_done_with_empty_hash() -> None:
    run = _run()
    result = run_synthetic_job(run, seed=5, n=0)

    assert result["status"] == "done"
    assert run.state is LabState.DONE
    assert result["count"] == 0
    assert result["dossier_ids"] == []
    assert result["dossiers"] == []
    assert result["sha256"] == _canonical_sha256([])
    assert [record.to_state.value for record in run.history] == [
        "policy_check",
        "running",
        "verifying",
        "done",
    ]


def test_generator_failure_is_recorded_not_raised(monkeypatch) -> None:
    def boom(seed, n):
        raise RuntimeError("boom generator")

    monkeypatch.setattr(synthetic_pipeline, "generate_composite", boom)
    run = _run()
    result = run_synthetic_job(run, seed=1, n=2)  # must not raise

    assert result["status"] == "failed"
    assert result["state"] == "failed"
    assert result["run"] is run
    assert run.state is LabState.FAILED
    assert result["count"] == 0
    assert result["dossier_ids"] == []
    assert result["sha256"] is None
    assert "boom generator" in result["error"]
    assert run.history[-1].to_state is LabState.FAILED
    assert "boom generator" in run.history[-1].reason


def test_validation_failure_is_recorded_not_raised(monkeypatch) -> None:
    def invalid(seed, n):
        dossier = copy.deepcopy(generate_composite(seed, 1)[0])
        dossier["fictional"] = False
        return [dossier]

    monkeypatch.setattr(synthetic_pipeline, "generate_composite", invalid)
    run = _run()
    result = run_synthetic_job(run, seed=3, n=1)

    assert result["status"] == "failed"
    assert run.state is LabState.FAILED
    assert run.history[-1].from_state is LabState.VERIFYING
    assert run.history[-1].to_state is LabState.FAILED
    assert result["error"]


def test_identifier_scan_failure_is_recorded_not_raised(monkeypatch) -> None:
    def leaky(seed, n):
        dossier = copy.deepcopy(generate_composite(seed, 1)[0])
        dossier["documents"][0]["text"] += " contact: someone@example.com"
        return [dossier]

    monkeypatch.setattr(synthetic_pipeline, "generate_composite", leaky)
    run = _run()
    result = run_synthetic_job(run, seed=3, n=1)

    assert result["status"] == "failed"
    assert run.state is LabState.FAILED
    # Validator and/or explicit identifier scan both surface the hit.
    assert "someone@example.com" in result["error"]


def test_run_already_at_policy_check_proceeds() -> None:
    run = _run()
    run.transition(LabState.POLICY_CHECK, reason="submitted by caller")
    result = run_synthetic_job(run, seed=9, n=1)

    assert result["status"] == "done"
    assert [record.to_state.value for record in run.history] == [
        "policy_check",
        "running",
        "verifying",
        "done",
    ]
