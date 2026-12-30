import json
from .db import DagError, fail, now_ms, write_tx
from .models import canonical_sha256
class EffectAdapter:
    name = ""; supports_idempotency = False
    def send(self, intent): raise NotImplementedError
    def observe(self, intent): raise NotImplementedError
def append_receipt(conn, root_dag_id, event_id, body):
    record = {"schema": "dirgha.receipt/v1", "event_id": event_id, "root_dag_id": root_dag_id, "body": body}
    body_sha256 = "sha256:" + canonical_sha256(record)
    row = conn.execute("SELECT seq, body_sha256 FROM receipt_log WHERE root_dag_id=? AND event_id=?", (root_dag_id, event_id)).fetchone()
    if row is not None:
        if row["body_sha256"] != body_sha256: fail("receipt_conflict", f"receipt event {event_id} exists with a different body", event_id=event_id)
        return {"seq": row["seq"], "body_sha256": body_sha256, "replayed": True}
    last = conn.execute("SELECT seq, body_sha256 FROM receipt_log WHERE root_dag_id=? ORDER BY seq DESC LIMIT 1", (root_dag_id,)).fetchone()
    seq, prev = (last["seq"] + 1, last["body_sha256"]) if last is not None else (1, None)
    conn.execute("INSERT INTO receipt_log(root_dag_id,seq,event_id,prev_sha256,body_sha256,body_json,recorded_at_ms) VALUES (?,?,?,?,?,?,?)", (root_dag_id, seq, event_id, prev, body_sha256, json.dumps(record, sort_keys=True), now_ms(conn)))
    return {"seq": seq, "prev_sha256": prev, "body_sha256": body_sha256, "replayed": False}
def intent_identity(root_dag_id, node_id, node_version, effect_domain, effect_kind, effect_key):
    intent_id = "sha256:" + canonical_sha256({"root": root_dag_id, "domain": effect_domain, "node": node_id, "version": node_version, "effect": effect_kind, "key": effect_key})
    return intent_id, f"{root_dag_id}:{node_id}:{node_version}:{effect_domain}:{effect_kind}:{effect_key}"
