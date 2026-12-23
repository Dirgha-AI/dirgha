"""Molecule pipeline job: lifecycle -> SMILES validation -> ranking.

Drives one :class:`~spml_core.lifecycle.LabRun` through
``POLICY_CHECK -> RUNNING -> VERIFYING -> DONE``, validating each
candidate SMILES with the injected molecule backend (default
:class:`~spml_core.molecules.FakeBackend`, simulation-only) and
ranking the valid candidates with
:func:`~spml_core.molecules.rank_candidates`.

Fail-closed contract:

* ``run.pipeline_kind`` must be ``PipelineKind.MOLECULE``; anything
  else raises :class:`~spml_core.lifecycle.LifecycleError` (a
  ``ValueError``) *before* any transition, leaving the run untouched.
* One bad SMILES never crashes the run: candidates the backend
  rejects -- or that the backend raises on while validating -- are
  collected as ``rejected`` entries ``{"smiles": ..., "reason": ...}``
  and the remaining candidates proceed.
* A backend raising on fingerprints during ranking is fatal to the
  job (not to the caller): the run is transitioned
  ``VERIFYING -> FAILED`` with the error recorded in the transition
  reason, and a ``"failed"`` dict is returned instead of raising.

The summary on success is exactly::

    {"valid": <int count>, "rejected": [...], "ranked": [<smiles>, ...]}

with ``ranked`` holding SMILES strings in ranking order. Richer
aliases (``valid_candidates``, ``ranked_candidates``, ...) are
carried on the returned dict alongside ``status``/``run``/``summary``.
"""

from __future__ import annotations

from collections.abc import Iterable, Mapping
from typing import Any

from .lifecycle import LabRun, LabState, LifecycleError, PipelineKind
from .molecules import FakeBackend, MoleculeBackend, MoleculeCandidate, rank_candidates

__all__ = ["run_molecule_job"]


def _coerce_candidate(raw: Any) -> tuple[MoleculeCandidate | None, str, str | None]:
    """Coerce ``raw`` to a candidate; return ``(candidate, smiles, error)``.

    Accepts a :class:`MoleculeCandidate`, a plain SMILES ``str``, a
    mapping with ``smiles``/``name`` keys, or any object with a
    ``smiles`` attribute. On failure the candidate is ``None``,
    ``smiles`` is a display string for the rejected entry, and
    ``error`` is the rejection reason -- coercion itself never raises.
    """

    if isinstance(raw, MoleculeCandidate):
        return raw, raw.smiles, None
    if isinstance(raw, Mapping):
        smiles = raw.get("smiles")
        name = raw.get("name", "")
        smiles_display = smiles if isinstance(smiles, str) else repr(smiles)
    elif isinstance(raw, str):
        smiles, name, smiles_display = raw, "", raw
    elif hasattr(raw, "smiles"):
        smiles = getattr(raw, "smiles")
        name = getattr(raw, "name", "")
        smiles_display = smiles if isinstance(smiles, str) else repr(smiles)
    else:
        return (
            None,
            repr(raw),
            "invalid candidate: expected MoleculeCandidate or SMILES "
            f"string, got {type(raw).__name__}",
        )
    if name is None:
        name = ""
    try:
        return MoleculeCandidate(smiles=smiles, name=name), smiles_display, None
    except Exception as exc:  # noqa: BLE001 - reported as a rejection, not raised
        return None, smiles_display, f"invalid candidate: {exc}"


