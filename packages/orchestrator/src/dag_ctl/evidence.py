import io, json, re, time, uuid
from pathlib import Path
from jsonschema import Draft202012Validator
from . import intents, streamer
from .db import fail, now_ms, write_tx
from .models import canonical_sha256
SCHEMAS = Path(__file__).resolve().parents[2] / "schemas"
EVIDENCE_SCHEMA, REVIEW_SCHEMA = [json.loads((SCHEMAS / n).read_text(encoding="utf-8")) for n in ("dirgha-evidence-v1.schema.json", "review-v1.schema.json")]
EVIDENCE_VALIDATOR, REVIEW_VALIDATOR = Draft202012Validator(EVIDENCE_SCHEMA), Draft202012Validator(REVIEW_SCHEMA)
SHA_RE, COMMIT_RE = re.compile(r"^sha256:[0-9a-f]{64}$"), re.compile(r"^[0-9a-f]{40}$")
CHECKER_KINDS = ("git-diff", "ci-fast", "arniko-sast")
DEFAULT_NEGATIVE_CONTROLS = ("unknown-is-not-clean", "skip-is-not-pass", "wrong-head-is-not-satisfied")
def _crypto():
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
        from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
        return Ed25519PrivateKey, Ed25519PublicKey, Encoding, PublicFormat
    except ImportError:
        fail("crypto_unavailable", "cryptography package required for Ed25519 signing")
def generate_key(): Ed25519PrivateKey, _, Encoding, PublicFormat = _crypto(); priv = Ed25519PrivateKey.generate(); return priv, priv.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
def _canonical_bytes(obj): return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
def sign_canonical(priv, obj): return priv.sign(_canonical_bytes(obj)).hex()
def verify_canonical(pub_hex, obj, signature_hex):
    _, Ed25519PublicKey, _, _ = _crypto()
    try: Ed25519PublicKey.from_public_bytes(bytes.fromhex(pub_hex)).verify(bytes.fromhex(signature_hex), _canonical_bytes(obj)); return True
    except Exception: return False
def unsigned(doc): return {k: v for k, v in doc.items() if k != "signature"}
def _check_sha(value, name): return value if isinstance(value, str) and SHA_RE.match(value) else fail("validation_error", f"{name} must be sha256:<64 hex>", field=name)
def execution_key_sha256(*, base_tree_sha256, head_git_commit, patch_sha256, toolchain_sha256, image_sha256, sandbox_attestation_sha256, command_sha256):
    if not isinstance(head_git_commit, str) or not COMMIT_RE.match(head_git_commit): fail("validation_error", "head_git_commit must be a 40-char lowercase git commit")
    fields = {"base_tree_sha256": base_tree_sha256, "patch_sha256": patch_sha256, "toolchain_sha256": toolchain_sha256, "image_sha256": image_sha256, "sandbox_attestation_sha256": sandbox_attestation_sha256, "command_sha256": command_sha256}
    for name, value in fields.items(): _check_sha(value, name)
    return "sha256:" + canonical_sha256({**fields, "head_git_commit": head_git_commit})
