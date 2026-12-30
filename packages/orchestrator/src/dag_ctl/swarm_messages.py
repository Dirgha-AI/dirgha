import hashlib
from uuid import uuid4

from . import intents
from .db import fail, now_ms, write_tx
from .models import canonical_sha256

MAX_READ_LIMIT = 200


def _check_root(root_dag_id):
    if not isinstance(root_dag_id, str) or not root_dag_id:
        fail("validation_error", "root_dag_id must be a non-empty string", field="root_dag_id")


def _roles(comms):
    if not isinstance(comms, dict) or not isinstance(comms.get("roles"), dict):
        fail("validation_error", "comms must be an object with a roles mapping")
    return comms["roles"]


def _role_config(comms, role, name):
    roles = _roles(comms)
    if not isinstance(role, str) or role not in roles:
        fail("unknown_role", f"{name} role {role!r} is not declared in comms.roles", role=role)
    cfg = roles[role]
    if not isinstance(cfg, dict):
        fail("validation_error", f"comms.roles.{role} must be an object", role=role)
    return cfg


def _int_param(cfg, key, default=None, *, minimum=0):
    value = cfg.get(key, default)
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        fail("validation_error", f"role setting {key} must be an integer >= {minimum}", field=key, value=value)
    return value


def _budget_row(conn, root_dag_id, role):
    row = conn.execute("SELECT sends_used, reads_used, updated_at_ms FROM swarm_send_budgets WHERE root_dag_id=? AND role=?", (root_dag_id, role)).fetchone()
    return row


def _ensure_budget(conn, root_dag_id, role, now):
    conn.execute("INSERT OR IGNORE INTO swarm_send_budgets(root_dag_id, role, sends_used, reads_used, updated_at_ms) VALUES (?,?,0,0,?)", (root_dag_id, role, now))


def register_role_budget(conn, root_dag_id, role, *, max_sends, max_recipients=1, max_chars=2000, max_reads=100):
    _check_root(root_dag_id)
    if not isinstance(role, str) or not role:
        fail("validation_error", "role must be a non-empty string", field="role")
    for key, value, minimum in (("max_sends", max_sends, 0), ("max_recipients", max_recipients, 1), ("max_chars", max_chars, 1), ("max_reads", max_reads, 0)):
        if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
            fail("validation_error", f"{key} must be an integer >= {minimum}", field=key, value=value)
    with write_tx(conn):
        now = now_ms(conn)
        _ensure_budget(conn, root_dag_id, role, now)
        row = _budget_row(conn, root_dag_id, role)
    return {
        "root_dag_id": root_dag_id, "role": role, "sends_used": row["sends_used"], "reads_used": row["reads_used"],
        "max_sends": max_sends, "max_recipients": max_recipients, "max_chars": max_chars, "max_reads": max_reads,
    }


def register_from_spec(conn, root_dag_id, comms):
    _check_root(root_dag_id)
    roles = _roles(comms)
    prepared = []
    for role, cfg in roles.items():
        if not isinstance(role, str) or not role:
            fail("validation_error", "role names must be non-empty strings", field="role")
        if not isinstance(cfg, dict):
            fail("validation_error", f"comms.roles.{role} must be an object", role=role)
        prepared.append((
            role,
            _int_param(cfg, "max_sends", minimum=0),
            _int_param(cfg, "max_recipients", 1, minimum=1),
            _int_param(cfg, "max_chars", 2000, minimum=1),
            _int_param(cfg, "max_reads", 100, minimum=0),
        ))
    results = []
    with write_tx(conn):
        now = now_ms(conn)
        for role, max_sends, max_recipients, max_chars, max_reads in prepared:
            _ensure_budget(conn, root_dag_id, role, now)
            row = _budget_row(conn, root_dag_id, role)
            results.append({
                "root_dag_id": root_dag_id, "role": role, "sends_used": row["sends_used"], "reads_used": row["reads_used"],
                "max_sends": max_sends, "max_recipients": max_recipients, "max_chars": max_chars, "max_reads": max_reads,
            })
    return results


