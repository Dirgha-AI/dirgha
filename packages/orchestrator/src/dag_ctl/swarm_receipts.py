import hashlib, json, sqlite3
from pathlib import Path

from . import intents
from .db import fail, now_ms, write_tx
from .models import canonical_sha256

EXPORT_SCHEMA = "dirgha.swarm-export/v1"
RECEIPT_SCHEMA = "dirgha.receipt/v1"
MESSAGE_KEYS = ("seq", "message_id", "sender", "recipient", "chars", "body_sha256", "sent_at_ms")
_RECEIPT_LINE_KEYS = {"seq", "prev_sha256", "body_sha256", "record"}


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _require_str(name, value):
    if not isinstance(value, str) or not value:
        fail("validation_error", f"{name} must be a non-empty string", field=name)
    return value


def _sha256_bytes(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def _load_messages(conn, root_dag_id):
    try:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(swarm_messages)")}
    except sqlite3.OperationalError:
        return []
    if not columns:
        return []
    body_digest = "body_sha256" in columns
    selected = "seq, message_id, sender, recipient, chars, " + ("body_sha256" if body_digest else "body") + ", sent_at_ms"
    try:
        rows = conn.execute(f"SELECT {selected} FROM swarm_messages WHERE root_dag_id=? ORDER BY seq ASC", (root_dag_id,)).fetchall()
    except sqlite3.OperationalError:
        return []
    out = []
    for row in rows:
        digest = row["body_sha256"] if body_digest else _sha256_bytes((row["body"] or "").encode("utf-8"))
        out.append({"seq": row["seq"], "message_id": row["message_id"], "sender": row["sender"], "recipient": row["recipient"],
                    "chars": row["chars"], "body_sha256": digest, "sent_at_ms": row["sent_at_ms"]})
    return out


def _digest_rows(rows):
    tuples = [[r["seq"], r["message_id"], r["sender"], r["recipient"], r["chars"], r["body_sha256"], r["sent_at_ms"]] for r in rows]
    return {"message_count": len(tuples), "last_seq": tuples[-1][0] if tuples else 0, "digest": "sha256:" + canonical_sha256(tuples)}


def _normalise_digest(message_digest):
    if not isinstance(message_digest, dict):
        fail("validation_error", "message_digest must be a dict with message_count, last_seq and digest", field="message_digest")
    count, seq, digest = message_digest.get("message_count"), message_digest.get("last_seq"), message_digest.get("digest")
    if not _is_int(count) or count < 0 or not _is_int(seq) or seq < 0 or not isinstance(digest, str) or not digest.startswith("sha256:"):
        fail("validation_error", "message_digest must carry message_count, last_seq and a sha256 digest", field="message_digest")
    return count, seq, digest


def _normalise_edits(edits):
    if edits is None:
        return []
    if not isinstance(edits, list):
        fail("validation_error", "edits must be a list", field="edits")
    out = []
    for index, edit in enumerate(edits):
        if not isinstance(edit, dict):
            fail("validation_error", "each edit must be a dict", field=f"edits[{index}]")
        path, digest, size = edit.get("path"), edit.get("sha256"), edit.get("bytes")
        if not isinstance(path, str) or not path or not isinstance(digest, str) or not _is_int(size) or size < 0:
            fail("validation_error", "each edit needs path, sha256 and bytes", field=f"edits[{index}]")
        out.append({"path": path, "sha256": digest, "bytes": size})
    return out


def mint_attempt_receipt(conn, root_dag_id, *, node_id, attempt_id, role, worker, outcome,
                         route=None, replica=None, edits=None, gate=None, message_digest=None,
                         detail=None, at_ms=None):
    _require_str("root_dag_id", root_dag_id)
    _require_str("node_id", node_id)
    _require_str("attempt_id", attempt_id)
    _require_str("role", role)
    _require_str("worker", worker)
    _require_str("outcome", outcome)
    if route is not None and not isinstance(route, str):
        fail("validation_error", "route must be a string or null", field="route")
    if replica is not None and not _is_int(replica):
        fail("validation_error", "replica must be an integer or null", field="replica")
    if gate is not None and not isinstance(gate, dict):
        fail("validation_error", "gate must be a dict or null", field="gate")
    norm_edits = _normalise_edits(edits)
    if message_digest is None:
        digest = _digest_rows(_load_messages(conn, root_dag_id))
        count, seq, log_digest = digest["message_count"], digest["last_seq"], digest["digest"]
    else:
        count, seq, log_digest = _normalise_digest(message_digest)
    body = {"event": "swarm_attempt_completed", "node_id": node_id, "attempt_id": attempt_id, "role": role,
            "worker": worker, "route": route, "replica": replica, "outcome": outcome, "edits": norm_edits,
            "gate": gate, "message_count": count, "message_seq": seq, "message_log_digest": log_digest, "detail": detail}
    try:
        canonical_sha256(body)
    except (TypeError, ValueError):
        fail("validation_error", "attempt receipt body must be JSON-serialisable")
    event_id = f"attempt:{attempt_id}:completed"
    with write_tx(conn):
        appended = intents.append_receipt(conn, root_dag_id, event_id, body)
    return {"event_id": event_id, "receipt_seq": appended["seq"], "body_sha256": appended["body_sha256"],
            "replayed": appended["replayed"],
            "record": {"schema": RECEIPT_SCHEMA, "event_id": event_id, "root_dag_id": root_dag_id, "body": body}}


def _canonical_line(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def export_bundle(conn, root_dag_id, out_dir, *, spec_sha256=None):
    _require_str("root_dag_id", root_dag_id)
    if spec_sha256 is not None and (not isinstance(spec_sha256, str) or not spec_sha256.startswith("sha256:")):
        fail("validation_error", "spec_sha256 must be a sha256: digest string or null", field="spec_sha256")
    if not isinstance(out_dir, (str, Path)) or not str(out_dir):
        fail("validation_error", "out_dir must be a non-empty path", field="out_dir")
    rows = conn.execute("SELECT seq, prev_sha256, body_sha256, body_json FROM receipt_log WHERE root_dag_id=? ORDER BY seq ASC", (root_dag_id,)).fetchall()
    lines, head_sha256 = [], None
    for row in rows:
        record = json.loads(row["body_json"])
        lines.append(_canonical_line({"seq": row["seq"], "prev_sha256": row["prev_sha256"], "body_sha256": row["body_sha256"], "record": record}))
        head_sha256 = row["body_sha256"]
    receipts_bytes = "".join(line + "\n" for line in lines).encode("utf-8")
    messages = _load_messages(conn, root_dag_id)
    message_lines = [_canonical_line({key: message[key] for key in MESSAGE_KEYS}) for message in messages]
    messages_bytes = "".join(line + "\n" for line in message_lines).encode("utf-8")
    log_digest = _digest_rows(messages)
    directory = Path(out_dir)
    directory.mkdir(parents=True, exist_ok=True)
    (directory / "receipts.jsonl").write_bytes(receipts_bytes)
    (directory / "messages.jsonl").write_bytes(messages_bytes)
    manifest = {"schema": EXPORT_SCHEMA, "root_dag_id": root_dag_id, "exported_at_ms": now_ms(conn),
                "spec_sha256": spec_sha256, "receipt_count": len(lines), "head_sha256": head_sha256,
                "receipts_sha256": _sha256_bytes(receipts_bytes), "message_count": len(message_lines),
                "log_digest": log_digest, "messages_sha256": _sha256_bytes(messages_bytes)}
    (directory / "manifest.json").write_text(json.dumps(manifest, sort_keys=True, indent=2) + "\n", encoding="utf-8")
    return manifest


def _vfail(reason, message, **details):
    fail("export_verify_failed", message, reason=reason, **details)


def _read_required(path, reason):
    try:
        return path.read_bytes()
    except OSError:
        _vfail(reason, f"export file missing: {path.name}")


def _parse_jsonl(data, line_reason):
    try:
        text = data.decode("utf-8")
    except UnicodeDecodeError:
        _vfail(line_reason, "export file is not valid UTF-8")
    entries = []
    for index, line in enumerate(text.splitlines(), start=1):
        if not line.strip():
            _vfail(line_reason, "blank line in export file", line=index)
        try:
            entries.append(json.loads(line))
        except json.JSONDecodeError:
            _vfail(line_reason, "line is not valid JSON", line=index)
    return entries


def _validate_manifest(manifest):
    if not isinstance(manifest, dict) or manifest.get("schema") != EXPORT_SCHEMA:
        _vfail("manifest_invalid", "manifest is missing or has the wrong schema")
    if not isinstance(manifest.get("root_dag_id"), str) or not manifest["root_dag_id"]:
        _vfail("manifest_invalid", "manifest root_dag_id is invalid")
    if not _is_int(manifest.get("exported_at_ms")):
        _vfail("manifest_invalid", "manifest exported_at_ms is invalid")
    if manifest.get("spec_sha256") is not None and not isinstance(manifest["spec_sha256"], str):
        _vfail("manifest_invalid", "manifest spec_sha256 is invalid")
    if not _is_int(manifest.get("receipt_count")) or manifest["receipt_count"] < 0:
        _vfail("manifest_invalid", "manifest receipt_count is invalid")
    if manifest.get("head_sha256") is not None and not isinstance(manifest["head_sha256"], str):
        _vfail("manifest_invalid", "manifest head_sha256 is invalid")
    if not isinstance(manifest.get("receipts_sha256"), str) or not manifest["receipts_sha256"].startswith("sha256:"):
        _vfail("manifest_invalid", "manifest receipts_sha256 is invalid")
    if not _is_int(manifest.get("message_count")) or manifest["message_count"] < 0:
        _vfail("manifest_invalid", "manifest message_count is invalid")
    if not isinstance(manifest.get("log_digest"), dict):
        _vfail("manifest_invalid", "manifest log_digest is invalid")
    if not isinstance(manifest.get("messages_sha256"), str) or not manifest["messages_sha256"].startswith("sha256:"):
        _vfail("manifest_invalid", "manifest messages_sha256 is invalid")


def _verify_receipt_chain(entries, root_dag_id):
    prev_expected, seen_events = None, set()
    for index, entry in enumerate(entries, start=1):
        if not isinstance(entry, dict) or set(entry.keys()) != _RECEIPT_LINE_KEYS:
            _vfail("receipt_line_invalid", "receipt line does not carry the four export fields", line=index)
        seq = entry["seq"]
        if not _is_int(seq) or seq != index:
            _vfail("receipt_seq_mismatch", "receipt seq is not contiguous from 1", line=index, expected=index, got=seq)
        if entry["prev_sha256"] != prev_expected:
            _vfail("receipt_prev_sha256_mismatch", "receipt prev_sha256 does not chain", seq=seq)
        record = entry["record"]
        if not isinstance(record, dict):
            _vfail("receipt_record_invalid", "receipt record must be an object", seq=seq)
        if entry["body_sha256"] != "sha256:" + canonical_sha256(record):
            _vfail("receipt_body_sha256_mismatch", "receipt body_sha256 does not match the record", seq=seq)
        if record.get("schema") != RECEIPT_SCHEMA:
            _vfail("receipt_schema_mismatch", "receipt record schema mismatch", seq=seq)
        if record.get("root_dag_id") != root_dag_id:
            _vfail("receipt_root_mismatch", "receipt belongs to a different root", seq=seq)
        event_id, body = record.get("event_id"), record.get("body")
        if not isinstance(event_id, str) or not event_id or not isinstance(body, dict):
            _vfail("receipt_record_invalid", "receipt record needs event_id and a body object", seq=seq)
        if event_id in seen_events:
            _vfail("receipt_duplicate_event", "receipt event_id is duplicated", seq=seq, event_id=event_id)
        seen_events.add(event_id)
        prev_expected = entry["body_sha256"]


def _parse_messages(entries):
    rows = []
    for index, entry in enumerate(entries, start=1):
        if not isinstance(entry, dict) or set(entry.keys()) != set(MESSAGE_KEYS):
            _vfail("message_row_invalid", "message row does not carry the seven export fields", line=index)
        seq = entry["seq"]
        if not _is_int(seq) or seq != index:
            _vfail("message_seq_mismatch", "message seq is not contiguous from 1", line=index, expected=index, got=seq)
        if not isinstance(entry["message_id"], str) or not isinstance(entry["sender"], str) or not isinstance(entry["recipient"], str):
            _vfail("message_row_invalid", "message row identifiers must be strings", line=index)
        if not _is_int(entry["chars"]) or entry["chars"] < 0 or not _is_int(entry["sent_at_ms"]):
            _vfail("message_row_invalid", "message row counters must be integers", line=index)
        digest = entry["body_sha256"]
        if not isinstance(digest, str) or len(digest) != 71 or not digest.startswith("sha256:") or any(c not in "0123456789abcdef" for c in digest[7:]):
            _vfail("message_row_invalid", "message body_sha256 is not a sha256 digest", line=index)
        rows.append({key: entry[key] for key in MESSAGE_KEYS})
    return rows


def verify_export(path):
    if not isinstance(path, (str, Path)) or not str(path):
        fail("validation_error", "path must be an export directory or manifest.json")
    target = Path(path)
    if target.is_dir():
        directory, manifest_path = target, target / "manifest.json"
    else:
        directory, manifest_path = target.parent, target
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError):
        _vfail("manifest_invalid", "manifest is missing or not valid JSON")
    _validate_manifest(manifest)
    receipts_bytes = _read_required(directory / "receipts.jsonl", "missing_file")
    messages_bytes = _read_required(directory / "messages.jsonl", "missing_file")
    if _sha256_bytes(receipts_bytes) != manifest["receipts_sha256"]:
        _vfail("receipts_sha256_mismatch", "receipts.jsonl digest does not match the manifest")
    if _sha256_bytes(messages_bytes) != manifest["messages_sha256"]:
        _vfail("messages_sha256_mismatch", "messages.jsonl digest does not match the manifest")
    receipts = _parse_jsonl(receipts_bytes, "receipt_line_invalid")
    messages = _parse_messages(_parse_jsonl(messages_bytes, "message_row_invalid"))
    _verify_receipt_chain(receipts, manifest["root_dag_id"])
    if manifest["receipt_count"] != len(receipts):
        _vfail("receipt_count_mismatch", "receipt_count does not match receipts.jsonl", expected=manifest["receipt_count"], actual=len(receipts))
    head_expected = receipts[-1]["body_sha256"] if receipts else None
    if manifest["head_sha256"] != head_expected:
        _vfail("head_sha256_mismatch", "head_sha256 does not match the last receipt")
    if manifest["message_count"] != len(messages):
        _vfail("message_count_mismatch", "message_count does not match messages.jsonl", expected=manifest["message_count"], actual=len(messages))
    log_digest = _digest_rows(messages)
    if manifest["log_digest"] != log_digest:
        _vfail("log_digest_mismatch", "message log digest does not match messages.jsonl")
    for entry in receipts:
        body = entry["record"]["body"]
        if body.get("event") != "swarm_attempt_completed":
            continue
        seq, count, digest = body.get("message_seq"), body.get("message_count"), body.get("message_log_digest")
        if not _is_int(count) or count < 0 or not _is_int(seq) or seq < 0 or not isinstance(digest, str):
            _vfail("attempt_binding_invalid", "attempt receipt has an invalid message binding", receipt_seq=entry["seq"])
        prefix = [row for row in messages if row["seq"] <= seq]
        prefix_digest = _digest_rows(prefix)
        if prefix_digest["last_seq"] != seq:
            _vfail("attempt_message_seq_mismatch", "attempt receipt message_seq does not match the exported prefix", receipt_seq=entry["seq"], expected=prefix_digest["last_seq"], got=seq)
        if prefix_digest["message_count"] != count:
            _vfail("attempt_message_count_mismatch", "attempt receipt message_count does not match the exported prefix", receipt_seq=entry["seq"], expected=prefix_digest["message_count"], got=count)
        if prefix_digest["digest"] != digest:
            _vfail("attempt_message_digest_mismatch", "attempt receipt message_log_digest does not match the exported prefix", receipt_seq=entry["seq"])
    return {"verified": True, "root_dag_id": manifest["root_dag_id"], "receipt_count": len(receipts),
            "message_count": len(messages), "head_sha256": head_expected, "log_digest": log_digest}
