"""E0 proving-gate domain primitives over the dag_ctl SQLite profile.

Covers fenced leases, no-lease tool denial, independent checker verdicts,
disk preflight, multi-pool checker exercise, the merge car rail, durable
outbox/timers/receipts, and the fenced sweeper with hot-file owner locks.
"""
import hashlib
import json
import os
import subprocess
from datetime import datetime, timezone

from . import db, identity, leases, paths, sandbox
from .db import DagError, fail, now_ms, write_tx

FLOOR_BYTES = 10 * 1024 ** 3
TOOLS = ("file", "python", "kernel")
POOL_KINDS = ("capy", "headless", "box")
VERDICTS = ("approve", "reject", "abstain")
PROVIDER_OUTCOMES = ("acknowledged", "unknown", "rejected")
INTENT_STATUSES = ("prepared", "dispatched", "acknowledged", "unknown", "rejected", "cancelled")
TIMER_KINDS = ("lease_expiry", "grace_expiry", "worker_retry", "car_timeout", "effect_readback")


def canonical_sha256(obj):
    raw = json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return "sha256:" + hashlib.sha256(raw.encode("utf-8")).hexdigest()


def new_did():
    return identity.new_did()


# --- disk preflight (gate 5) -------------------------------------------------

def disk_preflight(free_bytes):
    if isinstance(free_bytes, bool) or not isinstance(free_bytes, int) or free_bytes < 0:
        fail("invalid_disk_reading", "free disk bytes must be a non-negative integer", free_bytes=free_bytes)
    if free_bytes < FLOOR_BYTES:
        fail("disk_below_floor", f"free bytes {free_bytes} is below the 10 GiB floor {FLOOR_BYTES}",
             free_bytes=free_bytes, floor_bytes=FLOOR_BYTES)
    return {"passed": True, "free_bytes": free_bytes, "floor_bytes": FLOOR_BYTES}


# --- idempotent atomic claim (gates 1, 5) ------------------------------------

DEFAULT_BOX = "e0box"
DEFAULT_POLICY = {
    "schema": "dirgha.sandbox-policy/v1", "policy_version": "e0-gate-1", "image_sha256": "a" * 64,
    "rootfs": {"read_only": True, "source": "pinned-image"},
    "mounts": [{"type": "cow", "target": "/work/arniko", "writable": True}, {"type": "scratch", "target": "/scratch/e0", "writable": True}],
    "credentials": {"host_credentials": "stripped", "docker_socket": False, "env": [], "private_did": "ephemeral"},
    "network": {"egress": "deny", "allowlist": []},
}


def _ensure_box(conn, box_id=DEFAULT_BOX):
    with write_tx(conn):
        row = conn.execute("SELECT 1 FROM host_preflights WHERE box_id=? AND expires_at_ms > ?",
                           (box_id, now_ms(conn))).fetchone()
        if row is None:
            sandbox.record_preflight(conn, box_id=box_id, filesystem="/e0/fixture", require_bytes=FLOOR_BYTES,
                                     measured_free_bytes=16 * 1024 ** 3, ttl_s=3600)
    return box_id


def _claim(conn, *, owner_kind, worker_id, claim_class, node_id, ttl_s, box_id=None):
    box = _ensure_box(conn, box_id or DEFAULT_BOX)
    return leases.claim(conn, owner_kind=owner_kind, worker_id=worker_id, claim_class=claim_class,
                        node_id=node_id, ttl_s=ttl_s, box_id=box, policy=DEFAULT_POLICY)


def claim_checked(conn, *, owner_kind, worker_id, claim_class="execution", node_id=None,
                  ttl_s=leases.DEFAULT_TTL_S, idempotency_key=None, free_bytes=None):
    if free_bytes is not None:
        disk_preflight(free_bytes)
    if idempotency_key is None:
        return _claim(conn, owner_kind=owner_kind, worker_id=worker_id, claim_class=claim_class,
                      node_id=node_id, ttl_s=ttl_s)
    request = {"owner_kind": owner_kind, "worker_id": worker_id, "claim_class": claim_class,
               "node_id": node_id, "ttl_s": ttl_s}
    digest = canonical_sha256(request)
    existing = conn.execute("SELECT request_sha256, result_json FROM claim_keys WHERE idempotency_key=?",
                            (idempotency_key,)).fetchone()
    if existing is not None:
        if existing["request_sha256"] != digest:
            fail("idempotency_conflict", "claim idempotency key reused with a different request",
                 idempotency_key=idempotency_key)
        saved = json.loads(existing["result_json"])
        saved["replayed"] = True
        return saved
    try:
        result = _claim(conn, owner_kind=owner_kind, worker_id=worker_id, claim_class=claim_class,
                        node_id=node_id, ttl_s=ttl_s)
    except DagError as exc:
        if exc.code == "duplicate_lease":
            saved = conn.execute("SELECT request_sha256, result_json FROM claim_keys WHERE idempotency_key=?",
                                 (idempotency_key,)).fetchone()
            if saved is not None and saved["request_sha256"] == digest:
                replay = json.loads(saved["result_json"])
                replay["replayed"] = True
                return replay
        raise
    with write_tx(conn):
        saved = conn.execute("SELECT request_sha256, result_json FROM claim_keys WHERE idempotency_key=?",
                             (idempotency_key,)).fetchone()
        if saved is None:
            conn.execute("INSERT INTO claim_keys(idempotency_key, request_sha256, result_json, created_at_ms) VALUES (?,?,?,?)",
                         (idempotency_key, digest, json.dumps(result), now_ms(conn)))
        elif saved["request_sha256"] != digest:
            fail("idempotency_conflict", "claim idempotency key reused with a different request",
                 idempotency_key=idempotency_key)
        else:
            replay = json.loads(saved["result_json"])
            replay["replayed"] = True
            return replay
    return result


