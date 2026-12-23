"""Synthetic clinical pipeline wired into the experiment lifecycle.

Drives a :class:`LabRun` through::

    POLICY_CHECK -> RUNNING -> VERIFYING -> DONE

``RUNNING`` generates deterministic synthetic composite dossiers via
:func:`spml_core.synthetic.generate_composite`. ``VERIFYING`` re-validates
each dossier with contextdesk's ``validate_dossier`` (loaded through the
same loader pattern as ``synthetic``) plus an identifier scan
(``find_identifier_hits`` when available); when contextdesk is not
importable, the mirrored check from ``synthetic`` and a local
identifier-pattern scan apply instead.

Wrong pipeline kind fails closed with ``ValueError`` before any
transition. Generation/validation failures are recorded on the run
(``FAILED`` state and history reason) and returned, never raised.
"""

from __future__ import annotations

import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any

from dirgha_science.labs import synthetic as _synthetic
from dirgha_science.labs.lifecycle import LabState, PipelineKind
from dirgha_science.labs.synthetic import _load_validate_dossier, _mirror_validate, generate_composite

__all__ = ["run_synthetic_job"]

CONTEXTDESK_SRC: Path = _synthetic.CONTEXTDESK_SRC

_ORIGINAL_GENERATE_COMPOSITE = generate_composite

# Local fallback mirroring contextdesk's identifier patterns, used only
# when ``find_identifier_hits`` itself is not importable.
_FALLBACK_IDENTIFIER_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("email", re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")),
    ("phone_in", re.compile(r"(?<!\d)(?:\+91[-\s]?)?[6-9]\d{9}(?!\d)")),
    ("phone_us", re.compile(r"(?<!\d)\(?\d{3}\)?[-\s]\d{3}[-\s]\d{4}(?!\d)")),
    ("aadhaar_like", re.compile(r"(?<!\d)\d{4}\s\d{4}\s\d{4}(?!\d)")),
    ("long_digit_id", re.compile(r"(?<!\d)\d{12,}(?!\d)")),
)


def _resolve_generator():
    """Resolve ``generate_composite`` at call time.

    Honours monkeypatching of either ``synthetic_pipeline.generate_composite``
    (the name used here) or ``synthetic.generate_composite`` (the source).
    """

    candidate = globals().get("generate_composite")
    if candidate is not None and candidate is not _ORIGINAL_GENERATE_COMPOSITE:
        return candidate
    synthetic_candidate = getattr(_synthetic, "generate_composite", None)
    if synthetic_candidate is not None and synthetic_candidate is not _ORIGINAL_GENERATE_COMPOSITE:
        return synthetic_candidate
    return candidate if candidate is not None else _ORIGINAL_GENERATE_COMPOSITE


def _load_find_identifier_hits():
    """Return contextdesk's ``find_identifier_hits`` if importable, else None.

    Same loader pattern as ``synthetic._load_validate_dossier``: plain
    import first, then the interim ``sys.path`` insertion.
    """

    try:
        from contextdesk.dossier import find_identifier_hits

        return find_identifier_hits
    except Exception:  # noqa: BLE001 - fall back to local patterns below
        pass
    try:
        if str(CONTEXTDESK_SRC) not in sys.path:
            sys.path.insert(0, str(CONTEXTDESK_SRC))
        from contextdesk.dossier import find_identifier_hits

        return find_identifier_hits
    except Exception:  # noqa: BLE001 - local identifier scan applies instead
        return None


def _fallback_identifier_hits(value: Any) -> list[str]:
    hits: list[str] = []

    def walk(node: Any, path: str) -> None:
        if isinstance(node, str):
            for name, pattern in _FALLBACK_IDENTIFIER_PATTERNS:
                match = pattern.search(node)
                if match:
                    hits.append(f"{path}: {name} pattern matched {match.group(0)!r}")
        elif isinstance(node, dict):
            for key, item in node.items():
                walk(item, f"{path}.{key}")
        elif isinstance(node, (list, tuple)):
            for index, item in enumerate(node):
                walk(item, f"{path}[{index}]")

    walk(value, "dossier")
    return hits