def send_message(conn, root_dag_id, *, sender, recipient, body, comms, worker=None, message_id=None, at_ms=None):
    _check_root(root_dag_id)
    sender_cfg = _role_config(comms, sender, "sender")
    _role_config(comms, recipient, "recipient")
    if sender == recipient:
        fail("self_send", f"role {sender} cannot send a message to itself", role=sender)
    allowed = sender_cfg.get("can_send_to", [])
    if not isinstance(allowed, list) or any(not isinstance(x, str) for x in allowed):
        fail("validation_error", "can_send_to must be a list of role names", role=sender)
    if recipient not in allowed and "*" not in allowed and comms.get("default") != "allow":
        fail("recipient_not_allowed", f"role {sender} may not send to {recipient}", sender=sender, recipient=recipient)
    if not isinstance(body, str) or body == "":
        fail("validation_error", "body must be a non-empty string", field="body")
    max_chars = _int_param(sender_cfg, "max_chars", 2000, minimum=1)
    if len(body) > max_chars:
        fail("message_too_long", f"message body is {len(body)} chars; max is {max_chars}", sender=sender, chars=len(body), max_chars=max_chars)
    max_sends = _int_param(sender_cfg, "max_sends", minimum=0)
    if message_id is None:
        message_id = "msg-" + uuid4().hex
    elif not isinstance(message_id, str) or not message_id or len(message_id) > 128:
        fail("validation_error", "message_id must be a non-empty string of at most 128 chars", field="message_id")
    if worker is not None and not isinstance(worker, str):
        fail("validation_error", "worker must be a string", field="worker")
    if at_ms is not None and (isinstance(at_ms, bool) or not isinstance(at_ms, int)):
        fail("validation_error", "at_ms must be an integer", field="at_ms")
    body_sha256 = "sha256:" + hashlib.sha256(body.encode("utf-8")).hexdigest()
    chars = len(body)
    with write_tx(conn):
        now = at_ms if at_ms is not None else now_ms(conn)
        _ensure_budget(conn, root_dag_id, sender, now)
        updated = conn.execute(
            "UPDATE swarm_send_budgets SET sends_used = sends_used + 1, updated_at_ms = ? WHERE root_dag_id=? AND role=? AND sends_used < ?",
            (now, root_dag_id, sender, max_sends),
        )
        if updated.rowcount != 1:
            row = _budget_row(conn, root_dag_id, sender)
            fail("send_budget_exceeded", f"role {sender} exhausted its send budget", role=sender, max_sends=max_sends, sends_used=row["sends_used"] if row is not None else 0)
        if conn.execute("SELECT 1 FROM swarm_messages WHERE root_dag_id=? AND message_id=?", (root_dag_id, message_id)).fetchone() is not None:
            fail("message_duplicate", f"message {message_id} already exists for root {root_dag_id}", message_id=message_id)
        seq = conn.execute("SELECT COALESCE(MAX(seq), 0) + 1 FROM swarm_messages WHERE root_dag_id=?", (root_dag_id,)).fetchone()[0]
        receipt = intents.append_receipt(conn, root_dag_id, f"message:{message_id}", {
            "event": "message_sent", "message_id": message_id, "seq": seq, "sender": sender, "recipient": recipient,
            "chars": chars, "body_sha256": body_sha256,
        })
        conn.execute(
            "INSERT INTO swarm_messages(root_dag_id, seq, message_id, sender, recipient, worker, body, body_sha256, chars, sent_at_ms, receipt_seq) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (root_dag_id, seq, message_id, sender, recipient, worker, body, body_sha256, chars, now, receipt["seq"]),
        )
        sends_used = _budget_row(conn, root_dag_id, sender)["sends_used"]
    return {
        "message_id": message_id, "seq": seq, "sender": sender, "recipient": recipient, "chars": chars,
        "body_sha256": body_sha256, "sent_at_ms": now, "sends_used": sends_used,
        "sends_remaining": max_sends - sends_used, "receipt_seq": receipt["seq"],
    }


def read_messages(conn, root_dag_id, *, role, comms, after_seq=0, limit=50):
    _check_root(root_dag_id)
    if isinstance(limit, bool) or not isinstance(limit, int) or limit < 1 or limit > MAX_READ_LIMIT:
        fail("invalid_read_limit", f"limit must be an integer between 1 and {MAX_READ_LIMIT}", limit=limit, max_limit=MAX_READ_LIMIT)
    if isinstance(after_seq, bool) or not isinstance(after_seq, int) or after_seq < 0:
        fail("validation_error", "after_seq must be an integer >= 0", field="after_seq")
    cfg = _role_config(comms, role, "reader")
    max_reads = _int_param(cfg, "max_reads", 100, minimum=0)
    with write_tx(conn):
        now = now_ms(conn)
        _ensure_budget(conn, root_dag_id, role, now)
        updated = conn.execute(
            "UPDATE swarm_send_budgets SET reads_used = reads_used + 1, updated_at_ms = ? WHERE root_dag_id=? AND role=? AND reads_used < ?",
            (now, root_dag_id, role, max_reads),
        )
        if updated.rowcount != 1:
            row = _budget_row(conn, root_dag_id, role)
            fail("read_budget_exceeded", f"role {role} exhausted its read budget", role=role, max_reads=max_reads, reads_used=row["reads_used"] if row is not None else 0)
        rows = conn.execute(
            "SELECT seq, message_id, sender, recipient, body, chars, sent_at_ms FROM swarm_messages WHERE root_dag_id=? AND (recipient=? OR recipient='*') AND seq > ? ORDER BY seq ASC LIMIT ?",
            (root_dag_id, role, after_seq, limit + 1),
        ).fetchall()
        reads_used = _budget_row(conn, root_dag_id, role)["reads_used"]
    has_more = len(rows) > limit
    page = [dict(r) for r in rows[:limit]]
    return {
        "messages": page, "next_cursor": page[-1]["seq"] if page else after_seq, "has_more": has_more,
        "reads_used": reads_used, "reads_remaining": max_reads - reads_used,
    }


def message_log_digest(conn, root_dag_id, *, upto_seq=None):
    _check_root(root_dag_id)
    if upto_seq is not None and (isinstance(upto_seq, bool) or not isinstance(upto_seq, int) or upto_seq < 0):
        fail("validation_error", "upto_seq must be an integer >= 0 or null", field="upto_seq")
    sql = "SELECT seq, message_id, sender, recipient, chars, body_sha256, sent_at_ms FROM swarm_messages WHERE root_dag_id=?"
    params = [root_dag_id]
    if upto_seq is not None:
        sql += " AND seq <= ?"
        params.append(upto_seq)
    sql += " ORDER BY seq ASC"
    rows = [
        [r["seq"], r["message_id"], r["sender"], r["recipient"], r["chars"], r["body_sha256"], r["sent_at_ms"]]
        for r in conn.execute(sql, params).fetchall()
    ]
    return {
        "message_count": len(rows),
        "last_seq": rows[-1][0] if rows else 0,
        "digest": "sha256:" + canonical_sha256(rows),
    }


def count_messages(conn, root_dag_id):
    _check_root(root_dag_id)
    return int(conn.execute("SELECT COUNT(*) FROM swarm_messages WHERE root_dag_id=?", (root_dag_id,)).fetchone()[0])
