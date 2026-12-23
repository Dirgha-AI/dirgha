"""Independent review of a producer evidence map.

The producer's map is never approved on trust. A reviewer run that is the
same run as the producer run is refused outright (self-approval is not
review), then two kinds of checks are merged into one outcome:

* Deterministic checks, always run: the vendored Context Desk verifier
  (``contextdesk.verify``) resolves every citation and checks every quote
  against the corpus records. Each dropped item -- and each error still
  unresolved in the verified map -- becomes a ``critical`` finding. Each
  cross-document conflict that references an evidence id absent from the
  submitted map becomes a ``major`` finding (the verifier silently prunes
  such references from its *verified copy*, so the reviewer inspects the
  submitted map itself). Items the verifier could correct by trimming only
  drifted edges are noted as ``minor``: the verified form is sound, but the
  producer's submitted form was not verbatim.
* An optional critic, injected by the caller: ``critic(evidence_map,
  records) -> Iterable[Finding]`` (a one-argument ``critic(evidence_map)``
  is also accepted). It is called only after the independence check and
  the deterministic checks; its findings are appended unchanged. Exceptions
  raised by the critic propagate to the caller rather than being masked.

The verdict is ``approve`` only when there are zero ``critical`` and zero
``major`` findings; ``minor`` findings never block approval.
"""

from __future__ import annotations

import inspect
import re
from dataclasses import dataclass
from typing import Any, Callable, Iterable, Literal, Mapping

from .contextdesk.citations import CorpusRecord, citation_errors, reference_errors
from .contextdesk.verify import verify_evidence_map as _run_verifier

__all__ = [
    "Critic",
    "Finding",
    "IndependenceError",
    "ReviewOutcome",
    "Severity",
    "Verdict",
    "review_evidence_map",
]

Severity = Literal["critical", "major", "minor"]
Verdict = Literal["approve", "request_changes"]

_SEVERITIES: frozenset[str] = frozenset({"critical", "major", "minor"})
_VERDICTS: frozenset[str] = frozenset({"approve", "request_changes"})
_BLOCKING: frozenset[str] = frozenset({"critical", "major"})

# Canonical critic contract: critic(evidence_map, records) -> findings.
# A single Finding, a single mapping, or None are also accepted and
# normalised; see _coerce_critic_findings.
Critic = Callable[..., Any]

_EVIDENCE_INDEX_RE = re.compile(r"evidence_items\[(\d+)\]")


class IndependenceError(ValueError):
    """The reviewer run is not independent of the producer run."""


@dataclass(frozen=True)
class Finding:
    """One review finding, optionally tied to a single evidence item."""

    severity: Severity
    evidence_id: str | None
    message: str

    def __post_init__(self) -> None:
        if self.severity not in _SEVERITIES:
            raise ValueError(
                f"Finding.severity must be one of {sorted(_SEVERITIES)}, "
                f"got {self.severity!r}"
            )
        if self.evidence_id is not None and (
            not isinstance(self.evidence_id, str) or not self.evidence_id.strip()
        ):
            raise ValueError("Finding.evidence_id must be None or a non-empty string")
        if not isinstance(self.message, str) or not self.message.strip():
            raise ValueError("Finding.message must be a non-empty string")

    def to_dict(self) -> dict[str, Any]:
        return {
            "severity": self.severity,
            "evidence_id": self.evidence_id,
            "message": self.message,
        }


@dataclass(frozen=True)
class ReviewOutcome:
    """The independent reviewer's verdict on one producer run."""

    producer_run_id: str
    reviewer_run_id: str
    findings: tuple[Finding, ...]
    verdict: Verdict

    def __post_init__(self) -> None:
        for name in ("producer_run_id", "reviewer_run_id"):
            value = getattr(self, name)
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"ReviewOutcome.{name} must be a non-empty string")
        if self.verdict not in _VERDICTS:
            raise ValueError(
                f"ReviewOutcome.verdict must be one of {sorted(_VERDICTS)}, "
                f"got {self.verdict!r}"
            )
        findings: tuple[Finding, ...]
        if isinstance(self.findings, Finding):
            findings = (self.findings,)
        else:
            findings = tuple(self.findings)
        for finding in findings:
            if not isinstance(finding, Finding):
                raise TypeError(
                    "ReviewOutcome.findings must contain Finding objects, "
                    f"got {type(finding).__name__}"
                )
        object.__setattr__(self, "findings", findings)

    @property
    def approved(self) -> bool:
        return self.verdict == "approve"

    @property
    def blocking_findings(self) -> tuple[Finding, ...]:
        """The critical/major findings that forced ``request_changes``."""
        return tuple(f for f in self.findings if f.severity in _BLOCKING)

    def to_dict(self) -> dict[str, Any]:
        return {
            "producer_run_id": self.producer_run_id,
            "reviewer_run_id": self.reviewer_run_id,
            "findings": [finding.to_dict() for finding in self.findings],
            "verdict": self.verdict,
        }


