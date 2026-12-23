"""Tests for run_molecule_job: lifecycle wiring for the molecule pipeline."""

from __future__ import annotations

import pytest

from dirgha_science.labs.lifecycle import LabRun, LabState, LifecycleError, PipelineKind
from dirgha_science.labs.molecule_pipeline import run_molecule_job
from dirgha_science.labs.molecules import FakeBackend, MoleculeCandidate, rank_candidates

VALID = [
    MoleculeCandidate(smiles="CCO", name="ethanol"),
    MoleculeCandidate(smiles="CCN", name="ethylamine"),
    MoleculeCandidate(smiles="c1ccccc1", name="benzene"),
]


def make_run(kind: PipelineKind = PipelineKind.MOLECULE) -> LabRun:
    return LabRun(pipeline_kind=kind)


def states_of(run: LabRun) -> list[str]:
    return [record.to_state.value for record in run.history]


# --- happy path / mixed valid+invalid -----------------------------------------


def test_mixed_valid_invalid_done_with_rejected_reasons():
    run = make_run()
    candidates = [
        MoleculeCandidate("CCO", "ethanol"),
        MoleculeCandidate("not a smiles!!", "junk"),
        MoleculeCandidate("CCN", "ethylamine"),
        MoleculeCandidate("((C", "unbalanced"),
        MoleculeCandidate("c1ccccc1", "benzene"),
    ]

    result = run_molecule_job(run, candidates)

    assert result["status"] == "done"
    assert result["run"] is run
    assert run.state is LabState.DONE
    assert states_of(run) == ["policy_check", "running", "verifying", "done"]

    summary = result["summary"]
    assert set(summary) == {"valid", "rejected", "ranked"}
    assert summary["valid"] == 3
    assert set(summary["ranked"]) == {"CCO", "CCN", "c1ccccc1"}
    assert len(summary["ranked"]) == 3
    assert all(isinstance(smiles, str) for smiles in summary["ranked"])

    # Invalid candidates are collected in input order, each with a reason.
    assert [entry["smiles"] for entry in summary["rejected"]] == ["not a smiles!!", "((C"]
    for entry in summary["rejected"]:
        assert set(entry) == {"smiles", "reason"}
        assert entry["reason"]
        assert "invalid" in entry["reason"].lower()
    assert result["error"] is None


def test_all_valid_ranked_matches_rank_candidates_with_default_backend():
    run = make_run()
    result = run_molecule_job(run, VALID)

    assert result["status"] == "done"
    assert result["summary"]["valid"] == 3
    assert result["summary"]["rejected"] == []
    expected = [c.smiles for c in rank_candidates(VALID, backend=FakeBackend(), seed=0)]
    assert result["summary"]["ranked"] == expected
    assert [c.smiles for c in result["ranked_candidates"]] == expected


def test_explicit_backend_is_used_for_validation_and_ranking():
    class OnlyCCOBackend:
        def validate(self, smiles: str) -> bool:
            return smiles == "CCO"

        def fingerprints(self, smiles: str) -> list[int]:
            return [0, 0, 0]

    run = make_run()
    result = run_molecule_job(run, VALID, backend=OnlyCCOBackend(), seed=0)

    assert result["status"] == "done"
    assert result["summary"]["valid"] == 1
    assert result["summary"]["ranked"] == ["CCO"]
    assert [e["smiles"] for e in result["summary"]["rejected"]] == ["CCN", "c1ccccc1"]


def test_empty_candidates_done_with_empty_summary():
    run = make_run()
    result = run_molecule_job(run, [])

    assert result["status"] == "done"
    assert run.state is LabState.DONE
    assert result["summary"] == {"valid": 0, "rejected": [], "ranked": []}
    assert states_of(run) == ["policy_check", "running", "verifying", "done"]


def test_plain_string_candidates_accepted():
    run = make_run()
    result = run_molecule_job(run, ["CCO", "C C", "CCN"])

    assert result["status"] == "done"
    assert result["summary"]["valid"] == 2
    assert set(result["summary"]["ranked"]) == {"CCO", "CCN"}
    assert [e["smiles"] for e in result["summary"]["rejected"]] == ["C C"]


def test_run_already_in_policy_check_proceeds():
    run = make_run()
    run.transition(LabState.POLICY_CHECK, reason="pre-checked")

    result = run_molecule_job(run, VALID)

    assert result["status"] == "done"
    assert states_of(run) == ["policy_check", "running", "verifying", "done"]


