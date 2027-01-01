import json
from . import evidence, intents
from .db import fail, now_ms, write_tx
from .models import canonical_sha256
SIGNAL_TYPES = ("renew", "cancel", "expire", "authorize"); SIGNAL_ALIASES = {"approval": "authorize"}; REQUIRED_KINDS = ("git-diff", "ci-fast", "arniko-sast")
def register_issuer(conn, *, issuer, public_key_hex, allowed_types, policy_version):
    if not isinstance(issuer, str) or not issuer: fail("validation_error", "issuer must be non-empty")
    if not isinstance(public_key_hex, str) or len(public_key_hex) != 64: fail("validation_error", "public_key_hex must be 32-byte hex")
    types = list(allowed_types)
    if not types or any(t not in SIGNAL_TYPES for t in types): fail("validation_error", f"allowed_types must be a subset of {list(SIGNAL_TYPES)}")
    if not isinstance(policy_version, str) or not policy_version: fail("validation_error", "policy_version must be non-empty")
    with write_tx(conn):
        conn.execute("INSERT INTO signal_issuers(issuer,public_key_hex,allowed_types_json,policy_version) VALUES (?,?,?,?) ON CONFLICT(issuer) DO UPDATE SET public_key_hex=excluded.public_key_hex, allowed_types_json=excluded.allowed_types_json, policy_version=excluded.policy_version", (issuer, public_key_hex, json.dumps(types), policy_version))
        return {"issuer": issuer, "allowed_types": types, "policy_version": policy_version}
def signal_message(*, root_dag_id, signal_type, subject_type, subject_id, expected_subject_version, expected_lease_epoch, expected_policy_version, issuer, actor_identity, payload, nonce, expires_at_ms):
    return {"root_dag_id": root_dag_id, "signal_type": signal_type, "subject_type": subject_type, "subject_id": subject_id, "expected_subject_version": expected_subject_version, "expected_lease_epoch": expected_lease_epoch, "expected_policy_version": expected_policy_version, "issuer": issuer, "actor_identity": actor_identity, "payload": payload, "nonce": nonce, "expires_at_ms": expires_at_ms}
def sign_signal(private_key, **fields):
    fields["signal_type"] = SIGNAL_ALIASES.get(fields.get("signal_type"), fields.get("signal_type"))
    return evidence.sign_canonical(private_key, signal_message(**fields))
def _current_version(conn, root_dag_id, subject_id): row = conn.execute("SELECT MAX(node_version) AS v FROM queue_entries WHERE root_dag_id=? AND node_id=?", (root_dag_id, subject_id)).fetchone(); return None if row is None or row["v"] is None else int(row["v"])
def _active_lease_epoch(conn, subject_id): row = conn.execute("SELECT fence_token FROM leases WHERE node_id=? AND status='active'", (subject_id,)).fetchone(); return None if row is None else int(row["fence_token"])
def _check_evidence(conn, *, root_dag_id, subject_type, subject_id, expected_subject_version, payload, signer_keys=None):
    if subject_type != "node": return None
    ids, head = payload.get("evidence_ids"), payload.get("head_git_commit")
    if not isinstance(ids, list) or len(ids) != 3 or not isinstance(head, str): return "approval payload must carry exact-head evidence_ids and head_git_commit"
    kinds, exec_key, base_tree = set(), None, None
    for evidence_id in ids:
        row = conn.execute("SELECT * FROM evidence_envelopes WHERE root_dag_id=? AND evidence_id=?", (root_dag_id, evidence_id)).fetchone()
        if row is None or row["node_id"] != subject_id or row["node_version"] != expected_subject_version or row["head_git_commit"] != head: return f"evidence {evidence_id} is not bound to the approved subject/head"
        if json.loads(row["body_json"]).get("result") != "pass": return f"evidence {evidence_id} result is not pass"
        body = json.loads(row["body_json"]); key = (signer_keys or {}).get(row["signer_key_id"])
        if key is None or not evidence.verify_canonical(key, evidence.unsigned(body), body["signature"]): return f"evidence {evidence_id} signature is not from a trusted signer"
        if exec_key is None: exec_key, base_tree = row["execution_key_sha256"], row["base_tree_sha256"]
        elif exec_key != row["execution_key_sha256"] or base_tree != row["base_tree_sha256"]: return "approval evidence must share one execution key and base tree"
        kinds.add(row["kind"])
    return None if kinds == set(REQUIRED_KINDS) else "approval evidence must be exactly git-diff, ci-fast and arniko-sast"