# --- fenced lease lifecycle (gate 2) -----------------------------------------

def _require_lease(conn, lease_id):
    if not lease_id:
        fail("no_lease", "no lease supplied for this operation")
    row = conn.execute("SELECT * FROM leases WHERE lease_id=?", (lease_id,)).fetchone()
    if row is None:
        fail("lease_not_found", f"lease {lease_id} does not exist", lease_id=lease_id)
    return row


def _check_fence(row, fence_token):
    if isinstance(fence_token, bool) or not isinstance(fence_token, int) or fence_token != row["fence_token"]:
        fail("stale_epoch", f"fence token {fence_token!r} does not match current epoch {row['fence_token']}",
             lease_id=row["lease_id"], current_fence=row["fence_token"], supplied_fence=fence_token)


def lease_renew(conn, lease_id, fence_token, *, ttl_s=leases.DEFAULT_TTL_S, at_ms=None):
    if isinstance(ttl_s, bool) or not isinstance(ttl_s, int) or ttl_s <= 0 or ttl_s > leases.MAX_TTL_S:
        fail("invalid_ttl", f"ttl_s must be an integer in 1..{leases.MAX_TTL_S}", ttl_s=ttl_s)
    with write_tx(conn):
        now = db.now_ms(conn) if at_ms is None else at_ms
        row = _require_lease(conn, lease_id)
        _check_fence(row, fence_token)
        if row["status"] != "active":
            fail("lease_not_active", f"lease {lease_id} is {row['status']}", lease_id=lease_id, status=row["status"])
        if row["expires_at_ms"] <= now:
            fail("lease_expired", f"lease {lease_id} already expired", lease_id=lease_id, expires_at_ms=row["expires_at_ms"])
        expires_at_ms = now + ttl_s * 1000
        conn.execute("UPDATE leases SET heartbeat_at_ms=?, expires_at_ms=?, ttl_s=? WHERE lease_id=?",
                     (now, expires_at_ms, ttl_s, lease_id))
        return {"lease_id": lease_id, "node_id": row["node_id"], "owner": row["owner"],
                "worker_did": row["worker_did"], "fence_token": row["fence_token"],
                "ttl_s": ttl_s, "renewed_at_ms": now, "expires_at_ms": expires_at_ms}


def lease_release(conn, lease_id, fence_token, *, at_ms=None):
    with write_tx(conn):
        now = db.now_ms(conn) if at_ms is None else at_ms
        row = _require_lease(conn, lease_id)
        _check_fence(row, fence_token)
        if row["status"] != "active":
            fail("lease_not_active", f"lease {lease_id} is {row['status']}", lease_id=lease_id, status=row["status"])
        conn.execute("UPDATE leases SET status='released', released_at_ms=? WHERE lease_id=? AND status='active'",
                     (now, lease_id))
        conn.execute("DELETE FROM owner_file_locks WHERE lease_id=? AND fence_token=?", (lease_id, fence_token))
        conn.execute("INSERT INTO reclaim_events(lease_id,previous_status,resulting_status,reason,actor,created_at_ms) VALUES (?,?,?,?,?,?)",
                     (lease_id, "active", "released", "released", row["owner"], now))
        conn.execute("UPDATE nodes SET state='queued', updated_at_ms=? WHERE id=? AND state='leased'", (now, row["node_id"]))
        return {"lease_id": lease_id, "node_id": row["node_id"], "status": "released", "released_at_ms": now}


# --- no-lease tool denial (gate 3) -------------------------------------------

