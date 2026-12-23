"""Parity dry-run harness: every PARITY-PLAN.md row, one offline report.

``run_parity_dryrun`` executes the checks that are executable offline
(no network, no installs, no live connectors/cloud) and reports the
rest honestly:

* executed rows call the real APIs faithfully -- core conformance via
  ``dirgha_science.task.check_conformance``, the ContextDesk citation
  verifier on the committed fixture map, hand-checked Kaplan-Meier and
  radiomics-lite vectors, skill dispatch, placement-policy deny-closed
  spot checks, the labs/core receipt bridge (signed receipts verify,
  tampered and ``unsigned-dev`` receipts are rejected), a fake-connector
  deep-research loop, hypothesis ranking determinism, a codegen baseline
  candidate scored by the sealed evaluator, and the FHIR structural
  checker on a freshly generated ``fhir_lite_bundle``;
* rows whose gate needs a live model, cloud credentials/paid spend, a
  DL-imaging backend, a running UI, or that were rejected by decision
  are ``blocked`` with a reason;
* offline-capable rows this harness does not exercise are ``not_run``
  (their gates live in the existing test suites, named in the detail).

Output is a deterministic, JSON-serialisable dict
``{"generated_at", "rows": [{"id", "capability", "status", "detail"}],
"summary": {"pass", "fail", "blocked", "not_run", "total"}}`` with rows
in matrix order 1..31. ``generated_at`` comes from the injected
``generated_at`` parameter when given (tests inject a fixed clock);
otherwise the current UTC time is used. The only filesystem writes are
a temporary codegen candidate directory directly under the
medical-evidence task root (the placement its baseline program
requires), removed on exit -- the same pattern as ``test_codegen``.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import tempfile
from datetime import datetime, timezone
from pathlib import Path

__all__ = ["run_parity_dryrun"]

_CAPABILITIES: dict[int, str] = {
    1: "Sealed evaluators + conformance",
    2: "Hash-chained run envelope + signed receipts",
    3: "Budget-capped agent loop",
    4: "Evidence packs / VeriQ schema",
    5: "Interop import/export (Sakana v3, Robin, Metriq)",
    6: "Problems registry",
    7: "Agent loop with tools/subagents/memory",
    8: "Model/provider routing + placement policy",
    9: "Skill registry + plugins",
    10: "Workspace read/write separation",
    11: "Token/cost accounting",
    12: "Whole-corpus evidence synthesis",
    13: "Citation verifier keep/correct/drop",
    14: "Hypothesis/idea generation",
    15: "Deep research loop",
    16: "Experiment codegen + execution",
    17: "Tree-search over experiments",
    18: "Manuscript/report writing",
    19: "Simulated peer review",
    20: "Medical imaging DL",
    21: "Segmentation baseline (nnU-Net)",
    22: "Radiomics (lite backend)",
    23: "Survival: Kaplan-Meier (lite)",
    24: "Molecule pipeline",
    25: "Synthetic clinical data",
    26: "FHIR export + validation (structural)",
    27: "Cloud/GPU dispatch",
    28: "Desktop/console UI",
    29: "Receipt unification (core vs labs bridge)",
    30: "Public benchmarks",
    31: "Chat channels / account OAuth (rejected)",
}

# Rows whose gate cannot run offline at all (live/external/credentials/
# rejected-by-decision). Detail is the blocker reason.
_BLOCKED: dict[int, str] = {
    12: "blocked: live whole-corpus synthesis (model run over the full "
        "corpus) is not executable offline; gate is M1/M2 on frozen "
        "queries with a live model",
    20: "blocked: DL imaging backend absent offline (MONAI adapter "
        "pending; route_task('imaging') == 'external:pending'); "
        "medical-imaging conformance gate not run",
    21: "blocked: nnU-Net alternate imaging backend absent offline; "
        "backend-swap gate not run",
    27: "blocked: cloud/GPU dispatch requires owner credentials and a "
        "paid smoke spend; only fail-closed adapters exist, no live "
        "transport offline",
    28: "blocked: desktop/console UI live wiring and E1-E5 screenshot "
        "checks require a running UI fed by live JobResult/receipt "
        "data; not executable offline",
    31: "blocked: rejected by decision in docs/PARITY-PLAN.md (chat "
        "channels / account OAuth out of scope); stays rejected",
}

# Offline-capable rows this harness intentionally does not exercise.
_NOT_RUN: dict[int, str] = {
    3: "not_run: harness does not execute the budget-capped agent loop "
       "(loop.py); gate is the loop test suite, not exercised here",
    4: "not_run: harness does not run evidence-pack/VeriQ validators; "
       "gate is the evidence test suite, not exercised here",
    5: "not_run: harness does not run interop import/export "
       "roundtrips; gate is the interop tests, not exercised here",
    6: "not_run: harness does not exercise the problems registry "
       "roundtrip; gate is the registry tests, not exercised here",
    7: "not_run: harness does not exercise tool-registry/subagent loop "
       "wiring; unknown-tool gate not run here",
    10: "not_run: harness does not run the read-only-input tamper test "
        "(needs a provider job in a temp workspace); gate is "
        "test_readonly_inputs, not exercised here",
    11: "not_run: harness does not exercise usage normalization/budget "
        "helpers; gate is test_usage, not exercised here",
    17: "not_run: tree-search over experiments not exercised; matrix "
        "item is MISSING and its scheduler resume gate is not run here",
    18: "not_run: harness does not run the cited report writer / "
        "citation audit; gate not exercised here",
    19: "not_run: harness does not run the reviewer-independence gate; "
        "gate not exercised here",
    24: "not_run: harness does not exercise the molecule pipeline "
        "(fake-backend ranking determinism / RDKit smoke); RDKit "
        "backend absent offline, gate not run here",
    25: "not_run: harness does not exercise synthetic clinical data "
        "generation/validation; determinism gate not exercised here",
}


def _format_generated_at(generated_at: str | datetime | None) -> str:
    if generated_at is None:
        generated_at = datetime.now(timezone.utc)
    if isinstance(generated_at, datetime):
        return generated_at.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return str(generated_at)


# --- executed checks (root, ctx) -> (status, detail) --------------------------


def _check_conformance(root: Path, ctx: dict) -> tuple[str, str]:
    from ..task import check_conformance, load_task

    parts: list[str] = []
    all_passed = True
    for name in ("circpack-mini", "medical-evidence"):
        report = check_conformance(load_task(root / "examples" / name))
        all_passed = all_passed and report.passed
        parts.append(
            f"{name}: passed={report.passed} "
            f"baseline={report.baseline_score:.6f} "
            f"broken={report.broken_score:.6f} errors={report.errors}"
        )
    return ("pass" if all_passed else "fail"), "; ".join(parts)


def _unsigned_core_receipt(head_hash: str) -> dict:
    return {
        "task_id": "parity-dryrun",
        "manifest_sha256": head_hash,
        "head_hash": head_hash,
        "last_seq": 0,
        "scheme": "unsigned-dev",
        "signature": None,
        "issued_at": "2026-12-15T00:00:00Z",
    }


def _check_core_receipt(root: Path, ctx: dict) -> tuple[str, str]:
    from .receipt_bridge import verify_any

    key = b"parity-dryrun-hmac-key"
    head_hash = hashlib.sha256(b"parity-dryrun-manifest").hexdigest()
    signature = hmac.new(key, head_hash.encode("utf-8"), hashlib.sha256).hexdigest()
    receipt = {**_unsigned_core_receipt(head_hash),
               "scheme": "hmac-sha256-dev", "signature": signature}
    signed = verify_any(receipt, core_hmac_key=key)
    tampered = verify_any({**receipt, "head_hash": "0" * 64}, core_hmac_key=key)
    unsigned = verify_any(_unsigned_core_receipt(head_hash))
    ok = (
        signed == {"ok": True, "format": "core", "reason": "ok"}
        and tampered["ok"] is False
        and unsigned == {"ok": False, "format": "core",
                         "reason": "unsigned_dev_not_trusted"}
    )
    detail = (
        f"core hmac-sha256-dev receipt via receipt_bridge.verify_any: "
        f"signed ok={signed['ok']} reason={signed['reason']}; "
        f"tampered head_hash ok={tampered['ok']} reason={tampered['reason']}; "
        f"unsigned-dev ok={unsigned['ok']} reason={unsigned['reason']}"
    )
    return ("pass" if ok else "fail"), detail


def _check_policy(root: Path, ctx: dict) -> tuple[str, str]:
    from .policy import decide

    clinical_cloud = decide(provider="runpod", data_class="clinical")
    unknown_provider = decide(provider="mystery-cloud", data_class="public")
    unknown_class = decide(provider="local-process", data_class="secret")
    local_clinical = decide(provider="local-process", data_class="clinical")
    cloud_public = decide(provider="runpod", data_class="public")
    ok = (
        clinical_cloud.allowed is False
        and clinical_cloud.reason_code == "placement_prohibited"
        and unknown_provider.allowed is False
        and unknown_provider.reason_code == "unknown_provider"
        and unknown_class.allowed is False
        and unknown_class.reason_code == "unknown_data_class"
        and local_clinical.allowed is True
        and cloud_public.allowed is True
    )
    detail = (
        f"clinical@runpod denied ({clinical_cloud.reason_code}); "
        f"unknown provider denied ({unknown_provider.reason_code}); "
        f"unknown data class denied ({unknown_class.reason_code}); "
        f"local-process clinical allowed={local_clinical.allowed}; "
        f"runpod public allowed={cloud_public.allowed}"
    )
    return ("pass" if ok else "fail"), detail


def _check_skills(root: Path, ctx: dict) -> tuple[str, str]:
    from .skills import SkillError, default_registry, route_task

    registry = default_registry()
    names = registry.names()
    feats = registry.dispatch("radiomics", {"image": [[1.0, 2.0], [3.0, 4.0]]})
    km = registry.dispatch("survival", {"durations": [5, 9], "events": [1, 1]})
    route_ok = route_task("survival") == "skill:survival"
    try:
        registry.dispatch("nope", {})
        unknown_denied = False
    except SkillError:
        unknown_denied = True
    try:
        route_task("nope")
        unknown_route_denied = False
    except SkillError:
        unknown_route_denied = True
    ok = (
        names == ["radiomics", "survival"]
        and feats["mean"] == 2.5
        and km["median_survival"] == 5.0
        and route_ok
        and unknown_denied
        and unknown_route_denied
    )
    detail = (
        f"registry names={names}; radiomics dispatch mean={feats['mean']}; "
        f"survival dispatch median_survival={km['median_survival']}; "
        f"route survival={route_task('survival')}; "
        f"unknown skill denied={unknown_denied}; "
        f"unknown task kind denied={unknown_route_denied}"
    )
    return ("pass" if ok else "fail"), detail


def _fixture_evidence_map(root: Path) -> dict:
    path = root / "tests" / "labs" / "fixtures" / "responses" / "evidence-map.example.json"
    return json.loads(path.read_text(encoding="utf-8"))


def _check_verifier(root: Path, ctx: dict) -> tuple[str, str]:
    from .contextdesk.citations import load_corpus
    from .contextdesk.verify import verify_evidence_map

    records = load_corpus(
        root / "tests" / "labs" / "fixtures" / "corpus" / "synthetic-records.jsonl"
    )
    evidence_map = _fixture_evidence_map(root)
    verified, report = verify_evidence_map(evidence_map, records)
    ctx["verified_evidence_map"] = verified
    summary = report.to_dict()
    ok = (
        report.passed
        and summary["kept"] == summary["evidence_items_in"]
        and summary["kept"] > 0
        and summary["dropped"] == 0
    )
    detail = (
        f"fixture evidence map via contextdesk.verify_evidence_map: "
        f"kept={summary['kept']}/{summary['evidence_items_in']} "
        f"corrected={summary['corrected']} dropped={summary['dropped']} "
        f"passed={summary['passed']}"
    )
    return ("pass" if ok else "fail"), detail


def _check_hypotheses(root: Path, ctx: dict) -> tuple[str, str]:
    from .hypotheses import Hypothesis, HypothesisQueue

    def make(hid: str, novelty: float, refs: tuple[str, ...]) -> Hypothesis:
        return Hypothesis(
            id=hid,
            text=f"claim {hid}",
            source_run_id="parity-dryrun",
            novelty_score=novelty,
            support_refs=list(refs),
            status="open",
        )

    hyps = [
        make("h3", 0.5, ("r1",)),
        make("h1", 0.5, ("r1",)),
        make("h2", 0.9, ()),
    ]
    forward = [h.id for h in HypothesisQueue(hypotheses=hyps).rank()]
    backward = [h.id for h in HypothesisQueue(hypotheses=list(reversed(hyps))).rank()]
    expected = ["h2", "h1", "h3"]
    ok = forward == backward == expected
    detail = (
        f"hypothesis rank determinism: forward={forward} "
        f"reversed-insertion={backward} expected={expected}"
    )
    return ("pass" if ok else "fail"), detail


def _check_deep_research(root: Path, ctx: dict) -> tuple[str, str]:
    from .deepresearch import DeepResearchLoop, FakeConnector, SourceRecord

    text = (
        "Offline archives preserve source text exactly as retrieved, so a "
        "later quote can be checked verbatim against the archived bytes."
    )
    quote = "Offline archives preserve source text exactly as retrieved"

    def synthesizer(prompt, records):
        first = records[0]
        return json.dumps({
            "explanations": [{
                "explanation_id": "exp-1",
                "label": "Archived text can be re-checked",
                "rationale": "Same bytes are checked against.",
            }],
            "evidence_items": [{
                "evidence_id": "ev-1",
                "explanation_id": "exp-1",
                "stance": "supports",
                "paper_id": first.paper_id,
                "record_id": first.record_id,
                "section": first.section,
                "quote": quote,
                "claim_supported": "Archived text preserves wording exactly.",
            }],
            "cross_document_conflicts": [],
            "gaps": [],
        })

    connector = FakeConnector({
        "offline archive": [SourceRecord(
            "https://example.test/archive", "Archive notes", text, "2026-12-15"
        )]
    })
    result = DeepResearchLoop(connector, synthesizer).run(
        "offline archive", subquestions=["offline archive"]
    )
    report = result.get("verify_report") or {}
    ok = (
        result["status"] == "synthesized"
        and report.get("passed") is True
        and report.get("kept") == 1
        and report.get("dropped") == 0
    )
    detail = (
        f"fake-connector deep-research loop: status={result['status']} "
        f"archived={len(result['archived_sources'])} "
        f"kept={report.get('kept')} dropped={report.get('dropped')} "
        f"passed={report.get('passed')}"
    )
    return ("pass" if ok else "fail"), detail


def _check_codegen(root: Path, ctx: dict) -> tuple[str, str]:
    from .codegen import generate_candidate, score_candidate

    task_dir = root / "examples" / "medical-evidence"
    baseline_src = (task_dir / "program_0" / "main.py").read_text(encoding="utf-8")
    # Direct child of the task root, exactly like program_0/ (the baseline
    # resolves corpus.jsonl relative to its own location); cleaned up here.
    with tempfile.TemporaryDirectory(dir=task_dir, prefix=".parity-codegen-") as td:
        written = generate_candidate(task_dir, baseline_src, Path(td))
        score = score_candidate(task_dir, written)
    ok = abs(score - 1.0) < 1e-9
    detail = (
        f"medical-evidence baseline source regenerated via labs.codegen and "
        f"scored by the sealed evaluator: score={score:.6f} "
        f"(conformance baseline 1.000000)"
    )
    return ("pass" if ok else "fail"), detail


def _check_radiomics(root: Path, ctx: dict) -> tuple[str, str]:
    from .radiomics_lite import extract_features

    feats = extract_features([[7.0, 7.0, 7.0, 7.0]] * 4)
    ok = feats["mean"] == 7.0 and feats["std"] == 0.0 and feats["voxel_count"] == 16.0
    detail = (
        f"radiomics-lite on constant 4x4 array of 7.0: "
        f"mean={feats['mean']:.6f} std={feats['std']:.6f} "
        f"voxel_count={feats['voxel_count']:.0f}"
    )
    return ("pass" if ok else "fail"), detail


def _check_survival(root: Path, ctx: dict) -> tuple[str, str]:
    from .survival import kaplan_meier

    # Hand-checked: (5,e)(6,c)(6,e)(9,e)(10,c) -> S = 0.8, 0.6, 0.3; median 9.
    result = kaplan_meier([5, 6, 6, 9, 10], [1, 0, 1, 1, 0])
    expected_survival = [0.8, 0.6, 0.3]
    ok = (
        result["times"] == [5.0, 6.0, 9.0]
        and len(result["survival"]) == len(expected_survival)
        and all(abs(a - b) < 1e-9 for a, b in zip(result["survival"], expected_survival))
        and result["median_survival"] == 9.0
    )
    detail = (
        f"kaplan_meier hand-checked vector: "
        f"times={[int(t) for t in result['times']]} "
        f"survival={[round(s, 6) for s in result['survival']]} "
        f"median_survival={result['median_survival']}"
    )
    return ("pass" if ok else "fail"), detail


def _check_fhir(root: Path, ctx: dict) -> tuple[str, str]:
    from .contextdesk.receipt import fhir_lite_bundle
    from .fhir_check import check_bundle

    evidence_map = ctx.get("verified_evidence_map") or _fixture_evidence_map(root)
    bundle = fhir_lite_bundle(
        run_id="parity-dryrun-1",
        pseudonym="composite-001",
        evidence_map=evidence_map,
        receipt_sha256=hashlib.sha256(b"parity-dryrun-receipt").hexdigest(),
        recorded=ctx["generated_at"],
    )
    violations = check_bundle(bundle)
    if not violations:
        return "pass", (
            "contextdesk fhir_lite_bundle passed labs.fhir_check.check_bundle: "
            "0 violations"
        )
    return "fail", (
        "contextdesk fhir_lite_bundle failed labs.fhir_check.check_bundle: "
        + "; ".join(violations[:3])
    )


def _check_receipt_bridge(root: Path, ctx: dict) -> tuple[str, str]:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import (
        Encoding,
        PublicFormat,
    )

    from .. import signing
    from .receipt_bridge import verify_any
    from .receipts import sign_receipt

    # Fixed test keys: deterministic receipts, no key material in output.
    labs_key = b"\x01" * 32
    labs_receipt = sign_receipt({"job_id": "parity-1", "verdict": "passed"}, labs_key)
    priv = Ed25519PrivateKey.from_private_bytes(b"\x02" * 32)
    pub_pem = priv.public_key().public_bytes(
        Encoding.PEM, PublicFormat.SubjectPublicKeyInfo
    )
    head_hash = hashlib.sha256(b"parity-dryrun-manifest").hexdigest()
    core_receipt = {
        **_unsigned_core_receipt(head_hash),
        "scheme": "ed25519-v1",
        "signature": signing.sign(priv, head_hash.encode("utf-8")).hex(),
    }
    labs_result = verify_any(labs_receipt)
    core_result = verify_any(core_receipt, core_public_pem=pub_pem)
    unsigned_result = verify_any(_unsigned_core_receipt(head_hash))
    if "cryptography_unavailable" in {
        labs_result["reason"], core_result["reason"]
    }:
        return "blocked", (
            "blocked: cryptography unavailable for signed-receipt "
            "verification offline"
        )
    ok = (
        labs_result == {"ok": True, "format": "labs", "reason": "ok"}
        and core_result == {"ok": True, "format": "core", "reason": "ok"}
        and unsigned_result["ok"] is False
        and unsigned_result["reason"] == "unsigned_dev_not_trusted"
    )
    detail = (
        f"receipt_bridge.verify_any: labs ok={labs_result['ok']} "
        f"reason={labs_result['reason']}; core ed25519-v1 "
        f"ok={core_result['ok']} reason={core_result['reason']}; "
        f"unsigned-dev ok={unsigned_result['ok']} "
        f"reason={unsigned_result['reason']} (rejected by default)"
    )
    return ("pass" if ok else "fail"), detail


def _check_public_benchmarks(root: Path, ctx: dict) -> tuple[str, str]:
    from ..benchmark import run_corpus_gates

    try:
        items = run_corpus_gates(
            root / "benchmarks" / "replication-corpus",
            include_adapter=False,
        )
    except FileNotFoundError as exc:
        return "blocked", f"blocked: {exc}"
    baseline = [i for i in items if i["kind"] == "corpus_baseline"]
    negative = [i for i in items if i["kind"] == "corpus_negative_control"]
    passed = sum(1 for i in items if i["status"] == "pass")
    failed = sum(1 for i in items if i["status"] == "fail")
    blocked = sum(1 for i in items if i["status"] == "blocked")
    not_run = sum(1 for i in items if i["status"] == "not_run")
    baseline_pass = sum(1 for i in baseline if i["status"] == "pass")
    negative_rejected = sum(1 for i in negative if i["status"] == "pass")
    detail = (
        "pinned replication corpus via benchmark.run_corpus_gates: "
        f"tasks={len(baseline)} passed={passed} failed={failed} "
        f"blocked={blocked} not_run={not_run} "
        f"baseline_pass={baseline_pass}/{len(baseline)} "
        f"negative_rejected={negative_rejected}/{len(negative)}"
    )
    if not baseline or failed:
        return "fail", detail
    if blocked:
        return "blocked", detail
    if not_run:
        return "not_run", detail
    if passed == len(items) and items:
        return "pass", detail
    return "fail", detail


_EXECUTED = {
    1: _check_conformance,
    2: _check_core_receipt,
    8: _check_policy,
    9: _check_skills,
    13: _check_verifier,
    14: _check_hypotheses,
    15: _check_deep_research,
    16: _check_codegen,
    22: _check_radiomics,
    23: _check_survival,
    26: _check_fhir,
    29: _check_receipt_bridge,
    30: _check_public_benchmarks,
}


def run_parity_dryrun(
    root: str | Path,
    *,
    generated_at: str | datetime | None = None,
) -> dict:
    """Run every offline-executable parity check against repo ``root``.

    Returns ``{"generated_at": str, "rows": [...], "summary": {...}}``
    with one row per PARITY-PLAN.md matrix entry (ids 1..31, in order).
    ``generated_at`` may be an ISO string or a ``datetime``; when omitted
    the current UTC time is used. No network access; a failing or
    missing optional dependency degrades only its own row.
    """

    repo_root = Path(root)
    stamp = _format_generated_at(generated_at)
    ctx: dict = {"generated_at": stamp}
    rows: list[dict] = []
    for row_id in sorted(_CAPABILITIES):
        capability = _CAPABILITIES[row_id]
        check = _EXECUTED.get(row_id)
        if check is None:
            if row_id in _BLOCKED:
                status, detail = "blocked", _BLOCKED[row_id]
            else:
                status, detail = "not_run", _NOT_RUN[row_id]
        else:
            try:
                status, detail = check(repo_root, ctx)
            except ImportError as exc:
                status, detail = (
                    "blocked",
                    f"blocked: optional dependency unavailable offline: {exc}",
                )
            except Exception as exc:  # harness must report, never crash
                status, detail = "fail", f"error: {type(exc).__name__}: {exc}"
        rows.append(
            {"id": row_id, "capability": capability,
             "status": status, "detail": detail}
        )
    summary = {
        "pass": sum(1 for r in rows if r["status"] == "pass"),
        "fail": sum(1 for r in rows if r["status"] == "fail"),
        "blocked": sum(1 for r in rows if r["status"] == "blocked"),
        "not_run": sum(1 for r in rows if r["status"] == "not_run"),
        "total": len(rows),
    }
    return {"generated_at": stamp, "rows": rows, "summary": summary}