def _is_missing_run_id(value: Any) -> bool:
    return value is None or (isinstance(value, str) and not value.strip())


def _normalise_evidence_id(raw: Any) -> str | None:
    """Verifier sentinel ``"?"`` (missing/unparseable id) becomes ``None``."""
    if raw is None:
        return None
    text = str(raw)
    return None if text in ("", "?") else text


def _unresolved_evidence_id(error: str, verified_items: Any) -> str | None:
    match = _EVIDENCE_INDEX_RE.search(error)
    if match is None or not isinstance(verified_items, list):
        return None
    index = int(match.group(1))
    if 0 <= index < len(verified_items) and isinstance(verified_items[index], dict):
        return _normalise_evidence_id(verified_items[index].get("evidence_id"))
    return None


def _missing_conflict_findings(evidence_map: Mapping[str, Any]) -> list[Finding]:
    """Major finding per conflict reference to an evidence id not in the map.

    Checked against the *submitted* map: the verifier prunes dangling
    references from its verified copy, which would otherwise hide them.
    A reference to an item that is present but dropped is not reported
    here -- the dropped item already produced a critical finding.
    """
    known_ids: set[str] = set()
    items = evidence_map.get("evidence_items") or []
    if isinstance(items, list):
        for item in items:
            if isinstance(item, dict):
                evidence_id = _normalise_evidence_id(item.get("evidence_id"))
                if evidence_id is not None:
                    known_ids.add(evidence_id)

    findings: list[Finding] = []
    seen: set[tuple[str, str, str]] = set()
    conflicts = evidence_map.get("cross_document_conflicts") or []
    if not isinstance(conflicts, list):
        return findings
    for conflict in conflicts:
        if not isinstance(conflict, dict):
            continue
        conflict_id = str(conflict.get("conflict_id", "?"))
        for side in ("side_a", "side_b"):
            refs = conflict.get(side) or []
            if not isinstance(refs, (list, tuple)):
                continue
            for ref in refs:
                ref_id = _normalise_evidence_id(ref)
                if ref_id is None or ref_id in known_ids:
                    continue
                key = (conflict_id, side, ref_id)
                if key in seen:
                    continue
                seen.add(key)
                findings.append(
                    Finding(
                        severity="major",
                        evidence_id=ref_id,
                        message=(
                            f"cross_document_conflicts {conflict_id!r} {side} "
                            f"references missing evidence_id {ref_id!r}"
                        ),
                    )
                )
    return findings


def _finding_from_mapping(data: Mapping[str, Any]) -> Finding:
    unknown = set(data) - {"severity", "evidence_id", "message"}
    if unknown:
        raise ValueError(f"critic finding has unknown keys {sorted(unknown)}")
    try:
        return Finding(
            severity=data["severity"],  # type: ignore[arg-type]
            evidence_id=data.get("evidence_id"),
            message=data["message"],
        )
    except KeyError as exc:
        raise ValueError(f"critic finding is missing key {exc}") from exc


def _coerce_critic_findings(result: Any) -> tuple[Finding, ...]:
    if result is None:
        return ()
    if isinstance(result, Finding):
        return (result,)
    if isinstance(result, Mapping):
        return (_finding_from_mapping(result),)
    findings: list[Finding] = []
    for item in result:
        if isinstance(item, Finding):
            findings.append(item)
        elif isinstance(item, Mapping):
            findings.append(_finding_from_mapping(item))
        else:
            raise TypeError(
                "critic must return Finding objects (or mappings with "
                f"severity/evidence_id/message), got {type(item).__name__}"
            )
    return tuple(findings)


def _call_critic(
    critic: Critic,
    evidence_map: Mapping[str, Any],
    records: list[CorpusRecord],
    findings_so_far: tuple[Finding, ...],
) -> Any:
    """Call the critic using the arity it declares.

    Canonical form is ``critic(evidence_map, records)``; one-argument
    ``critic(evidence_map)`` and three-argument
    ``critic(evidence_map, records, findings_so_far)`` callables are also
    honoured so injected fakes need not match one exact shape.
    """
    try:
        parameters = list(inspect.signature(critic).parameters.values())
    except (TypeError, ValueError):
        return critic(evidence_map, records)
    positional = [
        p
        for p in parameters
        if p.kind in (inspect.Parameter.POSITIONAL_ONLY, inspect.Parameter.POSITIONAL_OR_KEYWORD)
    ]
    var_positional = any(p.kind is inspect.Parameter.VAR_POSITIONAL for p in parameters)
    if var_positional:
        return critic(evidence_map, records)
    if len(positional) >= 3:
        return critic(evidence_map, records, findings_so_far)
    if len(positional) == 2:
        return critic(evidence_map, records)
    if len(positional) == 1:
        return critic(evidence_map)
    return critic()


