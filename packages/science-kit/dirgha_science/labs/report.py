"""Verifier-gated evidence report writer: evidence map -> Markdown.

``render_report`` runs the vendored Context Desk citation verifier
(``dirgha_science.labs.contextdesk.verify.verify_evidence_map``) *before*
rendering anything, and renders only the verifier's returned map. Unverified
quotes therefore never reach the output as findings.

Gate (fail-closed, deliberately stricter than ``VerifyReport.passed`` alone):
a report is rendered only when verification passes *unchanged* —

* ``report.passed`` is true (``unresolved_after == 0``), and
* no evidence item was ``dropped`` (a tampered middle-of-quote or an
  unresolvable ``paper_id``/``record_id`` is dropped by the verifier, after
  which ``passed`` can still be true for the silently-shrunk map), and
* no evidence item was ``corrected`` (edge-drift quotes / wrong sections are
  rewritten by the verifier; the supplied map is not the verified map), and
* no conflict reference was pruned.

Otherwise :class:`ReportRefused` is raised carrying the verifier counts
(``kept``/``corrected``/``dropped``/``conflicts_pruned``/
``unresolved_after``/``evidence_items_in``) and the dropped/corrected
evidence_ids only — never the unverified quote text.

Ordering (deterministic): input order is preserved everywhere. Explanations
render in ``explanations`` order, attached evidence items in
``evidence_items`` order, and conflicts/gaps/clinician questions in their
input order. Nothing is sorted by id, confidence, or alphabet. The output is
a pure function of ``(evidence_map, records, title)`` — no timestamps, no
randomness — so equal inputs produce byte-identical reports.

``records`` is normally the ``list[CorpusRecord]`` returned by
``contextdesk.citations.load_corpus`` (the shape ``verify_evidence_map``
expects). For convenience a single record, raw record dicts as loaded from
JSONL, or a path to a corpus JSONL file are also accepted and normalised to
``CorpusRecord`` objects before verification.
"""

from __future__ import annotations

from collections.abc import Mapping
from pathlib import Path
from typing import Any

from .contextdesk.citations import CorpusRecord, load_corpus
from .contextdesk.verify import VerifyReport, verify_evidence_map

__all__ = ["ReportRefused", "render_report"]


def _zero_counts() -> dict[str, int]:
    return {
        "evidence_items_in": 0,
        "kept": 0,
        "corrected": 0,
        "dropped": 0,
        "conflicts_pruned": 0,
        "unresolved_after": 0,
    }


def _counts_from_report(report: VerifyReport) -> dict[str, int]:
    data = report.to_dict()
    return {
        "evidence_items_in": int(data["evidence_items_in"]),
        "kept": int(data["kept"]),
        "corrected": int(data["corrected"]),
        "dropped": int(data["dropped"]),
        "conflicts_pruned": int(data["conflicts_pruned"]),
        "unresolved_after": int(data["unresolved_after"]),
    }


class ReportRefused(ValueError):
    """Raised when the verifier will not vouch for the map unchanged.

    Carries the verifier ``counts`` (also as ``kept``/``corrected``/
    ``dropped``/``conflicts_pruned``/``unresolved_after``/
    ``evidence_items_in`` attributes), the ``dropped_ids`` and
    ``corrected_ids`` tuples in input order, and the underlying
    ``VerifyReport`` as ``report``/``verify_report``. The message lists
    those ids only; it never embeds an unverified quote.
    """

    def __init__(
        self,
        message: str,
        *,
        report: VerifyReport | None = None,
        counts: dict[str, int] | None = None,
        dropped_ids: tuple[str, ...] = (),
        corrected_ids: tuple[str, ...] = (),
    ) -> None:
        super().__init__(message)
        if counts is None:
            counts = _counts_from_report(report) if report is not None else _zero_counts()
        self.counts: dict[str, int] = dict(counts)
        self.evidence_items_in = self.counts.get("evidence_items_in", 0)
        self.kept = self.counts.get("kept", 0)
        self.corrected = self.counts.get("corrected", 0)
        self.dropped = self.counts.get("dropped", 0)
        self.conflicts_pruned = self.counts.get("conflicts_pruned", 0)
        self.unresolved_after = self.counts.get("unresolved_after", 0)
        self.passed = bool(report.passed) if report is not None else False
        if report is not None:
            if not dropped_ids:
                dropped_ids = tuple(
                    verdict.evidence_id for verdict in report.verdicts if verdict.action == "dropped"
                )
            if not corrected_ids:
                corrected_ids = tuple(
                    verdict.evidence_id
                    for verdict in report.verdicts
                    if verdict.action == "corrected"
                )
        self.dropped_ids: tuple[str, ...] = tuple(dropped_ids)
        self.corrected_ids: tuple[str, ...] = tuple(corrected_ids)
        self.report = report
        self.verify_report = report
        self.verdicts = report.verdicts if report is not None else ()

    def to_dict(self) -> dict[str, Any]:
        return {
            **self.counts,
            "passed": self.passed,
            "dropped_ids": list(self.dropped_ids),
            "corrected_ids": list(self.corrected_ids),
        }


