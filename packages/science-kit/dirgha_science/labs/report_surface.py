"""Verifier-gated report and notebook surface over claims and hash-pinned evidence.

A report is a set of claims, each citing evidence records that pin an artifact
or receipt by SHA-256.  Before anything is rendered or exported, the builder
runs a deterministic citation audit:

* every claim must be resolved and cite at least one evidence id;
* every cited evidence id must exist (no dangling references);
* every evidence record must carry a well-formed lowercase SHA-256 hash;
* when content or a file is supplied, its digest must match the declared hash;
* duplicate evidence ids with different hashes, evidence that contradicts a
  claim, and claim refs that pin a different hash than the evidence record are
  reported as conflicts;
* duplicate claim ids and references from evidence to unknown claims are also
  reported.

Any audit issue blocks the report with :class:`ReportBlocked`, carrying named
reason codes (never silently dropping claims or evidence).  Verified reports
render deterministically: claims and evidence are ordered by id, Markdown and
HTML output escape user text, and equal inputs produce byte-identical files.

Approval is independent by construction: :func:`approve_report` refuses a
reviewer equal to the report author with :class:`SelfApprovalError`.  Approval
records always carry an ``approval_sha256`` binding and, when an Ed25519 key is
supplied, a signed receipt from :mod:`dirgha_science.labs.receipts`.

The notebook record is a minimal nbformat-4 JSON document whose metadata links
the run, report hash, claims, evidence hashes and optional approval.  It
round-trips through :func:`save_notebook` / :func:`load_notebook`.
"""

from __future__ import annotations

import html
import json
import re
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .receipts import (
    canonical_json,
    payload_sha256,
    sha256_hex,
    sign_receipt,
    verify_receipt,
)
from .reviewer import IndependenceError

__all__ = [
    "ApprovalError",
    "CitationAudit",
    "Issue",
    "NotebookFormatError",
    "Report",
    "ReportBlocked",
    "SelfApprovalError",
    "approve_report",
    "audit_citations",
    "build_report",
    "export_report",
    "load_notebook",
    "notebook_record",
    "render_report_html",
    "render_report_markdown",
    "save_notebook",
    "verify_approval",
]

REPORT_SCHEMA = "dirgha-report-v1"
APPROVAL_SCHEMA = "dirgha-report-approval-v1"
NOTEBOOK_SCHEMA = "dirgha-notebook-v1"

_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_UNRESOLVED_STATUSES = frozenset({"unresolved", "open", "pending"})
_APPROVAL_FIELDS = (
    "schema",
    "report_sha256",
    "run_id",
    "author",
    "reviewer",
    "decision",
)


class ReportBlocked(ValueError):
    """A report cannot be exported because the citation audit found issues."""

    def __init__(self, issues: Iterable["Issue"]) -> None:
        ordered = tuple(sorted(issues, key=_issue_sort_key))
        if not ordered:
            ordered = (
                Issue(
                    code="report_blocked",
                    message="report blocked: no verified claims to export",
                ),
            )
        self.issues: tuple[Issue, ...] = ordered
        self.reasons: tuple[str, ...] = tuple(issue.code for issue in ordered)
        detail = "; ".join(f"{issue.code}: {issue.message}" for issue in ordered)
        super().__init__(f"report blocked: {detail}")

    def to_dict(self) -> dict[str, Any]:
        return {
            "reasons": list(self.reasons),
            "issues": [issue.to_dict() for issue in self.issues],
        }


class SelfApprovalError(IndependenceError):
    """Report approval was attempted by the report author (self-approval)."""


class ApprovalError(ValueError):
    """An approval record is invalid or does not bind the report being exported."""


class NotebookFormatError(ValueError):
    """A notebook record is not a valid minimal report notebook."""


@dataclass(frozen=True)
class Issue:
    """One named citation-audit failure."""

    code: str
    message: str
    claim_id: str | None = None
    evidence_id: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "code": self.code,
            "message": self.message,
            "claim_id": self.claim_id,
            "evidence_id": self.evidence_id,
        }


