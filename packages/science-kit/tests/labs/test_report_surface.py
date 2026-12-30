"""Verifier-gated report/notebook surface: blocks, conflicts, determinism, approval."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path

import pytest

from dirgha_science import signing
from dirgha_science.labs.report_surface import (
    ApprovalError,
    NotebookFormatError,
    ReportBlocked,
    SelfApprovalError,
    approve_report,
    audit_citations,
    build_report,
    export_report,
    load_notebook,
    notebook_record,
    render_report_html,
    render_report_markdown,
    save_notebook,
    verify_approval,
)
from dirgha_science.labs.reviewer import IndependenceError


def sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def make_inputs() -> tuple[list[dict], list[dict]]:
    claims = [
        {
            "claim_id": "c-2",
            "text": "The secondary endpoint improved.",
            "evidence_refs": ["ev-receipt"],
        },
        {
            "claim_id": "c-1",
            "text": "The primary endpoint improved.",
            "evidence_refs": ["ev-artifact"],
        },
    ]
    evidence = [
        {
            "evidence_id": "ev-artifact",
            "kind": "artifact",
            "sha256": sha("artifact-bytes"),
            "locator": "runs/r1/result.json",
        },
        {
            "evidence_id": "ev-receipt",
            "kind": "receipt",
            "sha256": sha("receipt-bytes"),
            "locator": "runs/r1/receipt.json",
        },
    ]
    return claims, evidence


def make_report(**overrides):
    claims, evidence = make_inputs()
    kwargs = {
        "title": "Run report",
        "run_id": "run-1",
        "author": "alice",
        "claims": claims,
        "evidence": evidence,
    }
    kwargs.update(overrides)
    return build_report(**kwargs)


def test_clean_report_builds_and_export_is_deterministic(tmp_path: Path) -> None:
    report = make_report()
    assert report.verification == {
        "gate": "verified",
        "claims": 2,
        "evidence": 2,
        "unresolved": 0,
        "dangling_refs": 0,
        "conflicts": 0,
    }
    assert [claim["claim_id"] for claim in report.claims] == ["c-1", "c-2"]

    markdown = render_report_markdown(report)
    html = render_report_html(report)
    assert markdown == render_report_markdown(report)
    assert html == render_report_html(report)
    assert markdown.startswith("# Run report\n")
    assert "ev-artifact" in markdown and sha("artifact-bytes") in markdown
    assert "<!DOCTYPE html>" in html
    assert report.report_sha256 in markdown and report.report_sha256 in html

    first = export_report(report, tmp_path / "one")
    second = export_report(report, tmp_path / "two")
    for key in ("markdown", "html", "notebook"):
        assert first[key].read_bytes() == second[key].read_bytes()
    assert first["markdown"].read_text(encoding="utf-8") == markdown
    assert first["html"].read_text(encoding="utf-8") == html

    # Input ordering does not change the report or its exports.
    claims, evidence = make_inputs()
    reordered = build_report(
        title="Run report",
        run_id="run-1",
        author="alice",
        claims=list(reversed(claims)),
        evidence=list(reversed(evidence)),
    )
    assert reordered.report_sha256 == report.report_sha256
    assert render_report_markdown(reordered) == markdown
    assert render_report_html(reordered) == html


def test_export_escapes_markdown_and_html(tmp_path: Path) -> None:
    claims, evidence = make_inputs()
    claims[0]["text"] = '<script>alert("x")</script> & | end'
    report = build_report(
        title="<Unsafe & title>",
        run_id="run-1",
        author="alice",
        claims=claims,
        evidence=evidence,
    )
    markdown = render_report_markdown(report)
    html = render_report_html(report)
    assert "<script>" not in html
    assert "&lt;script&gt;" in html
    assert "<Unsafe & title>" not in html
    assert "&lt;Unsafe &amp; title&gt;" in html
    assert "<script>" not in markdown
    assert "&lt;script&gt;" in markdown
    assert "\\|" in markdown
    files = export_report(report, tmp_path)
    assert "<script>" not in files["html"].read_text(encoding="utf-8")


def test_unresolved_claim_blocks_with_named_reason() -> None:
    claims, evidence = make_inputs()
    claims[0]["resolved"] = False
    with pytest.raises(ReportBlocked) as excinfo:
        build_report(
            title="Run report",
            run_id="run-1",
            author="alice",
            claims=claims,
            evidence=evidence,
        )
    blocked = excinfo.value
    assert "unresolved_claim" in blocked.reasons
    assert "c-2" in str(blocked)
    assert blocked.to_dict()["reasons"] == list(blocked.reasons)

    no_refs = [{"claim_id": "c-1", "text": "Uncited claim", "evidence_refs": []}]
    audit = audit_citations(no_refs, evidence)
    assert not audit.ok
    assert "unresolved_claim" in audit.reasons

    status_open = [{"claim_id": "c-1", "text": "Open claim", "status": "open",
                    "evidence_refs": ["ev-artifact"]}]
    with pytest.raises(ReportBlocked) as status_exc:
        build_report(
            title="Run report",
            run_id="run-1",
            author="alice",
            claims=status_open,
            evidence=evidence,
        )
    assert "unresolved_claim" in status_exc.value.reasons


def test_dangling_citation_blocks_with_named_reason() -> None:
    claims, evidence = make_inputs()
    claims[0]["evidence_refs"] = ["ev-missing"]
    with pytest.raises(ReportBlocked) as excinfo:
        build_report(
            title="Run report",
            run_id="run-1",
            author="alice",
            claims=claims,
            evidence=evidence,
        )
    assert "dangling_evidence_ref" in excinfo.value.reasons
    assert any(issue.evidence_id == "ev-missing" for issue in excinfo.value.issues)


def test_planted_conflicts_and_hash_mismatches_block(tmp_path: Path) -> None:
    # Evidence explicitly contradicts a claim.
    claims, evidence = make_inputs()
    evidence[0]["contradicts_claims"] = ["c-1"]
    with pytest.raises(ReportBlocked) as excinfo:
        build_report(
            title="Run report",
            run_id="run-1",
            author="alice",
            claims=claims,
            evidence=evidence,
        )
    assert "claim_evidence_conflict" in excinfo.value.reasons

    # Claim pins a different hash than the evidence record.
    claims, evidence = make_inputs()
    claims[1]["evidence_refs"] = [
        {"evidence_id": "ev-artifact", "sha256": sha("different")}
    ]
    with pytest.raises(ReportBlocked) as excinfo:
        build_report(
            title="Run report",
            run_id="run-1",
            author="alice",
            claims=claims,
            evidence=evidence,
        )
    assert "claim_evidence_conflict" in excinfo.value.reasons

    # Duplicate evidence id with conflicting hash.
    claims, evidence = make_inputs()
    evidence.append(
        {
            "evidence_id": "ev-artifact",
            "kind": "artifact",
            "sha256": sha("other-bytes"),
            "locator": "runs/r1/other.json",
        }
    )
    audit = audit_citations(claims, evidence)
    assert "conflicting_evidence" in audit.reasons

    # Supplied content does not match the declared hash.
    claims, evidence = make_inputs()
    evidence[0]["content"] = "tampered"
    audit = audit_citations(claims, evidence)
    assert "evidence_hash_mismatch" in audit.reasons

    # Supplied file does not match the declared hash.
    file_path = tmp_path / "result.json"
    file_path.write_text("tampered-on-disk", encoding="utf-8")
    claims, evidence = make_inputs()
    evidence[0]["path"] = "result.json"
    audit = audit_citations(claims, evidence, content_root=tmp_path)
    assert "evidence_hash_mismatch" in audit.reasons

    # Evidence points at an unknown claim.
    claims, evidence = make_inputs()
    evidence[1]["supports_claims"] = ["c-unknown"]
    audit = audit_citations(claims, evidence)
    assert "dangling_claim_ref" in audit.reasons

    # Duplicate claim id is a citation-audit conflict.
    claims, evidence = make_inputs()
    claims.append({"claim_id": "c-1", "text": "Duplicate", "evidence_refs": ["ev-artifact"]})
    audit = audit_citations(claims, evidence)
    assert "duplicate_claim_id" in audit.reasons


def test_content_and_file_hash_match_is_accepted(tmp_path: Path) -> None:
    payload = "exact artifact bytes"
    (tmp_path / "result.json").write_text(payload, encoding="utf-8")
    claims = [{"claim_id": "c-1", "text": "Claim", "evidence_refs": ["ev-1"]}]
    evidence = [
        {
            "evidence_id": "ev-1",
            "kind": "artifact",
            "sha256": sha(payload),
            "path": "result.json",
        },
        {
            "evidence_id": "ev-2",
            "kind": "receipt",
            "sha256": sha("inline receipt"),
            "content": "inline receipt",
        },
    ]
    report = build_report(
        title="Run report",
        run_id="run-1",
        author="alice",
        claims=claims,
        evidence=evidence,
        content_root=tmp_path,
    )
    assert report.verification["gate"] == "verified"


def test_reviewer_self_approval_is_rejected() -> None:
    report = make_report(author="alice")
    with pytest.raises(SelfApprovalError, match="self-approval") as excinfo:
        approve_report(report, reviewer="alice")
    assert isinstance(excinfo.value, IndependenceError)
    with pytest.raises(SelfApprovalError):
        approve_report(report, reviewer="   ")


def test_approval_record_is_hashed_and_signed(tmp_path: Path) -> None:
    report = make_report(author="alice")
    approval = approve_report(report, reviewer="bob")
    assert approval["decision"] == "approved"
    assert approval["author"] == "alice" and approval["reviewer"] == "bob"
    assert len(approval["approval_sha256"]) == 64
    assert approval["signature"] is None
    assert verify_approval(approval)
    assert not verify_approval(approval, require_signature=True)

    private_pem, public_pem = signing.generate_keypair()
    private_key = signing.load_private(private_pem)
    public_key = signing.load_public(public_pem)
    signed = approve_report(report, reviewer="bob", private_key=private_key)
    assert signed["signature"] is not None
    assert verify_approval(signed, public_key=public_key, require_signature=True)
    assert verify_approval(signed, require_signature=True)

    tampered = json.loads(json.dumps(signed))
    tampered["report_sha256"] = "0" * 64
    assert not verify_approval(tampered, public_key=public_key)

    tampered_sig = json.loads(json.dumps(signed))
    tampered_sig["signature"]["payload"]["decision"] = "rejected"
    assert not verify_approval(tampered_sig, public_key=public_key)

    _, other_public_pem = signing.generate_keypair()
    assert not verify_approval(
        signed, public_key=signing.load_public(other_public_pem), require_signature=True
    )

    # Export accepts the bound approval and rejects one bound to another report.
    files = export_report(report, tmp_path / "ok", approval=signed)
    assert files["notebook"].is_file()
    other = make_report(title="Other report")
    other_approval = approve_report(other, reviewer="bob")
    with pytest.raises(ApprovalError):
        export_report(report, tmp_path / "bad", approval=other_approval)


def test_notebook_record_round_trip(tmp_path: Path) -> None:
    report = make_report()
    approval = approve_report(report, reviewer="bob")
    record = notebook_record(report, approval=approval)

    assert record["nbformat"] == 4
    assert record["nbformat_minor"] == 5
    assert [cell["cell_type"] for cell in record["cells"]] == ["markdown", "raw"]
    marker = record["metadata"]["dirgha_science"]
    assert marker["schema"] == "dirgha-notebook-v1"
    assert marker["run_id"] == report.run_id
    assert marker["report_sha256"] == report.report_sha256
    assert marker["approval"]["approval_sha256"] == approval["approval_sha256"]
    assert marker["claims"][0]["claim_id"] == "c-1"
    assert marker["claims"][0]["evidence_refs"][0]["evidence_id"] == "ev-artifact"
    assert marker["claims"][0]["evidence_refs"][0]["sha256"] == sha("artifact-bytes")
    assert [item["evidence_id"] for item in marker["evidence"]] == ["ev-artifact", "ev-receipt"]

    assert json.loads(json.dumps(record)) == record
    first_path = save_notebook(record, tmp_path / "one.ipynb")
    second_path = save_notebook(record, tmp_path / "two.ipynb")
    assert first_path.read_bytes() == second_path.read_bytes()
    assert load_notebook(first_path) == record

    bad_path = tmp_path / "bad.ipynb"
    bad_path.write_text(json.dumps({"nbformat": 4, "cells": []}), encoding="utf-8")
    with pytest.raises(NotebookFormatError):
        load_notebook(bad_path)