def _coerce_records(records: Any) -> list[Any]:
    """Normalise ``records`` to the CorpusRecord sequence the verifier expects."""

    if records is None:
        raise ReportRefused(
            "report refused: records is None "
            "(evidence_items_in=0, kept=0, corrected=0, dropped=0, "
            "conflicts_pruned=0, unresolved_after=0); dropped evidence_ids: none",
            counts=_zero_counts(),
        )
    if isinstance(records, (str, Path)):
        return list(load_corpus(records))
    if isinstance(records, (CorpusRecord, Mapping)):
        records = [records]
    coerced: list[Any] = []
    for item in list(records):
        if isinstance(item, Mapping):
            coerced.append(
                CorpusRecord(
                    record_id=str(item.get("record_id", "")),
                    paper_id=str(item.get("paper_id", "")),
                    licence=str(item.get("licence") or item.get("license") or ""),
                    section=str(item.get("section", "")),
                    text=str(item.get("text", "")),
                )
            )
        else:
            coerced.append(item)
    return coerced


def _as_list(value: Any) -> list[Any]:
    if isinstance(value, (list, tuple)):
        return list(value)
    return []


def _text(value: Any) -> str:
    return str(value).strip() if value is not None else ""


def _text_list(value: Any) -> list[str]:
    return [text for text in (_text(item) for item in _as_list(value)) if text]


def _summary_lines(verified: Mapping[str, Any], explanations: list[Any]) -> list[str]:
    lines = ["## Summary", ""]
    case_summary = verified.get("case_summary")
    rendered = False
    if isinstance(case_summary, str) and case_summary.strip():
        lines.append(case_summary.strip())
        lines.append("")
        rendered = True
    elif isinstance(case_summary, Mapping):
        one_liner = _text(case_summary.get("one_liner") or case_summary.get("text"))
        age_band = _text(case_summary.get("ageBand") or case_summary.get("age_band"))
        abnormalities = _text_list(case_summary.get("key_abnormalities"))
        quality_issues = _text_list(case_summary.get("data_quality_issues"))
        if one_liner or age_band or abnormalities or quality_issues:
            rendered = True
            if one_liner:
                lines.append(one_liner)
                lines.append("")
            if age_band:
                lines.append(f"Age band: {age_band}")
                lines.append("")
            if abnormalities:
                lines.append("Key abnormalities:")
                lines.extend(f"- {item}" for item in abnormalities)
                lines.append("")
            if quality_issues:
                lines.append("Data quality issues:")
                lines.extend(f"- {item}" for item in quality_issues)
                lines.append("")
    if not rendered:
        lines.append(f"{len(explanations)} explanations.")
        lines.append("")
    return lines


def _attributed_evidence(
    item: Mapping[str, Any],
) -> tuple[str, str]:
    evidence_id = _text(item.get("evidence_id")) or "?"
    paper_id = _text(item.get("paper_id"))
    record_id = _text(item.get("record_id"))
    citation = f"[{paper_id}/{record_id}]" if paper_id or record_id else "[unknown]"
    return evidence_id, citation