def run_molecule_job(
    run: LabRun,
    candidates: Iterable[Any],
    backend: MoleculeBackend | None = None,
    seed: int | str | None = 0,
) -> dict[str, Any]:
    """Run one molecule job on ``run``; return a result dict.

    ``run`` must be a MOLECULE-kind :class:`LabRun` in ``DRAFT``
    (the job performs the ``DRAFT -> POLICY_CHECK`` transition) or
    already in ``POLICY_CHECK``. On success the run ends in ``DONE``
    and the dict carries ``status="done"`` plus
    ``summary={"valid": int, "rejected": [...], "ranked": [smiles...]}``.
    If fingerprinting/ranking raises, the run ends in ``FAILED``
    (recorded in its history) and the dict carries
    ``status="failed"`` and ``error`` instead of raising; ``ranked``
    is then empty while ``valid``/``rejected`` reflect validation.
    """

    if not isinstance(run, LabRun):
        raise TypeError(f"run must be a LabRun, got {type(run).__name__}")
    if run.pipeline_kind != PipelineKind.MOLECULE:
        # Fail closed before any transition: LifecycleError is a
        # ValueError, and the run is left exactly as it was.
        raise LifecycleError(
            "molecule pipeline requires PipelineKind.MOLECULE, got "
            f"{run.pipeline_kind!r} (run {run.run_id!r})"
        )

    active_backend: MoleculeBackend = backend if backend is not None else FakeBackend()

    # Materialise candidates before transitioning, so an unusable
    # ``candidates`` argument leaves the run untouched.
    if isinstance(candidates, (str, MoleculeCandidate, Mapping)):
        raw_candidates = [candidates]
    elif candidates is None:
        raise TypeError("candidates must be an iterable of candidates, got None")
    else:
        try:
            raw_candidates = list(candidates)
        except TypeError as exc:
            raise TypeError(
                "candidates must be an iterable of candidates, got "
                f"{type(candidates).__name__}"
            ) from exc

    if run.state == LabState.DRAFT:
        run.transition(LabState.POLICY_CHECK, reason="molecule job submitted")
    elif run.state != LabState.POLICY_CHECK:
        raise LifecycleError(
            "molecule job requires a run in DRAFT or POLICY_CHECK, got "
            f"{run.state.value!r} (run {run.run_id!r})"
        )

    # ---- RUNNING: validate each candidate; one bad SMILES never
    # crashes the whole run -- it lands in ``rejected`` with a reason.
    run.transition(LabState.RUNNING, reason="validating candidate SMILES")
    valid_candidates: list[MoleculeCandidate] = []
    rejected: list[dict[str, str]] = []
    for raw in raw_candidates:
        candidate, smiles_display, error = _coerce_candidate(raw)
        if candidate is None:
            rejected.append({"smiles": smiles_display, "reason": error or "invalid candidate"})
            continue
        try:
            is_valid = active_backend.validate(candidate.smiles)
        except Exception as exc:  # noqa: BLE001 - per-candidate, recorded not raised
            rejected.append(
                {
                    "smiles": candidate.smiles,
                    "reason": (
                        f"invalid SMILES: backend validation raised "
                        f"{type(exc).__name__}: {exc}"
                    ),
                }
            )
            continue
        if is_valid:
            valid_candidates.append(candidate)
        else:
            rejected.append({"smiles": candidate.smiles, "reason": "invalid SMILES"})

    # ---- VERIFYING: rank the valid candidates. A backend raising
    # on fingerprints here fails the run (recorded), it does not
    # propagate as a crash.
    run.transition(
        LabState.VERIFYING,
        reason=f"ranking {len(valid_candidates)} valid candidate(s)",
    )
    try:
        ranked_candidates = rank_candidates(valid_candidates, backend=active_backend, seed=seed)
    except Exception as exc:  # noqa: BLE001 - recorded on the run as FAILED
        run.transition(LabState.FAILED, reason=f"fingerprint/ranking failed: {exc}")
        summary: dict[str, Any] = {
            "valid": len(valid_candidates),
            "rejected": rejected,
            "ranked": [],
        }
        return {
            "status": "failed",
            "state": run.state,
            "run": run,
            "summary": summary,
            "valid": summary["valid"],
            "rejected": rejected,
            "ranked": [],
            "valid_candidates": valid_candidates,
            "valid_smiles": [c.smiles for c in valid_candidates],
            "ranked_candidates": [],
            "error": str(exc),
            "error_type": type(exc).__name__,
        }

    ranked_smiles = [candidate.smiles for candidate in ranked_candidates]
    summary = {
        "valid": len(valid_candidates),
        "rejected": rejected,
        "ranked": ranked_smiles,
    }
    run.transition(
        LabState.DONE,
        reason=(
            f"valid={len(valid_candidates)} rejected={len(rejected)} "
            f"ranked={len(ranked_smiles)}"
        ),
    )
    return {
        "status": "done",
        "state": run.state,
        "run": run,
        "summary": summary,
        "valid": summary["valid"],
        "rejected": rejected,
        "ranked": ranked_smiles,
        "valid_candidates": valid_candidates,
        "valid_smiles": [c.smiles for c in valid_candidates],
        "ranked_candidates": ranked_candidates,
        "error": None,
    }