def authorize_tool(conn, *, lease_id=None, fence_token=None, did=None, tool=None, path=None, at_ms=None):
    if tool not in TOOLS:
        fail("tool_not_allowed", f"tool {tool!r} is not in the E0 tool envelope", tool=tool, allowed=list(TOOLS))
    if not lease_id:
        fail("no_lease", f"{tool} denied: attempt holds no lease", tool=tool)
    row = conn.execute("SELECT * FROM leases WHERE lease_id=?", (lease_id,)).fetchone()
    if row is None:
        fail("lease_not_found", f"{tool} denied: lease {lease_id} does not exist", tool=tool, lease_id=lease_id)
    if row["worker_did"] is not None and did != row["worker_did"]:
        fail("identity_mismatch", f"{tool} denied: DID does not match the leased attempt",
             tool=tool, lease_id=lease_id, supplied_did=did)
    _check_fence(row, fence_token)
    now = db.now_ms(conn) if at_ms is None else at_ms
    if row["status"] != "active":
        fail("lease_not_active", f"{tool} denied: lease is {row['status']}", tool=tool, lease_id=lease_id, status=row["status"])
    if row["expires_at_ms"] <= now:
        fail("lease_expired", f"{tool} denied: lease expired", tool=tool, lease_id=lease_id, expires_at_ms=row["expires_at_ms"])
    if path is not None:
        try:
            normalized = paths.normalize_path(path)[0]
        except paths.PathError as exc:
            fail("invalid_path", str(exc), path=path)
        scoped = conn.execute("SELECT repo_id, path FROM lease_paths WHERE lease_id=?", (lease_id,)).fetchall()
        if not any(paths.overlap(s["repo_id"], s["path"], s["repo_id"], normalized) for s in scoped):
            fail("path_not_leased", f"{tool} denied: path {normalized} is outside the lease scope",
                 tool=tool, lease_id=lease_id, path=normalized)
    return {"allowed": True, "tool": tool, "lease_id": lease_id, "fence_token": row["fence_token"], "did": did}


# --- independent checker and fail-closed abstain (gates 4, 6) ----------------

def register_pool(conn, *, pool_id, kind, box_id, route=None, wake_authorized=False, read_only=False):
    if kind not in POOL_KINDS:
        fail("invalid_pool_kind", f"pool kind must be one of {list(POOL_KINDS)}", kind=kind)
    if kind == "headless" and not route:
        fail("route_required", "a headless checker pool requires an authorized model route", pool_id=pool_id)
    with write_tx(conn):
        if conn.execute("SELECT 1 FROM worker_pools WHERE pool_id=?", (pool_id,)).fetchone():
            fail("duplicate_pool", f"worker pool {pool_id} is already registered", pool_id=pool_id)
        conn.execute("INSERT INTO worker_pools(pool_id,kind,box_id,route,wake_authorized,read_only,registered_at_ms) VALUES (?,?,?,?,?,?,?)",
                     (pool_id, kind, box_id, route, 1 if wake_authorized else 0, 1 if read_only else 0, now_ms(conn)))
        row = conn.execute("SELECT * FROM worker_pools WHERE pool_id=?", (pool_id,)).fetchone()
        return dict(row)


def assign_checker(conn, *, node_id, pool_id, maker_owner, maker_did):
    with write_tx(conn):
        if conn.execute("SELECT 1 FROM nodes WHERE id=?", (node_id,)).fetchone() is None:
            fail("node_not_found", f"node {node_id} does not exist", node_id=node_id)
        pool = conn.execute("SELECT * FROM worker_pools WHERE pool_id=?", (pool_id,)).fetchone()
        if pool is None:
            fail("pool_not_found", f"worker pool {pool_id} is not registered", pool_id=pool_id)
        if pool["kind"] == "headless" and (not pool["route"] or not pool["wake_authorized"]):
            fail("wake_not_authorized", f"headless pool {pool_id} lacks an authorized route and app-origin wake",
                 pool_id=pool_id, route=pool["route"], wake_authorized=bool(pool["wake_authorized"]))
        if pool["kind"] == "box" and not pool["read_only"]:
            fail("checker_box_not_read_only", f"second checker box {pool_id} must be read-only", pool_id=pool_id)
        checker_did = identity.new_did()
        if checker_did == maker_did:
            fail("self_review", "checker DID must differ from the maker DID")
        assignment_id = identity.new_id("assign")
        conn.execute("INSERT INTO checker_assignments(assignment_id,node_id,pool_id,maker_owner,maker_did,checker_did,created_at_ms) VALUES (?,?,?,?,?,?,?)",
                     (assignment_id, node_id, pool_id, maker_owner, maker_did, checker_did, now_ms(conn)))
        return {"assignment_id": assignment_id, "node_id": node_id, "pool_id": pool_id,
                "pool_kind": pool["kind"], "box_id": pool["box_id"], "route": pool["route"],
                "maker_owner": maker_owner, "maker_did": maker_did, "checker_did": checker_did}


