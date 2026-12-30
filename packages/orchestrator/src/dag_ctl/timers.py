import json
from . import intents
from .db import fail, now_ms, write_tx
from .models import canonical_sha256
TIMER_KINDS = ("lease_expiry", "grace_expiry", "worker_retry", "car_timeout", "effect_readback")
SWEEPER_NAME = "timer_sweeper"
def schedule_timer(conn, *, root_dag_id, kind, subject_id, subject_version, effect_key, due_at_ms, payload, expected_epoch=0, attempt_fence=1):
    if kind not in TIMER_KINDS: fail("invalid_timer_kind", f"kind must be one of {list(TIMER_KINDS)}", kind=kind)
    if isinstance(due_at_ms, bool) or not isinstance(due_at_ms, int): fail("validation_error", "due_at_ms must be an integer epoch ms")
    if isinstance(subject_version, bool) or not isinstance(subject_version, int) or subject_version < 1: fail("validation_error", "subject_version must be positive")
    if not isinstance(effect_key, str) or not effect_key: fail("validation_error", "effect_key must be a non-empty string")
    payload_sha256 = "sha256:" + canonical_sha256(payload); timer_id = "timer-" + canonical_sha256({"root": root_dag_id, "kind": kind, "subject_id": subject_id, "subject_version": subject_version, "effect_key": effect_key})[:24]
    with write_tx(conn):
        existing = conn.execute("SELECT * FROM durable_timers WHERE root_dag_id=? AND timer_id=?", (root_dag_id, timer_id)).fetchone()
        if existing is not None:
            if existing["payload_sha256"] != payload_sha256: fail("timer_conflict", f"timer {timer_id} exists with a different payload", timer_id=timer_id)
            return dict(existing)
        conn.execute("INSERT INTO durable_timers(timer_id,root_dag_id,kind,subject_id,subject_version,effect_key,due_at_ms,payload_json,payload_sha256,expected_epoch,attempt_fence,state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", (timer_id, root_dag_id, kind, subject_id, subject_version, effect_key, due_at_ms, json.dumps(payload, sort_keys=True), payload_sha256, expected_epoch, attempt_fence, "scheduled"))
        return dict(conn.execute("SELECT * FROM durable_timers WHERE root_dag_id=? AND timer_id=?", (root_dag_id, timer_id)).fetchone())
def acquire_sweeper(conn, *, root_dag_id, owner, ttl_ms=30000, at_ms=None):
    if not isinstance(owner, str) or not owner: fail("validation_error", "owner must be a non-empty string")
    if isinstance(ttl_ms, bool) or not isinstance(ttl_ms, int) or ttl_ms < 1: fail("invalid_lease_ttl", "ttl_ms must be positive")
    with write_tx(conn):
        now = now_ms(conn) if at_ms is None else at_ms
        row = conn.execute("SELECT * FROM coordination_leases WHERE root_dag_id=? AND name=?", (root_dag_id, SWEEPER_NAME)).fetchone()
        if row is not None and row["valid_until_ms"] > now and row["owner"] != owner: fail("sweeper_lease_held", f"sweeper lease held by {row['owner']} until {row['valid_until_ms']}", owner=row["owner"], valid_until_ms=row["valid_until_ms"])
        epoch, version = (1, 1) if row is None else (row["fencing_epoch"] + 1, row["version"] + 1)
        conn.execute("INSERT INTO coordination_leases(root_dag_id,name,owner,fencing_epoch,valid_until_ms,version) VALUES (?,?,?,?,?,?) ON CONFLICT(root_dag_id,name) DO UPDATE SET owner=excluded.owner, fencing_epoch=excluded.fencing_epoch, valid_until_ms=excluded.valid_until_ms, version=excluded.version", (root_dag_id, SWEEPER_NAME, owner, epoch, now + ttl_ms, version))
        return {"root_dag_id": root_dag_id, "name": SWEEPER_NAME, "owner": owner, "fencing_epoch": epoch, "valid_until_ms": now + ttl_ms, "version": version}
def sweep_once(conn, *, root_dag_id, owner, fencing_epoch, limit=10, at_ms=None):
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > 100: fail("invalid_batch", "limit must be an integer in 1..100", limit=limit)
    with write_tx(conn):
        now = now_ms(conn) if at_ms is None else at_ms
        lease = conn.execute("SELECT * FROM coordination_leases WHERE root_dag_id=? AND name=?", (root_dag_id, SWEEPER_NAME)).fetchone()
        if lease is None or lease["owner"] != owner or lease["fencing_epoch"] != fencing_epoch or lease["valid_until_ms"] <= now:
            fail("stale_sweeper", f"sweeper {owner} epoch {fencing_epoch} is not the active fenced sweeper", owner=owner, fencing_epoch=fencing_epoch, active_owner=None if lease is None else lease["owner"], active_epoch=None if lease is None else lease["fencing_epoch"], active_until=None if lease is None else lease["valid_until_ms"])
        due = conn.execute("SELECT * FROM durable_timers WHERE root_dag_id=? AND state='scheduled' AND due_at_ms<=? ORDER BY due_at_ms, timer_id LIMIT ?", (root_dag_id, now, limit)).fetchall()
        applied, intents_out = [], []
        for timer in due:
            updated = conn.execute("UPDATE durable_timers SET state='applied', claimed_by=?, claimed_until_ms=?, receipt_event_id=? WHERE root_dag_id=? AND timer_id=? AND state='scheduled'", (owner, now, f"timer:{timer['timer_id']}:applied", root_dag_id, timer["timer_id"]))
            if updated.rowcount != 1: continue
            intents.append_receipt(conn, root_dag_id, f"timer:{timer['timer_id']}:applied", {"event": "timer_applied", "timer_id": timer["timer_id"], "kind": timer["kind"], "subject_id": timer["subject_id"], "sweeper": owner, "fencing_epoch": fencing_epoch})
            intent = intents._prepare(conn, root_dag_id=root_dag_id, node_id=timer["subject_id"], node_version=timer["subject_version"], effect_domain="timer", effect_kind=timer["kind"], effect_key=timer["effect_key"], request={"timer_id": timer["timer_id"], "payload": json.loads(timer["payload_json"])}, actor_did=f"service:{owner}", expected_epoch=timer["expected_epoch"], attempt_fence=timer["attempt_fence"], receipt_event_id=f"timer:{timer['timer_id']}:effect")
            applied.append(timer["timer_id"]); intents_out.append(intent["intent_id"])
        return {"sweeper": owner, "fencing_epoch": fencing_epoch, "applied": applied, "intents": intents_out, "count": len(applied)}