# --- determinism ---------------------------------------------------------------


def test_deterministic_for_same_seed_and_input_order_independent():
    first = run_molecule_job(make_run(), VALID, seed=7)
    second = run_molecule_job(make_run(), list(reversed(VALID)), seed=7)

    assert first["status"] == second["status"] == "done"
    assert first["summary"]["ranked"] == second["summary"]["ranked"]
    # Repeatability: a fresh run with the original order agrees again.
    third = run_molecule_job(make_run(), VALID, seed=7)
    assert third["summary"]["ranked"] == first["summary"]["ranked"]


# --- wrong pipeline kind: fail closed before any transition --------------------


@pytest.mark.parametrize("kind", [PipelineKind.EVIDENCE, PipelineKind.SYNTHETIC_CLINICAL])
def test_wrong_kind_raises_valueerror_before_any_transition(kind):
    run = make_run(kind)

    with pytest.raises(ValueError):
        run_molecule_job(run, VALID)

    assert run.state is LabState.DRAFT
    assert run.history == []


def test_wrong_kind_error_is_lifecycle_error_value_error():
    assert issubclass(LifecycleError, ValueError)
    run = make_run(PipelineKind.EVIDENCE)
    with pytest.raises(LifecycleError, match="MOLECULE"):
        run_molecule_job(run, VALID)
    assert run.history == []


def test_run_past_policy_check_raises_and_is_left_untouched():
    run = make_run()
    run.transition(LabState.POLICY_CHECK)
    run.transition(LabState.RUNNING)
    history_before = list(run.history)

    with pytest.raises(LifecycleError):
        run_molecule_job(run, VALID)

    assert run.state is LabState.RUNNING
    assert run.history == history_before


# --- backend failures ----------------------------------------------------------


def test_fingerprint_backend_raise_lands_failed_recorded_not_raised():
    class ExplodingFingerprintBackend:
        def validate(self, smiles: str) -> bool:
            return True

        def fingerprints(self, smiles: str) -> list[int]:
            raise RuntimeError("fingerprint boom")

    run = make_run()
    result = run_molecule_job(run, VALID, backend=ExplodingFingerprintBackend())

    assert result["status"] == "failed"
    assert run.state is LabState.FAILED
    assert states_of(run) == ["policy_check", "running", "verifying", "failed"]
    assert "fingerprint boom" in result["error"]
    assert "fingerprint boom" in run.history[-1].reason
    assert run.history[-1].from_state is LabState.VERIFYING
    # Validation results are still visible; nothing was ranked.
    assert result["summary"]["valid"] == len(VALID)
    assert result["summary"]["rejected"] == []
    assert result["summary"]["ranked"] == []


def test_validate_raising_on_one_candidate_rejects_it_not_the_run():
    fake = FakeBackend()

    class FlakyValidateBackend:
        def validate(self, smiles: str) -> bool:
            if smiles == "C!":
                raise ValueError("backend choked on C!")
            return fake.validate(smiles)

        def fingerprints(self, smiles: str) -> list[int]:
            return fake.fingerprints(smiles)

    run = make_run()
    candidates = [
        MoleculeCandidate("CCO", "ethanol"),
        MoleculeCandidate("C!", "explodes"),
        MoleculeCandidate("CCN", "ethylamine"),
    ]
    result = run_molecule_job(run, candidates, backend=FlakyValidateBackend())

    assert result["status"] == "done"
    assert run.state is LabState.DONE
    assert result["summary"]["valid"] == 2
    assert set(result["summary"]["ranked"]) == {"CCO", "CCN"}
    rejected = result["summary"]["rejected"]
    assert [e["smiles"] for e in rejected] == ["C!"]
    assert "backend choked on C!" in rejected[0]["reason"]


def test_unusable_candidate_objects_collected_not_crash():
    run = make_run()
    candidates = [MoleculeCandidate("CCO", "ethanol"), "", None, 42]
    result = run_molecule_job(run, candidates)

    assert result["status"] == "done"
    assert result["summary"]["valid"] == 1
    assert result["summary"]["ranked"] == ["CCO"]
    assert len(result["summary"]["rejected"]) == 3
    for entry in result["summary"]["rejected"]:
        assert entry["reason"]