_compute_exec_key = execution_key_sha256
def seal_evidence(conn, *, root_dag_id, node_id, node_version, attempt_id, epoch, kind, base_tree_sha256, head_git_commit, patch_sha256, toolchain_sha256, image_sha256, sandbox_attestation_sha256, command, producer_did, stream, before_fixture, negative_controls=DEFAULT_NEGATIVE_CONTROLS, result="pass", retention_class="mission-evidence", private_key, signer_key_id, evidence_id=None, chunk_size=streamer.MAX_CHUNK_BYTES, spool_limit=2 * streamer.MAX_CHUNK_BYTES, created_at=None):
    if not isinstance(command, str) or not command: fail("validation_error", "command must be a non-empty string")
    command_sha256 = "sha256:" + canonical_sha256({"command": command})
    exec_key = execution_key_sha256(base_tree_sha256=base_tree_sha256, head_git_commit=head_git_commit, patch_sha256=patch_sha256, toolchain_sha256=toolchain_sha256, image_sha256=image_sha256, sandbox_attestation_sha256=sandbox_attestation_sha256, command_sha256=command_sha256)
    stored = streamer.store_stream(conn, stream, root_dag_id=root_dag_id, retention_class=retention_class, chunk_size=chunk_size, spool_limit=spool_limit)
    body = {"schema": "dirgha.evidence/v1", "evidence_id": evidence_id or "evidence-" + uuid.uuid4().hex, "root_dag_id": root_dag_id, "node_id": node_id, "node_version": node_version, "attempt_id": attempt_id, "epoch": epoch, "kind": kind, "base_tree_sha256": base_tree_sha256, "head_git_commit": head_git_commit, "patch_sha256": patch_sha256, "toolchain_sha256": toolchain_sha256, "image_sha256": image_sha256, "sandbox_attestation_sha256": sandbox_attestation_sha256, "command_sha256": command_sha256, "command": command, "producer_did": producer_did, "chunks": stored["chunks"], "content_sha256": stored["content_sha256"], "tier_uri": stored["tier_uri"], "retention_class": retention_class, "before_fixture": before_fixture, "negative_controls": list(negative_controls), "result": result, "created_at": created_at or time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
    errors = [e.message for e in EVIDENCE_VALIDATOR.iter_errors({**body, "signature": "0" * 128})]
    if errors: fail("validation_error", "evidence envelope failed schema validation", errors=errors[:10])
    body["signature"] = sign_canonical(private_key, body)
    with write_tx(conn):
        conn.execute("INSERT INTO evidence_envelopes(evidence_id,root_dag_id,node_id,node_version,kind,base_tree_sha256,head_git_commit,execution_key_sha256,producer_did,content_sha256,signature,signer_key_id,body_json,created_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (body["evidence_id"], root_dag_id, node_id, node_version, kind, base_tree_sha256, head_git_commit, exec_key, producer_did, stored["content_sha256"], body["signature"], signer_key_id, json.dumps(body, sort_keys=True), now_ms(conn)))
        intents.append_receipt(conn, root_dag_id, f"evidence:{body['evidence_id']}:sealed", {"event": "evidence_sealed", "evidence_id": body["evidence_id"], "kind": kind, "content_sha256": stored["content_sha256"]})
    return body
def verify_evidence(body, signer_keys, signer_key_id=None):
    errors = [e.message for e in EVIDENCE_VALIDATOR.iter_errors(body)]
    if errors: fail("validation_error", "evidence envelope failed schema validation", errors=errors[:10])
    key = signer_keys.get(signer_key_id)
    if key is None: fail("unknown_signer", f"no trusted key for signer {signer_key_id}", signer_key_id=signer_key_id)
    if not verify_canonical(key, unsigned(body), body["signature"]): fail("invalid_evidence_signature", "evidence signature verification failed", evidence_id=body["evidence_id"])
    return True
def get_evidence(conn, root_dag_id, evidence_id):
    row = conn.execute("SELECT * FROM evidence_envelopes WHERE root_dag_id=? AND evidence_id=?", (root_dag_id, evidence_id)).fetchone()
    if row is None: fail("evidence_not_found", f"evidence {evidence_id} not found", evidence_id=evidence_id)
    return {**dict(row), "body": json.loads(row["body_json"])}
def grant_checker_bundle(conn, *, root_dag_id, node_id, node_version, head_git_commit, execution_key_sha256, signer_keys, maker_did=None):
    bundle, base_tree = {}, None
    for kind in CHECKER_KINDS:
        rows = conn.execute("SELECT * FROM evidence_envelopes WHERE root_dag_id=? AND node_id=? AND node_version=? AND kind=? AND head_git_commit=? AND execution_key_sha256=? ORDER BY created_at_ms DESC", (root_dag_id, node_id, node_version, kind, head_git_commit, execution_key_sha256)).fetchall()
        if not rows:
            other = conn.execute("SELECT head_git_commit FROM evidence_envelopes WHERE root_dag_id=? AND node_id=? AND node_version=? AND kind=? LIMIT 1", (root_dag_id, node_id, node_version, kind)).fetchone()
            if other is not None and other["head_git_commit"] != head_git_commit: fail("wrong_head", f"{kind} evidence is for a different head", kind=kind, head_git_commit=head_git_commit)
            fail("evidence_incomplete", f"checker bundle is missing exact-head {kind} evidence", kind=kind)
        if len(rows) > 1: fail("ambiguous_evidence", f"multiple {kind} evidence rows exist for one execution key", kind=kind)
        row, body = rows[0], json.loads(rows[0]["body_json"])
        verify_evidence(body, signer_keys, row["signer_key_id"])
        recomputed = _compute_exec_key(base_tree_sha256=body["base_tree_sha256"], head_git_commit=body["head_git_commit"], patch_sha256=body["patch_sha256"], toolchain_sha256=body["toolchain_sha256"], image_sha256=body["image_sha256"], sandbox_attestation_sha256=body["sandbox_attestation_sha256"], command_sha256=body["command_sha256"])
        if body["head_git_commit"] != head_git_commit or recomputed != execution_key_sha256: fail("evidence_mismatch", f"{kind} evidence execution key does not match the candidate", kind=kind)
        if body["kind"] != kind: fail("evidence_mismatch", "evidence kind mismatch", kind=kind)
        if base_tree is None: base_tree = body["base_tree_sha256"]
        elif base_tree != body["base_tree_sha256"]: fail("evidence_mismatch", "evidence base tree differs across the checker bundle")
        if maker_did is not None and kind in ("ci-fast", "arniko-sast") and body["producer_did"] == maker_did: fail("maker_evidence_contamination", f"{kind} evidence was produced by the maker DID", kind=kind)
        bundle[kind] = {"evidence_id": row["evidence_id"], "body": body, "content_sha256": row["content_sha256"], "chunks": body["chunks"]}
    return {"root_dag_id": root_dag_id, "node_id": node_id, "node_version": node_version, "head_git_commit": head_git_commit, "execution_key_sha256": execution_key_sha256, "base_tree_sha256": base_tree, "evidence": bundle}
def read_evidence_page(conn, bundle, kind, *, offset=0, length=streamer.MAX_CHUNK_BYTES):
    item = bundle["evidence"].get(kind)
    if item is None: fail("evidence_not_granted", f"evidence kind {kind!r} is not in the checker grant", kind=kind)
    return streamer.read_stream(conn, item["chunks"], offset=offset, length=length)
def run_pinned_sast(conn, runner, *, root_dag_id, node_id, node_version, attempt_id, epoch, base_tree_sha256, head_git_commit, patch_sha256, toolchain_sha256, image_sha256, sandbox_attestation_sha256, pinned_toolchain_sha256, pinned_command, producer_did, private_key, signer_key_id, before_fixture, chunk_size=streamer.MAX_CHUNK_BYTES, spool_limit=2 * streamer.MAX_CHUNK_BYTES):
    if toolchain_sha256 != pinned_toolchain_sha256: fail("sast_toolchain_mismatch", "SAST toolchain is not the pinned toolchain", expected=pinned_toolchain_sha256, got=toolchain_sha256)
    result = runner(head_git_commit, pinned_command)
    if not isinstance(result, dict): fail("sast_unknown", "SAST runner returned no structured result; failing closed")
    outcome = result.get("result")
    if outcome not in ("pass", "fail"): fail("sast_unknown", f"SAST result {outcome!r} is unknown; failing closed", result=outcome)
    if result.get("toolchain_sha256") != pinned_toolchain_sha256: fail("sast_toolchain_mismatch", "SAST run reported a different toolchain")
    if result.get("command") != pinned_command: fail("sast_command_mismatch", "SAST run reported a different command")
    output = result.get("output", b""); output = output.encode("utf-8") if isinstance(output, str) else output
    if not isinstance(output, (bytes, bytearray)): fail("sast_unknown", "SAST runner output is not bytes")
    return seal_evidence(conn, root_dag_id=root_dag_id, node_id=node_id, node_version=node_version, attempt_id=attempt_id, epoch=epoch, kind="arniko-sast", base_tree_sha256=base_tree_sha256, head_git_commit=head_git_commit, patch_sha256=patch_sha256, toolchain_sha256=toolchain_sha256, image_sha256=image_sha256, sandbox_attestation_sha256=sandbox_attestation_sha256, command=pinned_command, producer_did=producer_did, stream=io.BytesIO(bytes(output) or b"(no output)"), before_fixture=before_fixture, negative_controls=DEFAULT_NEGATIVE_CONTROLS, result=outcome, private_key=private_key, signer_key_id=signer_key_id, chunk_size=chunk_size, spool_limit=spool_limit)