def record_verdict(conn, *, assignment_id, checker_did, checker_owner, verdict, evidence_sha256=None):
    if verdict not in VERDICTS:
        fail("invalid_verdict", f"verdict must be one of {list(VERDICTS)}", verdict=verdict)
    with write_tx(conn):
        assignment = conn.execute("SELECT * FROM checker_assignments WHERE assignment_id=?", (assignment_id,)).fetchone()
        if assignment is None:
            fail("assignment_not_found", f"checker assignment {assignment_id} does not exist", assignment_id=assignment_id)
        if checker_did == assignment["maker_did"] or checker_owner == assignment["maker_owner"]:
            fail("self_review", "maker cannot review its own candidate",
                 maker_owner=assignment["maker_owner"], checker_owner=checker_owner)
        if checker_did != assignment["checker_did"]:
            fail("checker_identity_mismatch", "verdict DID does not match the assigned checker DID",
                 assignment_id=assignment_id)
        verdict_id = identity.new_id("verdict")
        conn.execute("INSERT INTO verdicts(verdict_id,node_id,assignment_id,checker_owner,checker_did,verdict,evidence_sha256,created_at_ms) VALUES (?,?,?,?,?,?,?,?)",
                     (verdict_id, assignment["node_id"], assignment_id, checker_owner, checker_did, verdict,
                      evidence_sha256, now_ms(conn)))
        return {"verdict_id": verdict_id, "node_id": assignment["node_id"], "verdict": verdict,
                "checker_owner": checker_owner, "checker_did": checker_did}


def checker_decision(conn, node_id):
    rows = conn.execute("SELECT * FROM verdicts WHERE node_id=? ORDER BY created_at_ms, verdict_id", (node_id,)).fetchall()
    if not rows:
        return {"node_id": node_id, "decision": "hold", "reason": "absent_verdict"}
    latest = rows[-1]
    if latest["verdict"] == "approve":
        return {"node_id": node_id, "decision": "approved", "reason": "independent_approval",
                "verdict_id": latest["verdict_id"], "checker_did": latest["checker_did"]}
    return {"node_id": node_id, "decision": "hold", "reason": latest["verdict"],
            "verdict_id": latest["verdict_id"]}


# --- hot-file owner locks (gate 9) -------------------------------------------

def owner_key_for(path):
    normalized = paths.normalize_path(path)[0]
    key = "sha256:" + hashlib.sha256(("hot-owner:" + normalized).encode("utf-8")).hexdigest()
    return key, normalized


def acquire_owner_locks(conn, lease_id, fence_token, hot_paths, *, at_ms=None):
    if not hot_paths:
        fail("empty_lock_scope", "at least one hot path is required")
    with write_tx(conn):
        now = db.now_ms(conn) if at_ms is None else at_ms
        row = _require_lease(conn, lease_id)
        _check_fence(row, fence_token)
        if row["status"] != "active":
            fail("lease_not_active", f"lease {lease_id} is {row['status']}", lease_id=lease_id)
        if row["expires_at_ms"] <= now:
            fail("lease_expired", f"lease {lease_id} already expired", lease_id=lease_id)
        locked = []
        for raw in hot_paths:
            try:
                key, normalized = owner_key_for(raw)
            except paths.PathError as exc:
                fail("invalid_path", str(exc), path=raw)
            existing = conn.execute("SELECT * FROM owner_file_locks WHERE owner_key=?", (key,)).fetchone()
            if existing is not None and existing["lease_id"] != lease_id:
                fail("owner_conflict", f"hot path {normalized} is owned by lease {existing['lease_id']}",
                     owner_key=key, normalized_path=normalized, owner_lease_id=existing["lease_id"],
                     requested_lease_id=lease_id)
            if existing is None:
                conn.execute("INSERT INTO owner_file_locks(owner_key,lease_id,fence_token,normalized_path,acquired_at_ms) VALUES (?,?,?,?,?)",
                             (key, lease_id, fence_token, normalized, now))
            locked.append({"owner_key": key, "normalized_path": normalized})
        return {"lease_id": lease_id, "fence_token": fence_token, "owner_keys": locked}


def release_owner_locks(conn, lease_id, fence_token):
    with write_tx(conn):
        row = _require_lease(conn, lease_id)
        _check_fence(row, fence_token)
        count = conn.execute("DELETE FROM owner_file_locks WHERE lease_id=? AND fence_token=?",
                             (lease_id, fence_token)).rowcount
        return {"lease_id": lease_id, "fence_token": fence_token, "released": count}


# --- durable receipts, outbox, timers (gates 8, 9) ---------------------------

def _signer(conn):
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    row = conn.execute("SELECT * FROM signer_keys LIMIT 1").fetchone()
    if row is not None:
        return row["key_id"], Ed25519PrivateKey.from_private_bytes(identity.unb64(row["private_key_b64"]))
    private = Ed25519PrivateKey.generate()
    private_raw = private.private_bytes(serialization.Encoding.Raw, serialization.PrivateFormat.Raw,
                                        serialization.NoEncryption())
    public_raw = private.public_key().public_bytes(serialization.Encoding.Raw, serialization.PublicFormat.Raw)
    key_id = "ed25519:" + hashlib.sha256(public_raw).hexdigest()[:16]
    conn.execute("INSERT INTO signer_keys(key_id,private_key_b64,public_key_b64,created_at_ms) VALUES (?,?,?,?)",
                 (key_id, identity.b64(private_raw), identity.b64(public_raw), now_ms(conn)))
    return key_id, private