def _prepare(conn, *, root_dag_id, node_id, node_version, effect_domain, effect_kind, effect_key, request, actor_did, expected_epoch=0, attempt_fence=1, provider_key=None, receipt_event_id=None):
    if not isinstance(effect_key, str) or not effect_key: fail("validation_error", "effect_key must be a non-empty string")
    now = now_ms(conn); request_digest = "sha256:" + canonical_sha256(request)
    intent_id, idempotency_key = intent_identity(root_dag_id, node_id, node_version, effect_domain, effect_kind, effect_key)
    existing = conn.execute("SELECT * FROM outbox_intents WHERE root_dag_id=? AND idempotency_key=?", (root_dag_id, idempotency_key)).fetchone()
    if existing is not None:
        if existing["request_digest"] == request_digest: return {**dict(existing), "replayed": True}
        fail("idempotency_conflict", f"idempotency key {idempotency_key} is bound to a different request body", idempotency_key=idempotency_key, intent_id=existing["intent_id"])
    receipt_id = receipt_event_id or f"intent:{intent_id}:prepared"
    conn.execute("INSERT INTO outbox_intents(intent_id,root_dag_id,node_id,node_version,expected_epoch,attempt_fence,effect_domain,effect_kind,effect_key,idempotency_key,provider_key,request_digest,actor_did,effect_status,receipt_event_id,send_attempts,prepared_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (intent_id, root_dag_id, node_id, node_version, expected_epoch, attempt_fence, effect_domain, effect_kind, effect_key, idempotency_key, provider_key, request_digest, actor_did, "prepared", receipt_id, 0, now, now))
    append_receipt(conn, root_dag_id, receipt_id, {"event": "effect_prepared", "intent_id": intent_id, "idempotency_key": idempotency_key, "request_digest": request_digest})
    return {**dict(conn.execute("SELECT * FROM outbox_intents WHERE root_dag_id=? AND intent_id=?", (root_dag_id, intent_id)).fetchone()), "replayed": False}
def prepare_intent(conn, **kw):
    failure = None
    with write_tx(conn):
        try: return _prepare(conn, **kw)
        except DagError as exc:
            if exc.code != "idempotency_conflict": raise
            conn.execute("UPDATE outbox_intents SET last_error_class='idempotency_conflict', updated_at_ms=? WHERE root_dag_id=? AND idempotency_key=?", (now_ms(conn), kw["root_dag_id"], exc.details.get("idempotency_key")))
            failure = exc
    raise failure
def get_intent(conn, root_dag_id, intent_id):
    row = conn.execute("SELECT * FROM outbox_intents WHERE root_dag_id=? AND intent_id=?", (root_dag_id, intent_id)).fetchone()
    return dict(row) if row is not None else fail("intent_not_found", f"intent {intent_id} does not exist", intent_id=intent_id)
def _finish(conn, row, status, *, observation=None, evidence=None, error_class=None, event):
    updated = conn.execute("UPDATE outbox_intents SET effect_status=?, provider_observation_sha256=COALESCE(?, provider_observation_sha256), evidence_sha256=COALESCE(?, evidence_sha256), last_error_class=?, updated_at_ms=? WHERE root_dag_id=? AND intent_id=? AND effect_status IN ('dispatched','unknown')", (status, observation, evidence, error_class, now_ms(conn), row["root_dag_id"], row["intent_id"]))
    if updated.rowcount == 1: append_receipt(conn, row["root_dag_id"], f"intent:{row['intent_id']}:{event}", {"event": f"effect_{event}", "intent_id": row["intent_id"], "status": status, "error_class": error_class})
    return get_intent(conn, row["root_dag_id"], row["intent_id"])
def dispatch_intent(conn, root_dag_id, intent_id, adapter):
    row = get_intent(conn, root_dag_id, intent_id)
    if row["effect_status"] in ("acknowledged", "rejected", "cancelled"): return row
    if row["effect_status"] == "unknown": fail("effect_unknown_hold", f"intent {intent_id} is unknown; reconcile by provider read-back, no blind retry", intent_id=intent_id)
    if row["effect_status"] == "dispatched": fail("effect_in_flight", f"intent {intent_id} awaits observation/reconciliation", intent_id=intent_id)
    if row["last_error_class"] == "idempotency_conflict": fail("intent_held", f"intent {intent_id} is held", intent_id=intent_id)
    with write_tx(conn):
        updated = conn.execute("UPDATE outbox_intents SET effect_status='dispatched', send_attempts=send_attempts+1, updated_at_ms=? WHERE root_dag_id=? AND intent_id=? AND effect_status='prepared'", (now_ms(conn), root_dag_id, intent_id))
        if updated.rowcount != 1: fail("claim_race", f"intent {intent_id} was not prepared")
        append_receipt(conn, root_dag_id, f"intent:{intent_id}:dispatched", {"event": "effect_dispatched", "intent_id": intent_id})
    row = get_intent(conn, root_dag_id, intent_id)
    try: result = adapter.send(row) or {}
    except Exception as exc: result = {"outcome": "unknown", "error_class": type(exc).__name__}
    outcome = result.get("outcome", "unknown")
    with write_tx(conn):
        if outcome == "acknowledged": return _finish(conn, row, "acknowledged", observation=result.get("observation_sha256"), evidence=result.get("evidence_sha256"), event="acknowledged")
        if outcome == "rejected": return _finish(conn, row, "rejected", error_class=result.get("error_class", "provider_rejected"), event="rejected")
        return _finish(conn, row, "unknown", error_class=result.get("error_class", "provider_unknown"), event="unknown")
def reconcile_intent(conn, root_dag_id, intent_id, adapter):
    row = get_intent(conn, root_dag_id, intent_id)
    if row["effect_status"] not in ("dispatched", "unknown"): return row
    try: result = adapter.observe(row) or {}
    except Exception as exc: result = {"outcome": "unknown", "error_class": type(exc).__name__}
    outcome = result.get("outcome", "unknown")
    with write_tx(conn):
        if outcome == "acknowledged": return _finish(conn, row, "acknowledged", observation=result.get("observation_sha256"), evidence=result.get("evidence_sha256"), event="reconciled")
        if outcome == "rejected": return _finish(conn, row, "rejected", error_class=result.get("error_class", "provider_rejected"), event="reconciled_rejected")
        return get_intent(conn, root_dag_id, intent_id)


def verify_receipt_chain(conn, root_dag_id):
    rows = conn.execute("SELECT seq, event_id, prev_sha256, body_sha256, body_json FROM receipt_log WHERE root_dag_id=? ORDER BY seq", (root_dag_id,)).fetchall()
    broken, head = [], None
    for index, row in enumerate(rows):
        expected = index + 1
        if row["seq"] != expected:
            broken.append({"seq": row["seq"], "reason": "seq_gap", "expected": expected})
        if index == 0:
            if row["prev_sha256"] is not None:
                broken.append({"seq": row["seq"], "reason": "genesis_prev_not_null"})
        elif row["prev_sha256"] != rows[index - 1]["body_sha256"]:
            broken.append({"seq": row["seq"], "reason": "prev_link_mismatch"})
        try:
            record = json.loads(row["body_json"])
            digest = "sha256:" + canonical_sha256(record)
        except (TypeError, ValueError) as exc:
            broken.append({"seq": row["seq"], "reason": "body_unparseable", "detail": str(exc)[:120]})
            continue
        if digest != row["body_sha256"]:
            broken.append({"seq": row["seq"], "reason": "body_digest_mismatch", "expected": digest, "found": row["body_sha256"]})
        if record.get("event_id") != row["event_id"] or record.get("root_dag_id") != root_dag_id or record.get("schema") != "dirgha.receipt/v1":
            broken.append({"seq": row["seq"], "reason": "body_binding_mismatch"})
        head = row["body_sha256"]
    if broken:
        fail("receipt_chain_invalid", f"receipt chain for {root_dag_id} failed verification", root_dag_id=root_dag_id, broken=broken[:20])
    return {"root_dag_id": root_dag_id, "receipts": len(rows), "head_sha256": head, "verified": True}