def _findings_lines(verified: Mapping[str, Any], explanations: list[Any]) -> list[str]:
    lines = ["## Findings", ""]
    if not explanations:
        lines.append("- No explanations recorded.")
        lines.append("")
        return lines
    evidence_items = [
        item for item in _as_list(verified.get("evidence_items")) if isinstance(item, Mapping)
    ]
    for explanation in explanations:
        if isinstance(explanation, Mapping):
            explanation_id = _text(explanation.get("explanation_id") or explanation.get("id"))
            label = (
                _text(explanation.get("label"))
                or _text(explanation.get("title"))
                or _text(explanation.get("text"))
                or explanation_id
                or "Untitled explanation"
            )
            rationale = (
                _text(explanation.get("rationale"))
                or _text(explanation.get("text"))
                or _text(explanation.get("description"))
            )
            confidence = _text(explanation.get("confidence"))
            evidence_quality = _text(explanation.get("evidence_quality"))
        else:
            explanation_id = ""
            label = _text(explanation) or "Untitled explanation"
            rationale = ""
            confidence = ""
            evidence_quality = ""

        if explanation_id and label != explanation_id:
            lines.append(f"### {label} ({explanation_id})")
        else:
            lines.append(f"### {label}")
        lines.append("")
        if rationale and rationale != label:
            lines.append(rationale)
            lines.append("")
        meta_parts: list[str] = []
        if confidence:
            meta_parts.append(f"Confidence: {confidence}")
        if evidence_quality:
            meta_parts.append(f"Evidence quality: {evidence_quality}")
        if meta_parts:
            lines.append("; ".join(meta_parts))
            lines.append("")

        attached = (
            [item for item in evidence_items if _text(item.get("explanation_id")) == explanation_id]
            if explanation_id
            else []
        )
        if not attached:
            lines.append("- No verified evidence attached to this explanation.")
            lines.append("")
            continue
        for item in attached:
            evidence_id, citation = _attributed_evidence(item)
            item_meta = ", ".join(
                part
                for part in (
                    _text(item.get("stance")),
                    _text(item.get("study_type")),
                    _text(item.get("section")),
                )
                if part
            )
            header = f"- **{evidence_id}**"
            if item_meta:
                header += f" ({item_meta})"
            header += f" {citation}"
            claim_supported = _text(item.get("claim_supported"))
            if claim_supported:
                header += f": {claim_supported}"
            lines.append(header)
            lines.append("")
            quote = _text(item.get("quote"))
            if quote:
                for quote_line in quote.splitlines() or [quote]:
                    lines.append(f"> {quote_line}" if quote_line.strip() else ">")
                lines.append("")
    return lines


def _conflicts_lines(verified: Mapping[str, Any]) -> list[str]:
    lines = ["## Conflicts", ""]
    conflicts = _as_list(verified.get("cross_document_conflicts"))
    if not conflicts:
        lines.append("- No cross-document conflicts recorded.")
        lines.append("")
        return lines
    for conflict in conflicts:
        if isinstance(conflict, Mapping):
            conflict_id = _text(conflict.get("conflict_id") or conflict.get("id"))
            topic = _text(conflict.get("topic") or conflict.get("title") or conflict.get("description"))
            label = topic or conflict_id or "Untitled conflict"
            header = f"- **{label}**"
            if conflict_id and conflict_id != label:
                header += f" ({conflict_id})"
            why_it_matters = _text(conflict.get("why_it_matters"))
            if why_it_matters:
                header += f": {why_it_matters}"
            lines.append(header)
            for side_key, side_label in (("side_a", "Side A"), ("side_b", "Side B")):
                side_values = [_text(value) for value in _as_list(conflict.get(side_key))]
                side_values = [value for value in side_values if value]
                if side_values:
                    lines.append(f"  - {side_label}: {', '.join(side_values)}")
            lines.append("")
        else:
            text = _text(conflict)
            if text:
                lines.append(f"- {text}")
                lines.append("")
    return lines


def _gaps_lines(verified: Mapping[str, Any]) -> list[str]:
    lines = ["## Gaps", ""]
    gaps = _as_list(verified.get("gaps"))
    if not gaps:
        lines.append("- No gaps recorded.")
        lines.append("")
        return lines
    for gap in gaps:
        if isinstance(gap, Mapping):
            gap_id = _text(gap.get("gap_id") or gap.get("id"))
            description = (
                _text(gap.get("description"))
                or _text(gap.get("text"))
                or _text(gap.get("gap"))
            )
            if gap_id and description and gap_id != description:
                lines.append(f"- **{gap_id}**: {description}")
            elif description:
                lines.append(f"- {description}")
            elif gap_id:
                lines.append(f"- **{gap_id}**")
            else:
                continue
            resolved_by = _text(
                gap.get("could_be_resolved_by") or gap.get("resolution") or gap.get("resolved_by")
            )
            if resolved_by:
                lines.append(f"  - Could be resolved by: {resolved_by}")
            lines.append("")
        else:
            text = _text(gap)
            if text:
                lines.append(f"- {text}")
                lines.append("")
    return lines


def _clinician_question_lines(verified: Mapping[str, Any]) -> list[str]:
    lines = ["## Clinician questions", ""]
    questions = _as_list(verified.get("clinician_questions"))
    if not questions:
        lines.append("- No clinician questions recorded.")
        lines.append("")
        return lines
    for question in questions:
        if isinstance(question, Mapping):
            question_id = _text(question.get("question_id") or question.get("id"))
            text = _text(question.get("question") or question.get("text"))
            if question_id and text and question_id != text:
                lines.append(f"- **{question_id}**: {text}")
            elif text:
                lines.append(f"- {text}")
            elif question_id:
                lines.append(f"- **{question_id}**")
            else:
                continue
            why_it_matters = _text(question.get("why_it_matters"))
            if why_it_matters:
                lines.append(f"  - Why it matters: {why_it_matters}")
            what_would_change = _text(question.get("what_would_change"))
            if what_would_change:
                lines.append(f"  - What would change: {what_would_change}")
            lines.append("")
        else:
            text = _text(question)
            if text:
                lines.append(f"- {text}")
                lines.append("")
    return lines


