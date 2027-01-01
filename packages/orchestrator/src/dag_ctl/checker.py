import json, uuid
from . import evidence, intents
from .db import fail, now_ms, write_tx
from .streamer import MAX_CHUNK_BYTES
ALLOWED_KINDS = evidence.CHECKER_KINDS
BLOCKING_SEVERITIES = ("blocker",)
class CheckerContext:
    def __init__(self, conn, bundle): self._conn, self.bundle, self.allowed_kinds = conn, bundle, ALLOWED_KINDS
    def read(self, kind, *, offset=0, length=MAX_CHUNK_BYTES): return evidence.read_evidence_page(self._conn, self.bundle, kind, offset=offset, length=length)
def checker_context(conn, *, root_dag_id, node_id, node_version, head_git_commit, execution_key_sha256, signer_keys, maker_did=None, checker_did=None):
    if maker_did is not None and checker_did is not None and maker_did == checker_did: fail("identity_collision", "checker DID must differ from the maker DID")
    return CheckerContext(conn, evidence.grant_checker_bundle(conn, root_dag_id=root_dag_id, node_id=node_id, node_version=node_version, head_git_commit=head_git_commit, execution_key_sha256=execution_key_sha256, signer_keys=signer_keys, maker_did=maker_did))
def _validate_findings(findings):
    if not isinstance(findings, (list, tuple)): fail("validation_error", "findings must be a list")
    out = []
    for index, finding in enumerate(findings):
        if not isinstance(finding, dict): fail("validation_error", "finding must be an object", index=index)
        missing = [k for k in ("id", "severity", "path", "evidence_digest", "summary") if k not in finding]
        if missing: fail("validation_error", "finding is missing required fields", index=index, missing=missing)
        if finding["severity"] not in ("blocker", "major", "minor", "note"): fail("validation_error", "invalid finding severity", index=index)
        evidence._check_sha(finding["evidence_digest"], "evidence_digest")
        if not isinstance(finding["summary"], str) or not finding["summary"].strip() or len(finding["summary"]) > 500: fail("validation_error", "finding summary must be 1..500 chars", index=index)
        out.append({k: finding[k] for k in ("id", "severity", "path", "evidence_digest", "summary")})
    return out
def submit_review(conn, *, root_dag_id, node_id, node_version, candidate_attempt_id, checker_attempt_id, maker_id, reviewer_id, maker_did, reviewer_did, head_git_commit, execution_key_sha256, verdict, checker_private_key, reviewer_public_key_hex, signer_keys, findings=(), abstain_reason=None, domain_receipts=(), required_domain_receipts=(), review_id=None):
    if maker_id == reviewer_id or maker_did == reviewer_did: fail("identity_collision", "reviewer must be a distinct identity from the maker")
    if candidate_attempt_id == checker_attempt_id: fail("attempt_collision", "checker attempt must differ from the candidate attempt")
    if verdict not in ("approve", "reject", "abstain"): fail("invalid_verdict", "verdict must be approve, reject or abstain", verdict=verdict)
    findings = _validate_findings(findings); receipts = list(domain_receipts)
    missing_receipts = [r for r in required_domain_receipts if r not in receipts]
    if missing_receipts: fail("missing_domain_receipt", "required domain receipts are missing", missing=missing_receipts)
    ctx = checker_context(conn, root_dag_id=root_dag_id, node_id=node_id, node_version=node_version, head_git_commit=head_git_commit, execution_key_sha256=execution_key_sha256, signer_keys=signer_keys, maker_did=maker_did, checker_did=reviewer_did)
    bundle = ctx.bundle["evidence"]; diff, ci, sast = bundle["git-diff"]["body"], bundle["ci-fast"]["body"], bundle["arniko-sast"]["body"]
    if diff["head_git_commit"] != head_git_commit: fail("wrong_head", "diff evidence is not for the exact head")
    if verdict == "approve":
        if ci["result"] != "pass": fail("ci_not_passing", f"ci-fast result is {ci['result']!r}, not pass", result=ci["result"])
        if sast["result"] != "pass": fail("sast_not_passing", f"arniko-sast result is {sast['result']!r}, not pass", result=sast["result"])
        blocking = [f["id"] for f in findings if f["severity"] in BLOCKING_SEVERITIES]
        if blocking: fail("blocking_findings", "approve verdict cannot carry blocking findings", findings=blocking)
        if abstain_reason is not None: fail("validation_error", "approve verdict cannot carry an abstain_reason")
        eligible = 1
    elif verdict == "abstain":
        if not isinstance(abstain_reason, str) or not abstain_reason.strip() or len(abstain_reason) > 500: fail("abstain_reason_required", "abstain requires a bounded non-empty reason")
        eligible = 0
    else: eligible, abstain_reason = 0, None
    doc = {"schema": "dirgha.review/v1", "review_id": review_id or "review-" + uuid.uuid4().hex, "root_dag_id": root_dag_id, "node_id": node_id, "node_version": node_version, "candidate_attempt_id": candidate_attempt_id, "checker_attempt_id": checker_attempt_id, "maker_id": maker_id, "reviewer_id": reviewer_id, "maker_did": maker_did, "reviewer_did": reviewer_did, "head_git_commit": head_git_commit, "diff_evidence_id": bundle["git-diff"]["evidence_id"], "ci_evidence_id": bundle["ci-fast"]["evidence_id"], "sast_evidence_id": bundle["arniko-sast"]["evidence_id"], "domain_receipts": receipts, "verdict": verdict, "findings": findings, "abstain_reason": abstain_reason}
    errors = [e.message for e in evidence.REVIEW_VALIDATOR.iter_errors({**doc, "signature": "0" * 128})]
    if errors: fail("validation_error", "review failed schema validation", errors=errors[:10])
    doc["signature"] = evidence.sign_canonical(checker_private_key, doc)
    if not evidence.verify_canonical(reviewer_public_key_hex, evidence.unsigned(doc), doc["signature"]): fail("invalid_review_signature", "review signature does not verify under the reviewer key")
    with write_tx(conn):
        conn.execute("INSERT INTO reviews(review_id,root_dag_id,node_id,node_version,candidate_attempt_id,checker_attempt_id,maker_id,reviewer_id,maker_did,reviewer_did,head_git_commit,diff_evidence_id,ci_evidence_id,sast_evidence_id,verdict,findings_json,abstain_reason,signature,eligible,created_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (doc["review_id"], root_dag_id, node_id, node_version, candidate_attempt_id, checker_attempt_id, maker_id, reviewer_id, maker_did, reviewer_did, head_git_commit, doc["diff_evidence_id"], doc["ci_evidence_id"], doc["sast_evidence_id"], verdict, json.dumps(findings, sort_keys=True), abstain_reason, doc["signature"], eligible, now_ms(conn)))
        receipt = intents.append_receipt(conn, root_dag_id, f"review:{doc['review_id']}:submitted", {"event": "review_submitted", "review_id": doc["review_id"], "verdict": verdict, "eligible": bool(eligible), "head_git_commit": head_git_commit})
    return {"review": doc, "eligible": bool(eligible), "disposition": "eligible" if eligible else "held", "receipt_seq": receipt["seq"]}
def review_eligible(conn, review_id):
    row = conn.execute("SELECT * FROM reviews WHERE review_id=?", (review_id,)).fetchone()
    if row is None: fail("review_not_found", f"review {review_id} does not exist", review_id=review_id)
    return bool(row["eligible"]) and row["verdict"] == "approve" and row["abstain_reason"] is None