def review_evidence_map(
    evidence_map: Mapping[str, Any],
    records: Iterable[CorpusRecord],
    *,
    producer_run_id: str,
    reviewer_run_id: str,
    critic: Critic | None = None,
) -> ReviewOutcome:
    """Review ``evidence_map`` independently of the run that produced it.

    Raises ``IndependenceError`` if ``reviewer_run_id`` equals
    ``producer_run_id`` (or either id is missing) -- checked before any
    other work, so a self-review can never approve, and the critic is
    never invoked for one.

    Deterministic findings come from the Context Desk verifier run on the
    submitted map: dropped items and still-unresolved errors are
    ``critical`` (one per item/error), verifier-corrected items are
    ``minor``, and conflict references to missing evidence are ``major``.
    Findings from the optional ``critic`` are merged after those.
    The verdict is ``approve`` only with zero critical/major findings.
    """
    if _is_missing_run_id(producer_run_id) or _is_missing_run_id(reviewer_run_id):
        raise IndependenceError(
            "producer_run_id and reviewer_run_id must both be present: "
            "independence cannot be established for an unidentified run "
            f"(producer_run_id={producer_run_id!r}, reviewer_run_id={reviewer_run_id!r})"
        )
    if reviewer_run_id == producer_run_id:
        raise IndependenceError(
            f"reviewer_run_id {reviewer_run_id!r} equals producer_run_id "
            f"{producer_run_id!r}: self-review is never allowed"
        )
    if not isinstance(evidence_map, Mapping):
        raise TypeError(
            f"evidence_map must be a mapping, got {type(evidence_map).__name__}"
        )
    if critic is not None and not callable(critic):
        raise TypeError("critic must be callable or None")

    submitted = dict(evidence_map)
    record_list = list(records)
    verified, report = _run_verifier(submitted, record_list)

    findings: list[Finding] = []
    for item_verdict in report.verdicts:
        evidence_id = _normalise_evidence_id(item_verdict.evidence_id)
        if item_verdict.action == "dropped":
            findings.append(
                Finding(
                    severity="critical",
                    evidence_id=evidence_id,
                    message=f"evidence item dropped by verifier: {item_verdict.reason}",
                )
            )
        elif item_verdict.action == "corrected":
            findings.append(
                Finding(
                    severity="minor",
                    evidence_id=evidence_id,
                    message=f"evidence item corrected by verifier: {item_verdict.reason}",
                )
            )
        elif item_verdict.action != "kept":
            findings.append(
                Finding(
                    severity="critical",
                    evidence_id=evidence_id,
                    message=(
                        f"unknown verifier action {item_verdict.action!r}: "
                        f"{item_verdict.reason}"
                    ),
                )
            )

    # Errors still unresolved in the verified map (the verifier exposes
    # only the count, so re-derive the per-item errors with the same
    # citation/reference checks it uses internally).
    unresolved_errors = citation_errors(verified, record_list) + reference_errors(verified)
    if unresolved_errors:
        verified_items = verified.get("evidence_items")
        for error in unresolved_errors:
            findings.append(
                Finding(
                    severity="critical",
                    evidence_id=_unresolved_evidence_id(error, verified_items),
                    message=f"unresolved after verification: {error}",
                )
            )
    elif report.unresolved_after:
        # Fail closed if the report and the re-derivation ever disagree.
        findings.append(
            Finding(
                severity="critical",
                evidence_id=None,
                message=f"{report.unresolved_after} unresolved error(s) after verification",
            )
        )

    findings.extend(_missing_conflict_findings(submitted))

    if critic is not None:
        extra = _call_critic(critic, submitted, record_list, tuple(findings))
        findings.extend(_coerce_critic_findings(extra))

    verdict: Verdict = (
        "approve" if not any(f.severity in _BLOCKING for f in findings) else "request_changes"
    )
    return ReviewOutcome(
        producer_run_id=producer_run_id,
        reviewer_run_id=reviewer_run_id,
        findings=tuple(findings),
        verdict=verdict,
    )
