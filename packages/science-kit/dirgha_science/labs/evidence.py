"""Evidence pipeline slice (T12): lifecycle -> transport -> verifier -> receipt.

Interim integration: `contextdesk` is consumed by path dependency
(`/root/sancho-personal-lab/src`, Apache-2.0) until a versioned package
exists - see docs/reference-notes/contextdesk-integration.md (blockers
B1-B8). The transport is injected: production wires the OpenCode runner
(proven live in the SubQ repo, 1,521,736 tokens), tests use a fake.
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any, Callable

CONTEXTDESK_SRC = Path(__file__).resolve().parent


def _load_contextdesk():
    try:
        import contextdesk  # noqa: F401
    except ImportError:
        if str(CONTEXTDESK_SRC) not in sys.path:
            sys.path.insert(0, str(CONTEXTDESK_SRC))
        import contextdesk  # noqa: F401
    from contextdesk.citations import load_corpus
    from contextdesk.output import parse_json_content
    from contextdesk.verify import verify_evidence_map

    return load_corpus, parse_json_content, verify_evidence_map


Transport = Callable[[str, Path], str]


def run_evidence_job(
    *,
    run,
    prompt_text: str,
    corpus_path: str | Path,
    transport: Transport,
    receipt_key=None,
    manifest_sha256: str = "not-recorded",
) -> dict[str, Any]:
    """Drive one LabRun through the pipeline; returns artifacts, never raises
    for model/verifier failures - the run lands in FAILED with the reason."""

    from dirgha_science.labs.receipts import sign_receipt  # local import: optional dep

    load_corpus, parse_json_content, verify_evidence_map = _load_contextdesk()
    records = load_corpus(corpus_path)

    run.transition("POLICY_CHECK", reason="evidence job submitted")
    run.transition("RUNNING", reason="transport dispatched")
    try:
        raw = transport(prompt_text, Path(corpus_path))
        payload = parse_json_content(raw)
    except Exception as exc:  # noqa: BLE001 - recorded, not swallowed
        run.transition("FAILED", reason=f"transport/parse: {exc}")
        return {"status": "failed", "run": run, "error": str(exc)}

    run.transition("VERIFYING", reason="citation verifier running")
    verified, report = verify_evidence_map(payload, records)
    if not report.passed:
        run.transition("FAILED", reason=f"verifier unresolved={report.unresolved_after}")
        return {"status": "failed", "run": run, "verify_report": report.to_dict()}

    run.transition("DONE", reason=f"kept={report.kept} corrected={report.corrected} dropped={report.dropped}")
    receipt = None
    if receipt_key is not None:
        receipt = sign_receipt(
            {
                "run_id": run.run_id,
                "manifest_sha256": manifest_sha256,
                "evidence_map": verified,
                "verify_report": report.to_dict(),
            },
            receipt_key,
        )
    return {
        "status": "done",
        "run": run,
        "evidence_map": verified,
        "verify_report": report.to_dict(),
        "receipt": receipt,
    }