def _refusal_message(verify_report: VerifyReport, counts: dict[str, int]) -> str:
    dropped_ids = tuple(
        verdict.evidence_id for verdict in verify_report.verdicts if verdict.action == "dropped"
    )
    corrected_ids = tuple(
        verdict.evidence_id
        for verdict in verify_report.verdicts
        if verdict.action == "corrected"
    )
    return (
        "report refused: evidence verification did not pass unchanged "
        f"(evidence_items_in={counts['evidence_items_in']}, kept={counts['kept']}, "
        f"corrected={counts['corrected']}, dropped={counts['dropped']}, "
        f"conflicts_pruned={counts['conflicts_pruned']}, "
        f"unresolved_after={counts['unresolved_after']}, passed={verify_report.passed}); "
        f"dropped evidence_ids: {', '.join(dropped_ids) or 'none'}; "
        f"corrected evidence_ids: {', '.join(corrected_ids) or 'none'}"
    )


def render_report(
    evidence_map: Mapping[str, Any],
    records: Any,
    *,
    title: str,
) -> str:
    """Render a verified evidence map as Markdown, or refuse to render it.

    See the module docstring for the gate and the ordering guarantee. Raises
    :class:`ReportRefused` (with verifier counts and dropped/corrected ids
    only) when verification does not pass unchanged.
    """

    if not isinstance(evidence_map, Mapping):
        counts = _zero_counts()
        raise ReportRefused(
            "report refused: evidence map is not an object "
            f"(evidence_items_in={counts['evidence_items_in']}, kept={counts['kept']}, "
            f"corrected={counts['corrected']}, dropped={counts['dropped']}, "
            f"conflicts_pruned={counts['conflicts_pruned']}, "
            f"unresolved_after={counts['unresolved_after']}, passed=False); "
            "dropped evidence_ids: none; corrected evidence_ids: none",
            counts=counts,
        )
    try:
        coerced_records = _coerce_records(records)
    except ReportRefused:
        raise
    except Exception as exc:  # fail closed: unusable corpus -> no report
        counts = _zero_counts()
        raise ReportRefused(
            "report refused: corpus records could not be loaded "
            f"(evidence_items_in={counts['evidence_items_in']}, kept={counts['kept']}, "
            f"corrected={counts['corrected']}, dropped={counts['dropped']}, "
            f"conflicts_pruned={counts['conflicts_pruned']}, "
            f"unresolved_after={counts['unresolved_after']}, passed=False); "
            "dropped evidence_ids: none; corrected evidence_ids: none",
            counts=counts,
        ) from exc
    try:
        verified, verify_report = verify_evidence_map(dict(evidence_map), coerced_records)
    except Exception as exc:  # fail closed: verifier error -> no report
        counts = _zero_counts()
        raise ReportRefused(
            "report refused: evidence verification could not be completed "
            f"(evidence_items_in={counts['evidence_items_in']}, kept={counts['kept']}, "
            f"corrected={counts['corrected']}, dropped={counts['dropped']}, "
            f"conflicts_pruned={counts['conflicts_pruned']}, "
            f"unresolved_after={counts['unresolved_after']}, passed=False); "
            "dropped evidence_ids: none; corrected evidence_ids: none",
            counts=counts,
        ) from exc

    counts = _counts_from_report(verify_report)
    if (
        not verify_report.passed
        or verify_report.dropped
        or verify_report.corrected
        or verify_report.conflicts_pruned
    ):
        raise ReportRefused(
            _refusal_message(verify_report, counts),
            report=verify_report,
        )

    title_text = " ".join(_text(title).split()) or "Evidence report"
    explanations = _as_list(verified.get("explanations"))

    lines: list[str] = [f"# {title_text}", ""]
    lines.extend(_summary_lines(verified, explanations))
    lines.extend(_findings_lines(verified, explanations))
    lines.extend(_conflicts_lines(verified))
    lines.extend(_gaps_lines(verified))
    lines.extend(_clinician_question_lines(verified))

    # Collapse runs of blank lines created at section joins, keep one final LF.
    collapsed: list[str] = []
    for line in lines:
        if line == "" and collapsed and collapsed[-1] == "":
            continue
        collapsed.append(line)
    while collapsed and collapsed[-1] == "":
        collapsed.pop()
    return "\n".join(collapsed) + "\n"