@dataclass(frozen=True)
class CitationAudit:
    """Result of auditing claims against hash-pinned evidence."""

    claims: tuple[dict[str, Any], ...]
    evidence: tuple[dict[str, Any], ...]
    issues: tuple[Issue, ...]

    @property
    def ok(self) -> bool:
        return not self.issues

    @property
    def reasons(self) -> tuple[str, ...]:
        return tuple(issue.code for issue in self.issues)

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "reasons": list(self.reasons),
            "issues": [issue.to_dict() for issue in self.issues],
            "claims": len(self.claims),
            "evidence": len(self.evidence),
        }


@dataclass(frozen=True)
class Report:
    """A verified report; immutable and deterministic."""

    title: str
    run_id: str
    author: str
    claims: tuple[dict[str, Any], ...]
    evidence: tuple[dict[str, Any], ...]
    verification: dict[str, Any]
    schema: str = REPORT_SCHEMA

    def _content_dict(self) -> dict[str, Any]:
        return {
            "schema": self.schema,
            "title": self.title,
            "run_id": self.run_id,
            "author": self.author,
            "claims": [dict(claim) for claim in self.claims],
            "evidence": [dict(item) for item in self.evidence],
            "verification": dict(self.verification),
        }

    @property
    def report_sha256(self) -> str:
        return payload_sha256(self._content_dict())

    def to_dict(self) -> dict[str, Any]:
        content = self._content_dict()
        content["report_sha256"] = self.report_sha256
        return content


def _issue_sort_key(issue: Issue) -> tuple[str, str, str, str]:
    return (
        issue.code,
        issue.claim_id or "",
        issue.evidence_id or "",
        issue.message,
    )