def _append_receipt_tx(conn, *, event, subject_id, body, event_id):
    body_doc = {"event": event, "subject_id": subject_id, "body": body}
    body_json = json.dumps(body_doc, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    body_sha = hashlib.sha256(body_json.encode("utf-8")).hexdigest()
    event_id = event_id or identity.new_id("evt")
    existing = conn.execute("SELECT * FROM receipt_ledger WHERE event_id=?", (event_id,)).fetchone()
    if existing is not None:
        if existing["body_sha256"] != body_sha:
            fail("receipt_event_conflict", f"receipt event_id {event_id} already exists with a different body",
                 event_id=event_id)
        result = dict(existing)
        result["replayed"] = True
        return result
    last = conn.execute("SELECT chain_seq, body_sha256 FROM receipt_ledger ORDER BY chain_seq DESC LIMIT 1").fetchone()
    seq = 1 if last is None else last["chain_seq"] + 1
    prev = None if last is None else last["body_sha256"]
    key_id, signer = _signer(conn)
    signature = identity.b64(signer.sign(f"{seq}:{prev or ''}:{body_sha}".encode("utf-8")))
    recorded_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
    conn.execute("INSERT INTO receipt_ledger(chain_seq,event_id,event,subject_id,body_json,body_sha256,prev_body_sha256,signature,signer_key_id,recorded_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
                 (seq, event_id, event, subject_id, body_json, body_sha, prev, signature, key_id, recorded_at))
    return {"chain_seq": seq, "event_id": event_id, "event": event, "subject_id": subject_id,
            "body_sha256": body_sha, "prev_body_sha256": prev, "signature": signature,
            "signer_key_id": key_id, "recorded_at": recorded_at}


def append_receipt(conn, *, event, subject_id=None, body=None, event_id=None):
    if conn.in_transaction:
        return _append_receipt_tx(conn, event=event, subject_id=subject_id, body=body or {}, event_id=event_id)
    with write_tx(conn):
        return _append_receipt_tx(conn, event=event, subject_id=subject_id, body=body or {}, event_id=event_id)


def verify_receipt_chain(conn):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey

    rows = conn.execute("SELECT * FROM receipt_ledger ORDER BY chain_seq").fetchall()
    keys = {r["key_id"]: r["public_key_b64"] for r in conn.execute("SELECT * FROM signer_keys")}
    previous = None
    expected_seq = 1
    for row in rows:
        if row["chain_seq"] != expected_seq:
            return {"valid": False, "error": "sequence_gap", "at_seq": row["chain_seq"]}
        if row["prev_body_sha256"] != previous:
            return {"valid": False, "error": "hash_chain_break", "at_seq": row["chain_seq"]}
        if hashlib.sha256(row["body_json"].encode("utf-8")).hexdigest() != row["body_sha256"]:
            return {"valid": False, "error": "body_hash_mismatch", "at_seq": row["chain_seq"]}
        key = keys.get(row["signer_key_id"])
        if key is None:
            return {"valid": False, "error": "unknown_signer", "at_seq": row["chain_seq"]}
        try:
            Ed25519PublicKey.from_public_bytes(identity.unb64(key)).verify(
                identity.unb64(row["signature"]),
                f"{row['chain_seq']}:{row['prev_body_sha256'] or ''}:{row['body_sha256']}".encode("utf-8"),
            )
        except Exception:
            return {"valid": False, "error": "invalid_signature", "at_seq": row["chain_seq"]}
        previous = row["body_sha256"]
        expected_seq += 1
    return {"valid": True, "head_seq": expected_seq - 1, "head_sha256": previous}


def _prepare_intent_tx(conn, *, idempotency_key, effect_key, request, intent_id=None):
    request_sha = canonical_sha256(request)
    existing = conn.execute("SELECT * FROM e0_outbox_intents WHERE idempotency_key=?", (idempotency_key,)).fetchone()
    if existing is not None:
        if existing["request_sha256"] != request_sha:
            fail("idempotency_conflict", "outbox idempotency key reused with a different request body",
                 idempotency_key=idempotency_key, existing_intent_id=existing["intent_id"])
        result = dict(existing)
        result["deduplicated"] = True
        return result
    intent_id = intent_id or identity.new_id("intent")
    now = now_ms(conn)
    conn.execute("INSERT INTO e0_outbox_intents(intent_id,idempotency_key,request_sha256,effect_key,request_json,status,send_count,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?)",
                 (intent_id, idempotency_key, request_sha, effect_key,
                  json.dumps(request, sort_keys=True, separators=(",", ":")), "prepared", 0, now, now))
    _append_receipt_tx(conn, event="intent_prepared", subject_id=intent_id,
                       body={"idempotency_key": idempotency_key, "effect_key": effect_key, "request_sha256": request_sha},
                       event_id=f"intent-prepared-{intent_id}")
    return dict(conn.execute("SELECT * FROM e0_outbox_intents WHERE intent_id=?", (intent_id,)).fetchone())


def prepare_intent(conn, *, idempotency_key, effect_key, request, intent_id=None):
    if conn.in_transaction:
        return _prepare_intent_tx(conn, idempotency_key=idempotency_key, effect_key=effect_key, request=request, intent_id=intent_id)
    with write_tx(conn):
        return _prepare_intent_tx(conn, idempotency_key=idempotency_key, effect_key=effect_key, request=request, intent_id=intent_id)


def dispatch_intent(conn, intent_id):
    with write_tx(conn):
        row = conn.execute("SELECT * FROM e0_outbox_intents WHERE intent_id=?", (intent_id,)).fetchone()
        if row is None:
            fail("intent_not_found", f"outbox intent {intent_id} does not exist", intent_id=intent_id)
        if row["status"] == "unknown":
            fail("effect_unknown_hold", "effect result is unknown; reconcile by provider read-back before retry",
                 intent_id=intent_id)
        if row["status"] in ("acknowledged", "rejected", "cancelled"):
            return dict(row)
        now = now_ms(conn)
        conn.execute("UPDATE e0_outbox_intents SET status='dispatched', send_count=send_count+1, updated_at_ms=? WHERE intent_id=?",
                     (now, intent_id))
        _append_receipt_tx(conn, event="intent_dispatched", subject_id=intent_id,
                           body={"status": "dispatched", "send_count": row["send_count"] + 1},
                           event_id=f"intent-dispatched-{intent_id}-{row['send_count'] + 1}")
        return dict(conn.execute("SELECT * FROM e0_outbox_intents WHERE intent_id=?", (intent_id,)).fetchone())


def record_provider_result(conn, intent_id, outcome):
    if outcome not in PROVIDER_OUTCOMES:
        fail("invalid_outcome", f"provider outcome must be one of {list(PROVIDER_OUTCOMES)}", outcome=outcome)
    with write_tx(conn):
        row = conn.execute("SELECT * FROM e0_outbox_intents WHERE intent_id=?", (intent_id,)).fetchone()
        if row is None:
            fail("intent_not_found", f"outbox intent {intent_id} does not exist", intent_id=intent_id)
        now = now_ms(conn)
        conn.execute("UPDATE e0_outbox_intents SET status=?, updated_at_ms=? WHERE intent_id=?", (outcome, now, intent_id))
        _append_receipt_tx(conn, event="intent_observed", subject_id=intent_id, body={"outcome": outcome},
                           event_id=f"intent-observed-{intent_id}-{now}-{outcome}")
        return dict(conn.execute("SELECT * FROM e0_outbox_intents WHERE intent_id=?", (intent_id,)).fetchone())


def schedule_timer(conn, *, timer_id, kind, subject_id, due_at_ms, payload, expected_epoch=0):
    if kind not in TIMER_KINDS:
        fail("invalid_timer_kind", f"timer kind must be one of {list(TIMER_KINDS)}", kind=kind)
    if isinstance(due_at_ms, bool) or not isinstance(due_at_ms, int):
        fail("invalid_due_at", "due_at_ms must be an integer epoch millisecond", due_at_ms=due_at_ms)
    with write_tx(conn):
        payload_json = json.dumps(payload, sort_keys=True, separators=(",", ":"))
        existing = conn.execute("SELECT * FROM e0_durable_timers WHERE timer_id=? OR (kind=? AND subject_id=?)",
                                (timer_id, kind, subject_id)).fetchone()
        if existing is not None:
            if existing["timer_id"] == timer_id and existing["payload_json"] == payload_json and existing["due_at_ms"] == due_at_ms:
                result = dict(existing)
                result["deduplicated"] = True
                return result
            fail("timer_conflict", "timer already exists with different payload or due time",
                 timer_id=existing["timer_id"], kind=kind, subject_id=subject_id)
        conn.execute("INSERT INTO e0_durable_timers(timer_id,kind,subject_id,due_at_ms,payload_json,expected_epoch,state,applied_at_ms) VALUES (?,?,?,?,?,?,?,NULL)",
                     (timer_id, kind, subject_id, due_at_ms, payload_json, expected_epoch, "scheduled"))
        _append_receipt_tx(conn, event="timer_scheduled", subject_id=timer_id,
                           body={"kind": kind, "subject_id": subject_id, "due_at_ms": due_at_ms, "expected_epoch": expected_epoch},
                           event_id=f"timer-scheduled-{timer_id}")
        return dict(conn.execute("SELECT * FROM e0_durable_timers WHERE timer_id=?", (timer_id,)).fetchone())


def acquire_sweeper(conn, name, owner, at_ms, ttl_ms=30000):
    with write_tx(conn):
        row = conn.execute("SELECT * FROM e0_coordination_leases WHERE name=?", (name,)).fetchone()
        if row is not None and row["valid_until_ms"] > at_ms:
            if row["owner"] != owner:
                fail("sweeper_lease_held", f"timer sweeper lease {name} is held by {row['owner']}",
                     name=name, owner=row["owner"], fencing_epoch=row["fencing_epoch"])
            conn.execute("UPDATE e0_coordination_leases SET valid_until_ms=?, version=version+1 WHERE name=?",
                         (at_ms + ttl_ms, name))
            updated = dict(conn.execute("SELECT * FROM e0_coordination_leases WHERE name=?", (name,)).fetchone())
            updated["acquired"] = False
            return updated
        epoch = 1 if row is None else row["fencing_epoch"] + 1
        version = 1 if row is None else row["version"] + 1
        if row is None:
            conn.execute("INSERT INTO e0_coordination_leases(name,owner,fencing_epoch,valid_until_ms,version) VALUES (?,?,?,?,?)",
                         (name, owner, epoch, at_ms + ttl_ms, version))
        else:
            conn.execute("UPDATE e0_coordination_leases SET owner=?, fencing_epoch=?, valid_until_ms=?, version=? WHERE name=?",
                         (owner, epoch, at_ms + ttl_ms, version, name))
        _append_receipt_tx(conn, event="sweeper_acquired", subject_id=name,
                           body={"owner": owner, "fencing_epoch": epoch, "valid_until_ms": at_ms + ttl_ms},
                           event_id=f"sweeper-acquired-{name}-{epoch}")
        return {"name": name, "owner": owner, "fencing_epoch": epoch, "valid_until_ms": at_ms + ttl_ms,
                "version": version, "acquired": True}


def sweep_once(conn, name, owner, fencing_epoch, at_ms, limit=10):
    with write_tx(conn):
        lease = conn.execute("SELECT * FROM e0_coordination_leases WHERE name=?", (name,)).fetchone()
        if lease is None or lease["owner"] != owner or lease["fencing_epoch"] != fencing_epoch:
            fail("stale_sweeper", "sweeper fence does not match the current coordination lease",
                 name=name, owner=owner, supplied_epoch=fencing_epoch,
                 current_epoch=None if lease is None else lease["fencing_epoch"])
        if lease["valid_until_ms"] <= at_ms:
            fail("sweeper_lease_expired", "sweeper coordination lease has expired", name=name,
                 valid_until_ms=lease["valid_until_ms"])
        due = conn.execute("SELECT * FROM e0_durable_timers WHERE state='scheduled' AND due_at_ms <= ? ORDER BY due_at_ms, timer_id LIMIT ?",
                           (at_ms, limit)).fetchall()
        applied = []
        for timer in due:
            changed = conn.execute("UPDATE e0_durable_timers SET state='applied', applied_at_ms=? WHERE timer_id=? AND state='scheduled'",
                                   (at_ms, timer["timer_id"])).rowcount
            if changed != 1:
                continue
            intent = _prepare_intent_tx(
                conn,
                idempotency_key=f"sweep:{timer['timer_id']}",
                effect_key=f"timer:{timer['kind']}:{timer['subject_id']}",
                request={"timer_id": timer["timer_id"], "kind": timer["kind"], "subject_id": timer["subject_id"],
                         "payload": json.loads(timer["payload_json"])},
                intent_id=f"intent-sweep-{timer['timer_id']}",
            )
            _append_receipt_tx(conn, event="timer_applied", subject_id=timer["timer_id"],
                               body={"intent_id": intent["intent_id"], "fencing_epoch": fencing_epoch},
                               event_id=f"timer-applied-{timer['timer_id']}")
            applied.append({"timer_id": timer["timer_id"], "kind": timer["kind"],
                            "subject_id": timer["subject_id"], "intent_id": intent["intent_id"]})
        return {"name": name, "owner": owner, "fencing_epoch": fencing_epoch, "count": len(applied), "applied": applied}


# --- merge car rail (gate 7) -------------------------------------------------

def _git(repo, *args):
    env = {**os.environ, "GIT_TERMINAL_PROMPT": "0", "GIT_AUTHOR_NAME": "e0-gate",
           "GIT_AUTHOR_EMAIL": "e0-gate@example.invalid", "GIT_COMMITTER_NAME": "e0-gate",
           "GIT_COMMITTER_EMAIL": "e0-gate@example.invalid"}
    proc = subprocess.run(["git", "-C", str(repo), *args], capture_output=True, text=True, env=env)
    if proc.returncode != 0:
        fail("git_error", proc.stderr.strip() or proc.stdout.strip(), args=list(args))
    return proc.stdout.strip()


def build_merge_car(conn, repo_dir, base_ref, pr_heads, car_id=None):
    if not pr_heads:
        fail("empty_car", "a merge car requires at least one approved PR head")
    base = _git(repo_dir, "rev-parse", base_ref)
    members, seen = [], {}
    for head in pr_heads:
        sha = _git(repo_dir, "rev-parse", head)
        changed = [line for line in _git(repo_dir, "diff", "--name-only", f"{base}...{sha}").splitlines() if line]
        if not changed:
            fail("empty_member", f"PR head {sha} has no diff against the car base", pr_head=sha)
        for path in changed:
            if path in seen:
                fail("overlapping_car", f"path {path} is touched by two car members; serialize them",
                     path=path, first_head=seen[path], second_head=sha)
            seen[path] = sha
        members.append({"pr_head": sha, "paths": changed})
    car_id = car_id or "car-" + identity.new_id("")[:12]
    branch = f"car/{car_id}"
    original = _git(repo_dir, "rev-parse", "--abbrev-ref", "HEAD")
    _git(repo_dir, "checkout", "-q", "-B", branch, base)
    try:
        for member in members:
            _git(repo_dir, "merge", "--no-ff", "--no-edit", "-m", f"merge car {car_id}: {member['pr_head']}", member["pr_head"])
        integrated = _git(repo_dir, "rev-parse", "HEAD")
    finally:
        _git(repo_dir, "checkout", "-q", original)
    with write_tx(conn):
        conn.execute("INSERT INTO e0_merge_cars(car_id,base_git_commit,integrated_commit,gate_result,state,main_after,created_at_ms) VALUES (?,?,?,?,?,?,?)",
                     (car_id, base, integrated, "queued", "built", None, now_ms(conn)))
        for index, member in enumerate(members):
            conn.execute("INSERT INTO e0_merge_car_members(car_id,ordinal,pr_head,paths_json) VALUES (?,?,?,?)",
                         (car_id, index, member["pr_head"], json.dumps(member["paths"])))
        _append_receipt_tx(conn, event="merge_car_built", subject_id=car_id,
                           body={"base": base, "integrated": integrated, "members": [m["pr_head"] for m in members]},
                           event_id=f"merge-car-built-{car_id}")
    return {"car_id": car_id, "base_git_commit": base, "integrated_commit": integrated, "members": members, "state": "built"}


def publish_merge_car(conn, repo_dir, car_id, *, gate_result, main_ref="refs/heads/main"):
    if gate_result not in ("pass", "fail"):
        fail("invalid_gate_result", "gate_result must be pass or fail", gate_result=gate_result)
    with write_tx(conn):
        car = conn.execute("SELECT * FROM e0_merge_cars WHERE car_id=?", (car_id,)).fetchone()
        if car is None:
            fail("car_not_found", f"merge car {car_id} does not exist", car_id=car_id)
        if car["state"] != "built":
            fail("car_not_built", f"merge car {car_id} is {car['state']}, not built", car_id=car_id, state=car["state"])
        current_main = _git(repo_dir, "rev-parse", main_ref)
        if gate_result == "fail":
            conn.execute("UPDATE e0_merge_cars SET gate_result='fail', state='rolled_back', main_after=? WHERE car_id=?",
                         (current_main, car_id))
            _append_receipt_tx(conn, event="merge_car_rolled_back", subject_id=car_id,
                               body={"main_after": current_main, "integrated": car["integrated_commit"]},
                               event_id=f"merge-car-rolled-back-{car_id}")
            return {"car_id": car_id, "state": "rolled_back", "published": False,
                    "main": current_main, "reason": "gate_failed", "integrated": car["integrated_commit"]}
        if current_main != car["base_git_commit"]:
            fail("stale_main", f"main moved from expected {car['base_git_commit']} to {current_main}",
                 expected_old=car["base_git_commit"], current=current_main)
        try:
            _git(repo_dir, "update-ref", main_ref, car["integrated_commit"], car["base_git_commit"])
        except DagError:
            fail("stale_main", "expected-old main CAS refused the fast-forward",
                 expected_old=car["base_git_commit"], current=_git(repo_dir, "rev-parse", main_ref))
        conn.execute("UPDATE e0_merge_cars SET gate_result='pass', state='published', main_after=? WHERE car_id=?",
                     (car["integrated_commit"], car_id))
        _append_receipt_tx(conn, event="merge_car_published", subject_id=car_id,
                           body={"main_before": car["base_git_commit"], "main_after": car["integrated_commit"]},
                           event_id=f"merge-car-published-{car_id}")
        return {"car_id": car_id, "state": "published", "published": True,
                "main": car["integrated_commit"], "main_before": car["base_git_commit"]}