def submit_signal(conn, *, root_dag_id, signal_type, subject_type, subject_id, expected_subject_version, expected_policy_version, issuer, actor_identity, payload, nonce, expires_at_ms, signature, expected_lease_epoch=None, signer_keys=None, at_ms=None):
    signal_type = SIGNAL_ALIASES.get(signal_type, signal_type)
    if signal_type not in SIGNAL_TYPES: fail("invalid_signal_type", f"signal_type must be one of {list(SIGNAL_TYPES)}", signal_type=signal_type)
    if not isinstance(nonce, str) or not nonce: fail("validation_error", "nonce must be non-empty")
    if isinstance(expires_at_ms, bool) or not isinstance(expires_at_ms, int): fail("validation_error", "expires_at_ms must be integer epoch ms")
    if not isinstance(payload, dict): fail("validation_error", "payload must be an object")
    now = now_ms(conn) if at_ms is None else at_ms
    message = signal_message(root_dag_id=root_dag_id, signal_type=signal_type, subject_type=subject_type, subject_id=subject_id, expected_subject_version=expected_subject_version, expected_lease_epoch=expected_lease_epoch, expected_policy_version=expected_policy_version, issuer=issuer, actor_identity=actor_identity, payload=payload, nonce=nonce, expires_at_ms=expires_at_ms)
    payload_sha256 = "sha256:" + canonical_sha256(payload)
    proof_digest = "sha256:" + canonical_sha256({"message": message, "signature": signature})
    signal_id = "signal-" + canonical_sha256({"root": root_dag_id, "issuer": issuer, "nonce": nonce})[:24]
    error, issuer_row = None, conn.execute("SELECT * FROM signal_issuers WHERE issuer=?", (issuer,)).fetchone()
    if issuer_row is None: error = ("unknown_issuer", f"issuer {issuer} is not registered")
    elif signal_type not in json.loads(issuer_row["allowed_types_json"]): error = ("issuer_not_allowed", f"issuer {issuer} is not allowed to send {signal_type}")
    elif expected_policy_version != issuer_row["policy_version"]: error = ("policy_mismatch", f"policy version {expected_policy_version!r} does not match issuer policy {issuer_row['policy_version']!r}")
    elif not evidence.verify_canonical(issuer_row["public_key_hex"], message, signature): error = ("invalid_signal_signature", "signal signature verification failed")
    elif expires_at_ms <= now: error = ("signal_expired", "signal is expired", {"expires_at_ms": expires_at_ms, "now_ms": now})
    elif _current_version(conn, root_dag_id, subject_id) != expected_subject_version: error = ("stale_signal_version", "signal targets a stale subject version")
    elif signal_type == "authorize" and expected_lease_epoch is None: error = ("lease_epoch_required", "authorize signals require expected_lease_epoch")
    elif expected_lease_epoch is not None and _active_lease_epoch(conn, subject_id) != expected_lease_epoch: error = ("stale_lease_epoch", "signal targets a stale lease epoch")
    else:
        reason = _check_evidence(conn, root_dag_id=root_dag_id, subject_type=subject_type, subject_id=subject_id, expected_subject_version=expected_subject_version, payload=payload, signer_keys=signer_keys)
        if reason is not None: error = ("signal_evidence_mismatch", reason)
    disposition, reason_code = ("applied", None) if error is None else ("rejected", error[0])
    with write_tx(conn):
        if conn.execute("SELECT 1 FROM durable_signals WHERE root_dag_id=? AND issuer=? AND nonce=?", (root_dag_id, issuer, nonce)).fetchone(): fail("signal_replayed", f"signal nonce {nonce} was already used by {issuer}", issuer=issuer, nonce=nonce)
        receipt_id = f"signal:{signal_id}:{disposition}"
        conn.execute("INSERT INTO durable_signals(signal_id,root_dag_id,subject_type,subject_id,expected_subject_version,expected_lease_epoch,expected_policy_version,signal_type,issuer,actor_identity,payload_json,payload_sha256,proof_digest,nonce,expires_at_ms,disposition,disposition_reason,receipt_event_id,created_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (signal_id, root_dag_id, subject_type, subject_id, expected_subject_version, expected_lease_epoch, expected_policy_version, signal_type, issuer, actor_identity, json.dumps(payload, sort_keys=True), payload_sha256, proof_digest, nonce, expires_at_ms, disposition, reason_code, receipt_id, now))
        receipt = intents.append_receipt(conn, root_dag_id, receipt_id, {"event": f"signal_{disposition}", "signal_id": signal_id, "signal_type": signal_type, "issuer": issuer, "subject_id": subject_id, "reason": reason_code})
    if error is not None: fail(error[0], error[1], signal_id=signal_id, disposition="rejected", **(error[2] if len(error) > 2 else {}))
    return {"signal_id": signal_id, "signal_type": signal_type, "disposition": disposition, "receipt_seq": receipt["seq"], "payload_sha256": payload_sha256, "proof_digest": proof_digest}
