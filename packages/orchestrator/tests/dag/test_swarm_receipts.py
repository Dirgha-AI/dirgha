import argparse, hashlib, json, shutil, sys
from pathlib import Path
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from dag_ctl import db, swarm_cmd_receipt, swarm_receipts
from dag_ctl.db import DagError, session
from dag_ctl.models import canonical_sha256

ROOT_ID = "root-receipt-demo"


def expect(code, fn, *args, **kw):
    with pytest.raises(DagError) as exc:
        fn(*args, **kw)
    assert exc.value.code == code, (exc.value.code, exc.value.message)
    return exc.value


def _sha(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def _load_lines(path):
    text = path.read_text(encoding="utf-8")
    return [json.loads(line) for line in text.splitlines()]


def _write_lines(path, items):
    path.write_text("".join(json.dumps(item, sort_keys=True, separators=(",", ":"), ensure_ascii=False) + "\n" for item in items), encoding="utf-8")


def _rechain(lines):
    previous = None
    for index, line in enumerate(lines, start=1):
        line["seq"] = index
        line["prev_sha256"] = previous
        line["body_sha256"] = "sha256:" + canonical_sha256(line["record"])
        previous = line["body_sha256"]


def _sync_manifest(directory, *, receipts=True, messages=False):
    manifest_path = directory / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if receipts:
        lines = _load_lines(directory / "receipts.jsonl")
        manifest["receipt_count"] = len(lines)
        manifest["head_sha256"] = lines[-1]["body_sha256"] if lines else None
        manifest["receipts_sha256"] = _sha((directory / "receipts.jsonl").read_bytes())
    if messages:
        rows = _load_lines(directory / "messages.jsonl")
        manifest["message_count"] = len(rows)
        manifest["messages_sha256"] = _sha((directory / "messages.jsonl").read_bytes())
    manifest_path.write_text(json.dumps(manifest, sort_keys=True, indent=2) + "\n", encoding="utf-8")
    return manifest


def _expect_verify(path, reason):
    error = expect("export_verify_failed", swarm_receipts.verify_export, path)
    assert error.details.get("reason") == reason, error.details


def _messages_table(conn):
    conn.execute("CREATE TABLE IF NOT EXISTS swarm_messages (root_dag_id TEXT NOT NULL CHECK(length(root_dag_id) > 0), seq INTEGER NOT NULL CHECK(seq > 0), message_id TEXT NOT NULL CHECK(length(message_id) > 0), sender TEXT NOT NULL CHECK(length(sender) > 0), recipient TEXT NOT NULL CHECK(length(recipient) > 0), worker TEXT, body TEXT NOT NULL CHECK(length(body) > 0), body_sha256 TEXT NOT NULL CHECK(length(body_sha256) = 71 AND substr(body_sha256, 1, 7) = 'sha256:'), chars INTEGER NOT NULL CHECK(chars > 0), sent_at_ms INTEGER NOT NULL, receipt_seq INTEGER NOT NULL CHECK(receipt_seq > 0), PRIMARY KEY(root_dag_id, seq), UNIQUE(root_dag_id, message_id))")


def _message(conn, seq, body, *, sender="maker", recipient="lead", at_ms=None):
    if at_ms is None:
        at_ms = 1700000000000 + seq
    digest = _sha(body.encode("utf-8"))
    conn.execute("INSERT INTO swarm_messages(root_dag_id, seq, message_id, sender, recipient, worker, body, body_sha256, chars, sent_at_ms, receipt_seq) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
                 (ROOT_ID, seq, f"msg-{seq}", sender, recipient, None, body, digest, len(body), at_ms, 1000 + seq))
    return {"seq": seq, "message_id": f"msg-{seq}", "sender": sender, "recipient": recipient, "chars": len(body), "body_sha256": digest, "sent_at_ms": at_ms}


def _mint(conn, attempt_id="att-1", **kw):
    args = dict(node_id="n01", attempt_id=attempt_id, role="maker", worker="wk-1", outcome="succeeded",
                route="local-fast", replica=0, edits=[{"path": "out/n01.txt", "sha256": "sha256:" + "a" * 64, "bytes": 6}],
                gate={"decision": "allow"}, detail={"note": "ok"})
    args.update(kw)
    return swarm_receipts.mint_attempt_receipt(conn, ROOT_ID, **args)


def _expected_digest(rows):
    tuples = [[r["seq"], r["message_id"], r["sender"], r["recipient"], r["chars"], r["body_sha256"], r["sent_at_ms"]] for r in rows]
    return {"message_count": len(tuples), "last_seq": tuples[-1][0] if tuples else 0, "digest": "sha256:" + canonical_sha256(tuples)}


@pytest.fixture()
def state(tmp_path):
    directory = tmp_path / "state"
    db.migrate(directory)
    return directory


def test_mint_attempt_receipt_binds_message_digest_and_replays(state):
    with session(state) as conn:
        first = _mint(conn, "att-empty")
        body = first["record"]["body"]
        assert first["record"]["schema"] == "dirgha.receipt/v1" and first["event_id"] == "attempt:att-empty:completed"
        assert first["replayed"] is False and first["receipt_seq"] == 1
        assert body["event"] == "swarm_attempt_completed" and body["message_count"] == 0 and body["message_seq"] == 0
        assert body["message_log_digest"] == _expected_digest([])["digest"]
        assert body["edits"] == [{"path": "out/n01.txt", "sha256": "sha256:" + "a" * 64, "bytes": 6}]
        assert body["gate"] == {"decision": "allow"} and body["detail"] == {"note": "ok"}
        replay = _mint(conn, "att-empty")
        assert replay["replayed"] is True and replay["receipt_seq"] == first["receipt_seq"]
        expect("receipt_conflict", _mint, conn, "att-empty", outcome="failed")
        _messages_table(conn)
        _message(conn, 1, "made it")
        _message(conn, 2, "checked it")
        second = _mint(conn, "att-bound")
        rows = [dict(row) for row in conn.execute("SELECT seq, message_id, sender, recipient, chars, body_sha256, sent_at_ms FROM swarm_messages WHERE root_dag_id=? ORDER BY seq", (ROOT_ID,))]
        expected = _expected_digest(rows)
        second_body = second["record"]["body"]
        assert second_body["message_count"] == 2 and second_body["message_seq"] == 2
        assert second_body["message_log_digest"] == expected["digest"]
        supplied = {"message_count": 9, "last_seq": 4, "digest": "sha256:" + "b" * 64}
        from_digest = _mint(conn, "att-supplied", message_digest=supplied)
        assert from_digest["record"]["body"]["message_count"] == 9 and from_digest["record"]["body"]["message_seq"] == 4
        expect("validation_error", _mint, conn, attempt_id="")
        expect("validation_error", _mint, conn, "att-bad", edits=[{"path": "x"}])
        expect("validation_error", _mint, conn, "att-bad", message_digest={"message_count": "x"})
        expect("validation_error", _mint, conn, "att-bad", detail={"bad": {1, 2}})
        assert conn.execute("SELECT COUNT(*) FROM receipt_log WHERE root_dag_id=?", (ROOT_ID,)).fetchone()[0] == 3


def test_export_verify_roundtrip_missing_messages_table_prefix_and_cli(state, tmp_path):
    out_empty = tmp_path / "export-empty"
    with session(state) as conn:
        _mint(conn, "att-empty")
        manifest = swarm_receipts.export_bundle(conn, ROOT_ID, out_empty)
        assert set(manifest) == {"schema", "root_dag_id", "exported_at_ms", "spec_sha256", "receipt_count", "head_sha256",
                                 "receipts_sha256", "message_count", "log_digest", "messages_sha256"}
        assert manifest["schema"] == swarm_receipts.EXPORT_SCHEMA and manifest["message_count"] == 0 and manifest["receipt_count"] == 1
        assert manifest["log_digest"] == _expected_digest([])
        assert (out_empty / "messages.jsonl").read_text(encoding="utf-8") == ""
        verified = swarm_receipts.verify_export(out_empty)
        assert verified == {"verified": True, "root_dag_id": ROOT_ID, "receipt_count": 1, "message_count": 0,
                            "head_sha256": manifest["head_sha256"], "log_digest": manifest["log_digest"]}
        assert swarm_receipts.verify_export(out_empty / "manifest.json")["verified"] is True
        _messages_table(conn)
        _message(conn, 1, "first")
        _message(conn, 2, "second")
        first = _mint(conn, "att-one")
        _message(conn, 3, "third")
        second = _mint(conn, "att-two")
        assert first["record"]["body"]["message_seq"] == 2 and second["record"]["body"]["message_seq"] == 3
    out = tmp_path / "export-full"
    spec_file = tmp_path / "spec.yaml"
    spec_file.write_text(
        "schema: dirgha.swarm/v1\nid: swarm-receipt-demo\nroot_dag_id: root-receipt-demo\nadapter: local\n"
        "comms:\n  roles:\n    lead: { can_send_to: [\"*\"], max_sends: 5 }\n    maker: { can_send_to: [lead], max_sends: 5 }\n"
        "routes:\n  models:\n    local-fast: { provider: local, model: local-echo }\n"
        "  role_routes:\n    lead: [local-fast]\n    maker: [local-fast]\n"
        "  allowed_models:\n    lead: [local-echo]\n    maker: [local-echo]\n"
        "nodes:\n  - id: n01\n    title: write first file\n    role: maker\n    scope: [\"out/n01.txt\"]\n"
        "gates:\n  red_green: null\n", encoding="utf-8")
    exported = swarm_cmd_receipt._cmd_export(argparse.Namespace(state_dir=str(state), root=ROOT_ID, out=str(out), spec=str(spec_file)))
    assert exported["receipt_count"] == 3 and exported["message_count"] == 3 and exported["spec_sha256"].startswith("sha256:")
    lines = _load_lines(out / "messages.jsonl")
    assert [sorted(line) for line in lines] == [sorted(swarm_receipts.MESSAGE_KEYS)] * 3
    assert "body" not in lines[0] and "first" not in (out / "messages.jsonl").read_text(encoding="utf-8")
    assert exported["log_digest"] == _expected_digest(lines)
    receipts = _load_lines(out / "receipts.jsonl")
    attempt_one = [line for line in receipts if line["record"]["event_id"] == "attempt:att-one:completed"][0]
    assert attempt_one["record"]["body"]["message_log_digest"] != exported["log_digest"]["digest"]
    verified = swarm_cmd_receipt._cmd_verify(argparse.Namespace(dir=str(out)))
    assert verified["verified"] is True and verified["receipt_count"] == 3 and verified["message_count"] == 3
    assert verified["log_digest"] == exported["log_digest"]


def _build_bundle(state, out):
    with session(state) as conn:
        _messages_table(conn)
        _message(conn, 1, "first")
        _message(conn, 2, "second")
        _mint(conn, "att-one")
        _message(conn, 3, "third")
        _mint(conn, "att-two")
        return swarm_receipts.export_bundle(conn, ROOT_ID, out)


def test_verify_rejects_tampered_receipt_body_and_manifest_digests(state, tmp_path):
    base = tmp_path / "base"
    _build_bundle(state, base)
    assert swarm_receipts.verify_export(base)["verified"] is True

    def copy(name):
        target = tmp_path / name
        shutil.copytree(base, target)
        return target

    case = copy("receipt-body-raw")
    lines = _load_lines(case / "receipts.jsonl")
    lines[0]["record"]["body"]["outcome"] = "tampered"
    _write_lines(case / "receipts.jsonl", lines)
    _expect_verify(case, "receipts_sha256_mismatch")

    case = copy("receipt-body-rehashed-file")
    lines = _load_lines(case / "receipts.jsonl")
    lines[0]["record"]["body"]["outcome"] = "tampered"
    _write_lines(case / "receipts.jsonl", lines)
    _sync_manifest(case, receipts=True)
    _expect_verify(case, "receipt_body_sha256_mismatch")

    case = copy("manifest-receipt-digest")
    manifest = json.loads((case / "manifest.json").read_text(encoding="utf-8"))
    manifest["receipts_sha256"] = "sha256:" + "0" * 64
    (case / "manifest.json").write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")
    _expect_verify(case, "receipts_sha256_mismatch")

    case = copy("manifest-log-digest")
    manifest = json.loads((case / "manifest.json").read_text(encoding="utf-8"))
    manifest["log_digest"]["digest"] = "sha256:" + "0" * 64
    (case / "manifest.json").write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")
    _expect_verify(case, "log_digest_mismatch")

    case = copy("manifest-head")
    manifest = json.loads((case / "manifest.json").read_text(encoding="utf-8"))
    manifest["head_sha256"] = "sha256:" + "0" * 64
    (case / "manifest.json").write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")
    _expect_verify(case, "head_sha256_mismatch")

    case = copy("manifest-schema")
    manifest = json.loads((case / "manifest.json").read_text(encoding="utf-8"))
    manifest["schema"] = "dirgha.swarm-export/v0"
    (case / "manifest.json").write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")
    _expect_verify(case, "manifest_invalid")

    case = copy("missing-receipts")
    (case / "receipts.jsonl").unlink()
    _expect_verify(case, "missing_file")


def test_verify_rejects_dropped_lines_and_tampered_message_rows(state, tmp_path):
    base = tmp_path / "base"
    _build_bundle(state, base)

    def copy(name):
        target = tmp_path / name
        shutil.copytree(base, target)
        return target

    case = copy("drop-first-receipt")
    lines = _load_lines(case / "receipts.jsonl")
    _write_lines(case / "receipts.jsonl", lines[1:])
    _sync_manifest(case, receipts=True)
    _expect_verify(case, "receipt_seq_mismatch")

    case = copy("drop-last-receipt")
    lines = _load_lines(case / "receipts.jsonl")
    _write_lines(case / "receipts.jsonl", lines[:-1])
    manifest = _sync_manifest(case, receipts=True)
    manifest["receipt_count"] = len(lines)
    (case / "manifest.json").write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")
    _expect_verify(case, "receipt_count_mismatch")

    case = copy("tamper-message-raw")
    rows = _load_lines(case / "messages.jsonl")
    rows[0]["chars"] = 999
    _write_lines(case / "messages.jsonl", rows)
    _expect_verify(case, "messages_sha256_mismatch")

    case = copy("tamper-message-digest")
    rows = _load_lines(case / "messages.jsonl")
    rows[0]["chars"] = 999
    _write_lines(case / "messages.jsonl", rows)
    _sync_manifest(case, receipts=False, messages=True)
    _expect_verify(case, "log_digest_mismatch")

    case = copy("drop-message-row")
    rows = _load_lines(case / "messages.jsonl")
    _write_lines(case / "messages.jsonl", rows[:2])
    _sync_manifest(case, receipts=False, messages=True)
    _expect_verify(case, "log_digest_mismatch")

    case = copy("tamper-message-and-log-digest")
    rows = _load_lines(case / "messages.jsonl")
    rows[0]["chars"] = 999
    _write_lines(case / "messages.jsonl", rows)
    manifest = _sync_manifest(case, receipts=False, messages=True)
    manifest["log_digest"] = _expected_digest(rows)
    (case / "manifest.json").write_text(json.dumps(manifest, sort_keys=True), encoding="utf-8")
    _expect_verify(case, "attempt_message_digest_mismatch")


def test_verify_rejects_tampered_attempt_binding(state, tmp_path):
    base = tmp_path / "base"
    _build_bundle(state, base)

    def mutated(name, mutate):
        target = tmp_path / name
        shutil.copytree(base, target)
        lines = _load_lines(target / "receipts.jsonl")
        mutate(lines[0]["record"]["body"])
        _rechain(lines)
        _write_lines(target / "receipts.jsonl", lines)
        _sync_manifest(target, receipts=True)
        _expect_verify(target, name)

    mutated("attempt_message_digest_mismatch", lambda body: body.update({"message_log_digest": "sha256:" + "c" * 64}))
    mutated("attempt_message_seq_mismatch", lambda body: body.update({"message_seq": 99}))
    mutated("attempt_message_count_mismatch", lambda body: body.update({"message_count": 1}))
    mutated("attempt_binding_invalid", lambda body: body.update({"message_count": "two"}))