def _text(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _one_line(value: Any) -> str:
    return " ".join(str(value).split()) if value is not None else ""


def _str_list(value: Any) -> list[str]:
    if value is None:
        return []
    if isinstance(value, str):
        value = [value]
    if not isinstance(value, (list, tuple)):
        return []
    result: list[str] = []
    for item in value:
        text = _text(item)
        if text and text not in result:
            result.append(text)
    return result


def _normalise_sha(value: Any) -> str | None:
    text = _text(value).lower()
    return text if _SHA256_RE.match(text) else None


def _evidence_entries(evidence: Any, issues: list[Issue]) -> list[Mapping[str, Any]]:
    if evidence is None:
        return []
    if isinstance(evidence, Mapping):
        if any(key in evidence for key in ("evidence_id", "sha256", "kind")):
            return [evidence]
        entries: list[Mapping[str, Any]] = []
        for key, value in evidence.items():
            if isinstance(value, Mapping):
                entries.append({"evidence_id": key, **value})
            else:
                issues.append(
                    Issue(
                        code="invalid_evidence",
                        message=f"evidence entry {key!r} must be an object",
                        evidence_id=str(key),
                    )
                )
        return entries
    if isinstance(evidence, (str, bytes, bytearray)):
        issues.append(
            Issue(code="invalid_evidence", message="evidence must be a mapping or sequence")
        )
        return []
    entries = []
    for entry in evidence:
        if isinstance(entry, Mapping):
            entries.append(entry)
        else:
            issues.append(
                Issue(code="invalid_evidence", message="evidence entries must be objects")
            )
    return entries


def audit_citations(
    claims: Iterable[Mapping[str, Any]],
    evidence: Any,
    *,
    content_root: str | Path | None = None,
) -> CitationAudit:
    """Audit claims and hash-pinned evidence without raising on findings."""

    issues: list[Issue] = []
    if isinstance(claims, (str, bytes, bytearray)):
        issues.append(Issue(code="invalid_claim", message="claims must be a sequence"))
        raw_claims: list[Any] = []
    else:
        try:
            raw_claims = list(claims)
        except TypeError:
            issues.append(Issue(code="invalid_claim", message="claims must be iterable"))
            raw_claims = []

    root = Path(content_root) if content_root is not None else None

    # -- normalise evidence -------------------------------------------------
    evidence_by_id: dict[str, dict[str, Any]] = {}
    for entry in _evidence_entries(evidence, issues):
        evidence_id = _text(entry.get("evidence_id") or entry.get("id"))
        kind = _text(entry.get("kind") or entry.get("type"))
        sha_value = entry.get("sha256")
        sha256 = _normalise_sha(sha_value)
        locator = _text(entry.get("locator") or entry.get("path"))
        contradicts = sorted(_str_list(entry.get("contradicts_claims", entry.get("contradicts"))))
        supports = sorted(_str_list(entry.get("supports_claims")))

        if not evidence_id:
            issues.append(
                Issue(code="invalid_evidence", message="evidence_id is required")
            )
            continue
        if not kind:
            issues.append(
                Issue(
                    code="invalid_evidence",
                    message=f"evidence {evidence_id!r} must name a kind (artifact/receipt)",
                    evidence_id=evidence_id,
                )
            )
        if sha256 is None:
            issues.append(
                Issue(
                    code="invalid_evidence_hash",
                    message=(
                        f"evidence {evidence_id!r} sha256 must be 64 lowercase hex characters"
                    ),
                    evidence_id=evidence_id,
                )
            )
        else:
            if "content" in entry and entry["content"] is not None:
                content = entry["content"]
                if isinstance(content, str):
                    content_bytes = content.encode("utf-8")
                elif isinstance(content, (bytes, bytearray)):
                    content_bytes = bytes(content)
                else:
                    content_bytes = None
                if content_bytes is None:
                    issues.append(
                        Issue(
                            code="invalid_evidence_content",
                            message=f"evidence {evidence_id!r} content must be text or bytes",
                            evidence_id=evidence_id,
                        )
                    )
                else:
                    digest = sha256_hex(content_bytes)
                    if digest != sha256:
                        issues.append(
                            Issue(
                                code="evidence_hash_mismatch",
                                message=(
                                    f"evidence {evidence_id!r} content digest {digest} "
                                    f"does not match declared sha256 {sha256}"
                                ),
                                evidence_id=evidence_id,
                            )
                        )
            elif "path" in entry and entry["path"] is not None:
                raw_path = Path(str(entry["path"]))
                resolved = raw_path if raw_path.is_absolute() or root is None else root / raw_path
                if not resolved.is_file():
                    issues.append(
                        Issue(
                            code="evidence_content_missing",
                            message=(
                                f"evidence {evidence_id!r} content file is missing: {raw_path}"
                            ),
                            evidence_id=evidence_id,
                        )
                    )
                else:
                    digest = sha256_hex(resolved.read_bytes())
                    if digest != sha256:
                        issues.append(
                            Issue(
                                code="evidence_hash_mismatch",
                                message=(
                                    f"evidence {evidence_id!r} file digest {digest} "
                                    f"does not match declared sha256 {sha256}"
                                ),
                                evidence_id=evidence_id,
                            )
                        )

        normalized = {
            "evidence_id": evidence_id,
            "kind": kind,
            "sha256": sha256 or "",
            "locator": locator,
            "contradicts_claims": contradicts,
            "supports_claims": supports,
        }
        if evidence_id in evidence_by_id:
            previous = evidence_by_id[evidence_id]
            if (
                previous["sha256"] != normalized["sha256"]
                or previous["kind"] != normalized["kind"]
                or previous["locator"] != normalized["locator"]
            ):
                issues.append(
                    Issue(
                        code="conflicting_evidence",
                        message=(
                            f"evidence_id {evidence_id!r} declared with conflicting records "
                            f"({previous['sha256'] or 'invalid'} vs "
                            f"{normalized['sha256'] or 'invalid'})"
                        ),
                        evidence_id=evidence_id,
                    )
                )
            # Identical duplicates collapse deterministically.
            continue
        evidence_by_id[evidence_id] = normalized

    # -- normalise claims ---------------------------------------------------
    claim_records: dict[str, dict[str, Any]] = {}
    claim_refs_meta: list[tuple[str, str, str | None]] = []
    seen_claim_ids: set[str] = set()
    for raw in raw_claims:
        if not isinstance(raw, Mapping):
            issues.append(Issue(code="invalid_claim", message="claim must be an object"))
            continue
        claim_id = _text(raw.get("claim_id") or raw.get("id"))
        text = _one_line(raw.get("text"))
        if not claim_id:
            issues.append(Issue(code="invalid_claim", message="claim_id is required"))
            continue
        if not text:
            issues.append(
                Issue(
                    code="empty_claim_text",
                    message=f"claim {claim_id!r} has empty text",
                    claim_id=claim_id,
                )
            )
        if claim_id in seen_claim_ids:
            issues.append(
                Issue(
                    code="duplicate_claim_id",
                    message=f"claim_id {claim_id!r} appears more than once",
                    claim_id=claim_id,
                )
            )
            continue
        seen_claim_ids.add(claim_id)

        status = _text(raw.get("status")).lower()
        resolved_flag = raw.get("resolved")
        unresolved = resolved_flag is False or status in _UNRESOLVED_STATUSES
        if unresolved:
            issues.append(
                Issue(
                    code="unresolved_claim",
                    message=(
                        f"claim {claim_id!r} is unresolved"
                        + (f" (status={status!r})" if status else "")
                    ),
                    claim_id=claim_id,
                )
            )

        raw_refs = raw.get("evidence_refs")
        if raw_refs is None:
            raw_refs = []
        if isinstance(raw_refs, (str, Mapping)):
            raw_refs = [raw_refs]
        if not isinstance(raw_refs, (list, tuple)):
            issues.append(
                Issue(
                    code="invalid_claim",
                    message=f"claim {claim_id!r} evidence_refs must be a list",
                    claim_id=claim_id,
                )
            )
            raw_refs = []

        ref_ids: list[str] = []
        for ref in raw_refs:
            declared_sha: str | None = None
            if isinstance(ref, str):
                ref_id = _text(ref)
            elif isinstance(ref, Mapping):
                ref_id = _text(ref.get("evidence_id") or ref.get("id"))
                if ref.get("sha256") is not None:
                    declared_sha = _normalise_sha(ref.get("sha256"))
                    if declared_sha is None:
                        issues.append(
                            Issue(
                                code="invalid_evidence_hash",
                                message=(
                                    f"claim {claim_id!r} evidence ref {ref_id!r} has an "
                                    "invalid sha256"
                                ),
                                claim_id=claim_id,
                                evidence_id=ref_id or None,
                            )
                        )
            else:
                issues.append(
                    Issue(
                        code="invalid_evidence_ref",
                        message=f"claim {claim_id!r} has a non-string evidence ref",
                        claim_id=claim_id,
                    )
                )
                continue
            if not ref_id:
                issues.append(
                    Issue(
                        code="invalid_evidence_ref",
                        message=f"claim {claim_id!r} has an evidence ref without an id",
                        claim_id=claim_id,
                    )
                )
                continue
            if ref_id not in ref_ids:
                ref_ids.append(ref_id)
            claim_refs_meta.append((claim_id, ref_id, declared_sha))

        if not ref_ids:
            issues.append(
                Issue(
                    code="unresolved_claim",
                    message=f"claim {claim_id!r} cites no evidence",
                    claim_id=claim_id,
                )
            )

        claim_records[claim_id] = {
            "claim_id": claim_id,
            "text": text,
            "evidence_refs": sorted(ref_ids),
        }

    # -- cross-reference audit ---------------------------------------------
    for claim_id, ref_id, declared_sha in claim_refs_meta:
        record = evidence_by_id.get(ref_id)
        if record is None:
            issues.append(
                Issue(
                    code="dangling_evidence_ref",
                    message=(
                        f"claim {claim_id!r} cites unknown evidence_id {ref_id!r}"
                    ),
                    claim_id=claim_id,
                    evidence_id=ref_id,
                )
            )
            continue
        if declared_sha is not None and record["sha256"] and declared_sha != record["sha256"]:
            issues.append(
                Issue(
                    code="claim_evidence_conflict",
                    message=(
                        f"claim {claim_id!r} pins evidence {ref_id!r} at sha256 "
                        f"{declared_sha} but the evidence record has {record['sha256']}"
                    ),
                    claim_id=claim_id,
                    evidence_id=ref_id,
                )
            )

    for evidence_id, record in evidence_by_id.items():
        for target in record["contradicts_claims"]:
            if target not in claim_records:
                issues.append(
                    Issue(
                        code="dangling_claim_ref",
                        message=(
                            f"evidence {evidence_id!r} contradicts unknown claim {target!r}"
                        ),
                        claim_id=target,
                        evidence_id=evidence_id,
                    )
                )
            else:
                issues.append(
                    Issue(
                        code="claim_evidence_conflict",
                        message=(
                            f"evidence {evidence_id!r} contradicts claim {target!r}"
                        ),
                        claim_id=target,
                        evidence_id=evidence_id,
                    )
                )
        for target in record["supports_claims"]:
            if target not in claim_records:
                issues.append(
                    Issue(
                        code="dangling_claim_ref",
                        message=(
                            f"evidence {evidence_id!r} supports unknown claim {target!r}"
                        ),
                        claim_id=target,
                        evidence_id=evidence_id,
                    )
                )

    ordered_issues = tuple(sorted(issues, key=_issue_sort_key))
    ordered_claims = tuple(
        claim_records[key] for key in sorted(claim_records)
    )
    ordered_evidence = tuple(
        evidence_by_id[key] for key in sorted(evidence_by_id)
    )
    return CitationAudit(
        claims=ordered_claims,
        evidence=ordered_evidence,
        issues=ordered_issues,
    )


def build_report(
    *,
    title: str,
    run_id: str,
    author: str,
    claims: Iterable[Mapping[str, Any]],
    evidence: Any,
    content_root: str | Path | None = None,
) -> Report:
    """Build a verifier-gated report, or raise :class:`ReportBlocked`."""

    metadata_issues: list[Issue] = []
    title_text = _one_line(title)
    run_text = _text(run_id)
    author_text = _text(author)
    if not title_text:
        metadata_issues.append(
            Issue(code="invalid_report_metadata", message="title is required")
        )
    if not run_text:
        metadata_issues.append(
            Issue(code="invalid_report_metadata", message="run_id is required")
        )
    if not author_text:
        metadata_issues.append(
            Issue(code="invalid_report_metadata", message="author is required")
        )
    if metadata_issues:
        raise ReportBlocked(metadata_issues)

    audit = audit_citations(claims, evidence, content_root=content_root)
    if not audit.ok:
        raise ReportBlocked(audit.issues)

    conflicts = sum(
        1
        for issue in audit.issues
        if issue.code in ("claim_evidence_conflict", "conflicting_evidence")
    )
    dangling = sum(
        1
        for issue in audit.issues
        if issue.code in ("dangling_evidence_ref", "dangling_claim_ref")
    )
    verification = {
        "gate": "verified",
        "claims": len(audit.claims),
        "evidence": len(audit.evidence),
        "unresolved": 0,
        "dangling_refs": dangling,
        "conflicts": conflicts,
    }
    return Report(
        title=title_text,
        run_id=run_text,
        author=author_text,
        claims=audit.claims,
        evidence=audit.evidence,
        verification=verification,
    )


# -- deterministic rendering -------------------------------------------------


def _md_escape(value: Any) -> str:
    text = _one_line(value)
    text = text.replace("\\", "\\\\")
    text = text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    text = text.replace("|", "\\|")
    return text.replace("`", "&#96;")


def _md_code(value: Any) -> str:
    text = _one_line(value).replace("`", "&#96;")
    return f"`{text}`"


def _evidence_index(report: Report) -> dict[str, dict[str, Any]]:
    return {item["evidence_id"]: item for item in report.evidence}


def render_report_markdown(report: Report) -> str:
    """Render a verified report as deterministic Markdown."""

    if not isinstance(report, Report):
        raise TypeError(f"report must be a Report, got {type(report).__name__}")
    index = _evidence_index(report)
    lines: list[str] = [
        f"# {_md_escape(report.title)}",
        "",
        f"- Run: {_md_code(report.run_id)}",
        f"- Author: {_md_code(report.author)}",
        f"- Report SHA-256: {_md_code(report.report_sha256)}",
        "",
        "## Claims",
        "",
    ]
    if not report.claims:
        lines.extend(["- No claims recorded.", ""])
    for claim in report.claims:
        lines.append(f"### {_md_code(claim['claim_id'])}: {_md_escape(claim['text'])}")
        lines.append("")
        for ref_id in claim["evidence_refs"]:
            item = index[ref_id]
            lines.append(
                "- Evidence "
                f"{_md_code(ref_id)} ({_md_escape(item['kind'])}, "
                f"sha256 {_md_code(item['sha256'])}"
                + (f", locator {_md_code(item['locator'])}" if item["locator"] else "")
                + ")"
            )
        lines.append("")

    lines.extend(
        [
            "## Evidence",
            "",
            "| Evidence | Kind | SHA-256 | Locator |",
            "| --- | --- | --- | --- |",
        ]
    )
    if not report.evidence:
        lines.append("| - | - | - | - |")
    for item in report.evidence:
        lines.append(
            "| "
            + " | ".join(
                (
                    _md_code(item["evidence_id"]),
                    _md_escape(item["kind"]),
                    _md_code(item["sha256"]),
                    _md_escape(item["locator"]) if item["locator"] else "",
                )
            )
            + " |"
        )
    lines.append("")
    lines.extend(
        [
            "## Verification",
            "",
            f"- Gate: {_md_escape(report.verification['gate'])}",
            f"- Claims: {report.verification['claims']}",
            f"- Evidence: {report.verification['evidence']}",
            f"- Unresolved: {report.verification['unresolved']}",
            f"- Dangling refs: {report.verification['dangling_refs']}",
            f"- Conflicts: {report.verification['conflicts']}",
            "",
        ]
    )
    return "\n".join(lines).rstrip("\n") + "\n"


def _html_escape(value: Any) -> str:
    return html.escape(_one_line(value), quote=True)


def render_report_html(report: Report) -> str:
    """Render a verified report as deterministic, escaped HTML."""

    if not isinstance(report, Report):
        raise TypeError(f"report must be a Report, got {type(report).__name__}")
    index = _evidence_index(report)
    parts: list[str] = [
        "<!DOCTYPE html>",
        '<html lang="en">',
        "<head>",
        '<meta charset="utf-8">',
        f"<title>{_html_escape(report.title)}</title>",
        "</head>",
        "<body>",
        "<header>",
        f"<h1>{_html_escape(report.title)}</h1>",
        "<dl>",
        f"<dt>Run</dt><dd><code>{_html_escape(report.run_id)}</code></dd>",
        f"<dt>Author</dt><dd><code>{_html_escape(report.author)}</code></dd>",
        f"<dt>Report SHA-256</dt><dd><code>{_html_escape(report.report_sha256)}</code></dd>",
        "</dl>",
        "</header>",
        '<section id="claims">',
        "<h2>Claims</h2>",
    ]
    if not report.claims:
        parts.append("<p>No claims recorded.</p>")
    for claim in report.claims:
        parts.append(
            f'<article class="claim" data-claim-id="{_html_escape(claim["claim_id"])}">'
        )
        parts.append(
            f"<h3><code>{_html_escape(claim['claim_id'])}</code>: "
            f"{_html_escape(claim['text'])}</h3>"
        )
        parts.append("<ul>")
        for ref_id in claim["evidence_refs"]:
            item = index[ref_id]
            locator = (
                f', locator <code>{_html_escape(item["locator"])}</code>'
                if item["locator"]
                else ""
            )
            parts.append(
                f'<li>Evidence <code>{_html_escape(ref_id)}</code> '
                f"({_html_escape(item['kind'])}, sha256 "
                f"<code>{_html_escape(item['sha256'])}</code>{locator})</li>"
            )
        parts.append("</ul>")
        parts.append("</article>")
    parts.extend(
        [
            "</section>",
            '<section id="evidence">',
            "<h2>Evidence</h2>",
            "<table>",
            "<thead><tr><th>Evidence</th><th>Kind</th><th>SHA-256</th>"
            "<th>Locator</th></tr></thead>",
            "<tbody>",
        ]
    )
    if not report.evidence:
        parts.append("<tr><td>-</td><td>-</td><td>-</td><td>-</td></tr>")
    for item in report.evidence:
        parts.append(
            "<tr>"
            f"<td><code>{_html_escape(item['evidence_id'])}</code></td>"
            f"<td>{_html_escape(item['kind'])}</td>"
            f"<td><code>{_html_escape(item['sha256'])}</code></td>"
            f"<td>{_html_escape(item['locator'])}</td>"
            "</tr>"
        )
    parts.extend(
        [
            "</tbody>",
            "</table>",
            "</section>",
            '<section id="verification">',
            "<h2>Verification</h2>",
            "<dl>",
            f"<dt>Gate</dt><dd>{_html_escape(report.verification['gate'])}</dd>",
            f"<dt>Claims</dt><dd>{report.verification['claims']}</dd>",
            f"<dt>Evidence</dt><dd>{report.verification['evidence']}</dd>",
            f"<dt>Unresolved</dt><dd>{report.verification['unresolved']}</dd>",
            f"<dt>Dangling refs</dt><dd>{report.verification['dangling_refs']}</dd>",
            f"<dt>Conflicts</dt><dd>{report.verification['conflicts']}</dd>",
            "</dl>",
            "</section>",
            "</body>",
            "</html>",
        ]
    )
    return "\n".join(parts) + "\n"


# -- independent approval ----------------------------------------------------


def approve_report(
    report: Report,
    *,
    reviewer: str,
    private_key: Any = None,
) -> dict[str, Any]:
    """Approve a verified report; self-approval raises :class:`SelfApprovalError`."""

    if not isinstance(report, Report):
        raise TypeError(f"report must be a Report, got {type(report).__name__}")
    author = _text(report.author)
    reviewer_text = _text(reviewer)
    if not reviewer_text:
        raise SelfApprovalError(
            "report approval rejected: reviewer must be identified and differ from author"
        )
    if reviewer_text == author:
        raise SelfApprovalError(
            f"self-approval rejected: reviewer {reviewer_text!r} equals author {author!r}"
        )
    base = {
        "schema": APPROVAL_SCHEMA,
        "report_sha256": report.report_sha256,
        "run_id": report.run_id,
        "author": author,
        "reviewer": reviewer_text,
        "decision": "approved",
    }
    approval: dict[str, Any] = {
        **base,
        "approval_sha256": payload_sha256(base),
        "signature": None,
    }
    if private_key is not None:
        approval["signature"] = sign_receipt(base, private_key)
    return approval


def verify_approval(
    approval: Mapping[str, Any],
    *,
    public_key: Any = None,
    require_signature: bool = False,
) -> bool:
    """Verify an approval record's hash binding, independence and signature."""

    if not isinstance(approval, Mapping):
        return False
    base: dict[str, str] = {}
    for field in _APPROVAL_FIELDS:
        value = approval.get(field)
        if not isinstance(value, str) or not value.strip():
            return False
        base[field] = value
    if base["schema"] != APPROVAL_SCHEMA or base["decision"] != "approved":
        return False
    if base["reviewer"] == base["author"]:
        return False
    if approval.get("approval_sha256") != payload_sha256(base):
        return False
    signature = approval.get("signature")
    if signature is None:
        return not require_signature
    if not isinstance(signature, Mapping):
        return False
    if not verify_receipt(signature, public_key=public_key):
        return False
    payload = signature.get("payload")
    if not isinstance(payload, Mapping):
        return False
    for field in _APPROVAL_FIELDS:
        if payload.get(field) != base[field]:
            return False
    if payload.get("payload_sha256") != approval.get("approval_sha256"):
        return False
    return True


# -- notebook record ---------------------------------------------------------


def notebook_record(
    report: Report,
    *,
    approval: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Build a minimal nbformat-4 notebook linking the run and evidence hashes."""

    if not isinstance(report, Report):
        raise TypeError(f"report must be a Report, got {type(report).__name__}")
    if approval is not None:
        if not verify_approval(approval):
            raise ApprovalError("notebook record rejected: approval does not verify")
        if approval.get("report_sha256") != report.report_sha256:
            raise ApprovalError(
                "notebook record rejected: approval does not bind this report"
            )

    index = _evidence_index(report)
    metadata_claims = []
    for claim in report.claims:
        metadata_claims.append(
            {
                "claim_id": claim["claim_id"],
                "text": claim["text"],
                "evidence_refs": [
                    {
                        "evidence_id": ref_id,
                        "kind": index[ref_id]["kind"],
                        "sha256": index[ref_id]["sha256"],
                        "locator": index[ref_id]["locator"],
                    }
                    for ref_id in claim["evidence_refs"]
                ],
            }
        )
    metadata_payload = {
        "schema": NOTEBOOK_SCHEMA,
        "title": report.title,
        "run_id": report.run_id,
        "author": report.author,
        "report_sha256": report.report_sha256,
        "claims": metadata_claims,
        "evidence": [dict(item) for item in report.evidence],
        "approval": dict(approval) if approval is not None else None,
    }
    markdown = render_report_markdown(report)
    metadata_json = canonical_json(metadata_payload).decode("utf-8")
    return {
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": {
            "dirgha_science": metadata_payload,
            "kernelspec": {
                "display_name": "Python 3",
                "language": "python",
                "name": "python3",
            },
            "language_info": {"name": "python"},
        },
        "cells": [
            {
                "cell_type": "markdown",
                "id": "dirgha-report-markdown",
                "metadata": {},
                "source": markdown.splitlines(keepends=True),
            },
            {
                "cell_type": "raw",
                "id": "dirgha-report-metadata",
                "metadata": {},
                "source": [metadata_json + "\n"],
            },
        ],
    }


def save_notebook(record: Mapping[str, Any], path: str | Path) -> Path:
    """Write a notebook record deterministically as UTF-8 JSON."""

    if not isinstance(record, Mapping):
        raise NotebookFormatError("notebook record must be a mapping")
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(record, sort_keys=True, indent=2, ensure_ascii=False) + "\n"
    target.write_text(text, encoding="utf-8", newline="\n")
    return target


def load_notebook(path: str | Path) -> dict[str, Any]:
    """Load and structurally validate a notebook record written by this module."""

    source = Path(path)
    try:
        data = json.loads(source.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise NotebookFormatError(f"notebook {source} could not be read: {exc}") from exc
    if not isinstance(data, dict):
        raise NotebookFormatError("notebook record must be a JSON object")
    if data.get("nbformat") != 4 or not isinstance(data.get("nbformat_minor"), int):
        raise NotebookFormatError("notebook record must be nbformat 4")
    cells = data.get("cells")
    if not isinstance(cells, list) or not cells:
        raise NotebookFormatError("notebook record must contain at least one cell")
    for cell in cells:
        if not isinstance(cell, dict) or not isinstance(cell.get("source"), list):
            raise NotebookFormatError("notebook cells must be objects with source lines")
    metadata = data.get("metadata")
    if not isinstance(metadata, dict):
        raise NotebookFormatError("notebook metadata must be an object")
    marker = metadata.get("dirgha_science")
    if not isinstance(marker, dict) or marker.get("schema") != NOTEBOOK_SCHEMA:
        raise NotebookFormatError(
            f"notebook metadata.dirgha_science.schema must be {NOTEBOOK_SCHEMA!r}"
        )
    if not isinstance(marker.get("run_id"), str) or not marker["run_id"]:
        raise NotebookFormatError("notebook metadata must link a run_id")
    if not isinstance(marker.get("evidence"), list):
        raise NotebookFormatError("notebook metadata must link evidence")
    return data


def export_report(
    report: Report,
    out_dir: str | Path,
    *,
    approval: Mapping[str, Any] | None = None,
) -> dict[str, Path]:
    """Write deterministic Markdown, HTML and notebook files for a report."""

    if not isinstance(report, Report):
        raise TypeError(f"report must be a Report, got {type(report).__name__}")
    if approval is not None:
        if not verify_approval(approval):
            raise ApprovalError("export rejected: approval does not verify")
        if approval.get("report_sha256") != report.report_sha256:
            raise ApprovalError("export rejected: approval does not bind this report")

    directory = Path(out_dir)
    directory.mkdir(parents=True, exist_ok=True)
    markdown_path = directory / "report.md"
    html_path = directory / "report.html"
    notebook_path = directory / "notebook.ipynb"

    markdown_path.write_text(
        render_report_markdown(report), encoding="utf-8", newline="\n"
    )
    html_path.write_text(render_report_html(report), encoding="utf-8", newline="\n")
    save_notebook(notebook_record(report, approval=approval), notebook_path)
    return {
        "markdown": markdown_path,
        "html": html_path,
        "notebook": notebook_path,
    }