def _revalidate(dossier: Any) -> None:
    """Re-validate one dossier and identifier-scan it (fail closed)."""

    if not isinstance(dossier, dict):
        raise ValueError(f"dossier must be a dict, got {type(dossier).__name__}")
    validate_dossier = _load_validate_dossier()
    if validate_dossier is not None:
        validate_dossier(dossier)
    else:
        _mirror_validate(dossier)
    find_identifier_hits = _load_find_identifier_hits()
    if find_identifier_hits is not None:
        hits = find_identifier_hits(dossier)
    else:
        hits = _fallback_identifier_hits(dossier)
    if hits:
        raise ValueError(
            "identifier scan hits: " + "; ".join(str(hit) for hit in hits)
        )


def _require_synthetic_kind(run: Any) -> PipelineKind:
    raw = getattr(run, "pipeline_kind", None)
    if raw is None:
        raw = getattr(run, "kind", None)
    kind: Any = raw
    if isinstance(raw, str) and not isinstance(raw, PipelineKind):
        cleaned = raw.strip().replace("-", "_")
        kind = None
        if cleaned:
            try:
                kind = PipelineKind[cleaned.upper()]
            except KeyError:
                try:
                    kind = PipelineKind(cleaned.lower())
                except ValueError:
                    kind = None
    if kind is not PipelineKind.SYNTHETIC_CLINICAL:
        raise ValueError(
            "run_synthetic_job requires PipelineKind.SYNTHETIC_CLINICAL, "
            f"got {raw!r}"
        )
    return kind


def _failed_result(run: Any, stage: str, exc: Exception) -> dict[str, Any]:
    try:
        run.transition(LabState.FAILED, reason=f"synthetic {stage} failed: {exc}")
    except Exception:  # noqa: BLE001 - terminal/illegal states cannot move to FAILED
        pass
    return {
        "status": "failed",
        "state": LabState.FAILED.value,
        "run": run,
        "stage": stage,
        "count": 0,
        "dossier_ids": [],
        "sha256": None,
        "dossiers": [],
        "error": str(exc),
    }


def run_synthetic_job(run, seed, n) -> dict[str, Any]:
    """Run one synthetic clinical job on ``run``; return a result dict.

    Requires ``PipelineKind.SYNTHETIC_CLINICAL`` (else ``ValueError``
    before any transition). Starts from ``DRAFT`` (or ``POLICY_CHECK`` /
    ``RUNNING`` if the caller already advanced the run), transitions
    ``POLICY_CHECK -> RUNNING`` to generate, ``VERIFYING`` to re-validate
    and identifier-scan every dossier, then ``DONE`` with ``count``,
    ``dossier_ids`` and ``sha256`` of the canonical JSON of the dossiers
    (``json.dumps(..., sort_keys=True, separators=(",", ":"),
    ensure_ascii=True)`` encoded as UTF-8). Generation/validation
    failures land the run in ``FAILED`` and are returned, not raised.
    """

    _require_synthetic_kind(run)

    if run.state == LabState.DRAFT:
        run.transition(LabState.POLICY_CHECK, reason="synthetic clinical job submitted")
    elif run.state not in (LabState.POLICY_CHECK, LabState.RUNNING):
        # VERIFYING/DONE/FAILED: let the lifecycle fail closed unchanged.
        run.transition(LabState.POLICY_CHECK, reason="synthetic clinical job submitted")

    stage = "generation"
    try:
        if run.state == LabState.POLICY_CHECK:
            run.transition(LabState.RUNNING, reason="synthetic generation running")
        dossiers = list(_resolve_generator()(seed, n))

        stage = "validation"
        if run.state == LabState.RUNNING:
            run.transition(LabState.VERIFYING, reason="synthetic dossiers verifying")
        for dossier in dossiers:
            _revalidate(dossier)

        stage = "hashing"
        dossier_ids = [str(dossier["dossier_id"]) for dossier in dossiers]
        canonical = json.dumps(
            dossiers, sort_keys=True, separators=(",", ":"), ensure_ascii=True
        ).encode("utf-8")
        sha256 = hashlib.sha256(canonical).hexdigest()
    except Exception as exc:  # noqa: BLE001 - recorded on the run, not raised
        return _failed_result(run, stage, exc)

    run.transition(
        LabState.DONE,
        reason=f"synthetic dossiers verified: count={len(dossiers)}",
    )
    return {
        "status": "done",
        "state": LabState.DONE.value,
        "run": run,
        "count": len(dossiers),
        "dossier_ids": dossier_ids,
        "sha256": sha256,
        "dossiers": dossiers,
    }
