import argparse, hashlib, json, sqlite3, sys
from pathlib import Path
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from dag_ctl import db, swarm_cmd_msg, swarm_messages
from dag_ctl.db import DagError, session

SPEC_YAML = """
schema: dirgha.swarm/v1
id: swarm-msg-test
root_dag_id: root-msg
adapter: local
budget:
  max_tokens: 10000
  max_cost_usd: 0
  max_calls: 1
  max_messages: 20
  max_in_flight: 1
comms:
  default: deny
  roles:
    maker:
      can_send_to: [checker, lead]
      max_sends: 4
      max_recipients: 2
      max_chars: 100
      max_reads: 10
    checker:
      can_send_to: [lead]
      max_sends: 2
      max_recipients: 1
      max_chars: 100
      max_reads: 1
    lead:
      can_send_to: ["*"]
      max_sends: 5
      max_recipients: 3
      max_chars: 200
      max_reads: 10
routes:
  models:
    local-fast:
      provider: local
      model: local-echo
      cost_per_1k_tokens_usd: 0
      max_in_flight: 1
      replicas: 1
  role_routes:
    maker: [local-fast]
    checker: [local-fast]
    lead: [local-fast]
  allowed_models:
    maker: [local-echo]
    checker: [local-echo]
    lead: [local-echo]
nodes:
  - id: n01
    title: write
    role: maker
    depends_on: []
    scope: ["out/n01.txt"]
    action: {kind: write, path: out/n01.txt, content: "hello\\n"}
gates:
  edit:
    deny_paths: ["**/.env"]
    max_bytes: 1048576
    secrets: true
  red_green: null
  review: {family_disjoint: true, max_review_rounds: 2}
"""

COMMS = {
    "default": "deny",
    "roles": {
        "maker": {"can_send_to": ["checker", "lead"], "max_sends": 2, "max_recipients": 2, "max_chars": 20, "max_reads": 10},
        "checker": {"can_send_to": ["lead"], "max_sends": 5, "max_recipients": 1, "max_chars": 20, "max_reads": 1},
        "lead": {"can_send_to": ["*"], "max_sends": 5, "max_recipients": 3, "max_chars": 50, "max_reads": 10},
    },
}


def rows(state, sql, params=()):
    conn = sqlite3.connect(str(state / "db"))
    conn.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


def expect(code, fn, *args, **kw):
    with pytest.raises(DagError) as exc:
        fn(*args, **kw)
    assert exc.value.code == code, (exc.value.code, exc.value.message, exc.value.details)
    return exc.value


@pytest.fixture()
def state(tmp_path):
    d = tmp_path / "state"
    migrated = db.migrate(d)
    assert migrated["schema_version"] >= 7
    return d


def test_register_from_spec_is_idempotent_and_send_read_flow(state):
    with session(state) as conn:
        first = swarm_messages.register_from_spec(conn, "root-a", COMMS)
        assert [r["role"] for r in first] == ["maker", "checker", "lead"]
        assert all(r["sends_used"] == 0 and r["reads_used"] == 0 for r in first)
        again = swarm_messages.register_from_spec(conn, "root-a", COMMS)
        assert [r["role"] for r in again] == ["maker", "checker", "lead"]
        assert rows(state, "SELECT COUNT(*) n FROM swarm_send_budgets WHERE root_dag_id='root-a'")[0]["n"] == 3

        sent = swarm_messages.send_message(conn, "root-a", sender="maker", recipient="checker", body="hello", comms=COMMS, worker="w1", at_ms=1000)
        assert sent["seq"] == 1 and sent["chars"] == 5 and sent["sent_at_ms"] == 1000
        assert sent["sends_used"] == 1 and sent["sends_remaining"] == 1
        assert sent["body_sha256"] == "sha256:" + hashlib.sha256(b"hello").hexdigest()
        receipts = rows(state, "SELECT event_id, body_json FROM receipt_log WHERE root_dag_id='root-a' AND seq=?", (sent["receipt_seq"],))
        body = json.loads(receipts[0]["body_json"])["body"]
        assert receipts[0]["event_id"] == f"message:{sent['message_id']}"
        assert body == {"event": "message_sent", "message_id": sent["message_id"], "seq": 1, "sender": "maker", "recipient": "checker", "chars": 5, "body_sha256": sent["body_sha256"]}
        msg_row = rows(state, "SELECT * FROM swarm_messages WHERE root_dag_id='root-a' AND seq=1")[0]
        assert msg_row["worker"] == "w1" and msg_row["receipt_seq"] == sent["receipt_seq"] and msg_row["body"] == "hello"

        read = swarm_messages.read_messages(conn, "root-a", role="checker", comms=COMMS)
        assert [m["seq"] for m in read["messages"]] == [1]
        assert read["messages"][0]["body"] == "hello" and read["next_cursor"] == 1 and read["has_more"] is False
        assert read["reads_used"] == 1 and read["reads_remaining"] == 0
        assert set(read["messages"][0]) == {"seq", "message_id", "sender", "recipient", "body", "chars", "sent_at_ms"}
        assert swarm_messages.count_messages(conn, "root-a") == 1


def test_send_budget_exceeded_is_atomic(state):
    comms = {"default": "deny", "roles": {
        "maker": {"can_send_to": ["lead"], "max_sends": 1, "max_recipients": 1, "max_chars": 50, "max_reads": 5},
        "lead": {"can_send_to": ["*"], "max_sends": 5, "max_recipients": 1, "max_chars": 50, "max_reads": 5},
    }}
    with session(state) as conn:
        swarm_messages.register_from_spec(conn, "root-b", comms)
        ok = swarm_messages.send_message(conn, "root-b", sender="maker", recipient="lead", body="one", comms=comms)
        before_msgs = rows(state, "SELECT COUNT(*) n FROM swarm_messages WHERE root_dag_id='root-b'")[0]["n"]
        before_receipts = rows(state, "SELECT COUNT(*) n FROM receipt_log WHERE root_dag_id='root-b'")[0]["n"]
        before_used = rows(state, "SELECT sends_used FROM swarm_send_budgets WHERE root_dag_id='root-b' AND role='maker'")[0]["sends_used"]
        assert before_msgs == 1 and before_used == 1 and ok["sends_remaining"] == 0
        exc = expect("send_budget_exceeded", swarm_messages.send_message, conn, "root-b", sender="maker", recipient="lead", body="two", comms=comms)
        assert exc.details["role"] == "maker" and exc.details["max_sends"] == 1 and exc.details["sends_used"] == 1
        assert rows(state, "SELECT COUNT(*) n FROM swarm_messages WHERE root_dag_id='root-b'")[0]["n"] == before_msgs
        assert rows(state, "SELECT COUNT(*) n FROM receipt_log WHERE root_dag_id='root-b'")[0]["n"] == before_receipts
        assert rows(state, "SELECT sends_used FROM swarm_send_budgets WHERE root_dag_id='root-b' AND role='maker'")[0]["sends_used"] == before_used
        expect("send_budget_exceeded", swarm_messages.send_message, conn, "root-b", sender="maker", recipient="lead", body="three", comms=comms)
        assert swarm_messages.count_messages(conn, "root-b") == 1


def test_append_only_triggers_reject_update_and_delete(state):
    with session(state) as conn:
        swarm_messages.send_message(conn, "root-c", sender="maker", recipient="checker", body="immutable", comms=COMMS)
    raw = sqlite3.connect(str(state / "db"))
    try:
        with pytest.raises(sqlite3.Error):
            raw.execute("UPDATE swarm_messages SET body='tampered' WHERE root_dag_id='root-c'")
        with pytest.raises(sqlite3.Error):
            raw.execute("DELETE FROM swarm_messages WHERE root_dag_id='root-c'")
    finally:
        raw.close()
    assert rows(state, "SELECT body FROM swarm_messages WHERE root_dag_id='root-c'")[0]["body"] == "immutable"


def test_bounded_reads_clamp_and_read_budget(state):
    comms = {"default": "deny", "roles": {k: dict(v) for k, v in COMMS["roles"].items()}}
    comms["roles"]["maker"]["max_sends"] = 10
    with session(state) as conn:
        for i in range(3):
            swarm_messages.send_message(conn, "root-d", sender="maker", recipient="checker", body=f"m{i}", comms=comms, message_id=f"fixed-{i}", at_ms=5000 + i)
        swarm_messages.send_message(conn, "root-d", sender="maker", recipient="lead", body="for lead", comms=comms, message_id="lead-0", at_ms=5010)
        for bad in (0, -1, 201, 1000, True, "10", None):
            expect("invalid_read_limit", swarm_messages.read_messages, conn, "root-d", role="checker", comms=COMMS, limit=bad)
        expect("unknown_role", swarm_messages.read_messages, conn, "root-d", role="ghost", comms=COMMS)
        assert rows(state, "SELECT COUNT(*) n FROM swarm_send_budgets WHERE root_dag_id='root-d' AND role='checker'")[0]["n"] == 0

        reader = {"default": "deny", "roles": {k: dict(v) for k, v in COMMS["roles"].items()}}
        reader["roles"]["checker"]["max_reads"] = 3
        page1 = swarm_messages.read_messages(conn, "root-d", role="checker", comms=reader, limit=2)
        assert [m["message_id"] for m in page1["messages"]] == ["fixed-0", "fixed-1"]
        assert page1["has_more"] is True and page1["next_cursor"] == 2 and page1["reads_used"] == 1
        page2 = swarm_messages.read_messages(conn, "root-d", role="checker", comms=reader, after_seq=page1["next_cursor"], limit=200)
        assert [m["message_id"] for m in page2["messages"]] == ["fixed-2"]
        assert page2["has_more"] is False and page2["next_cursor"] == 3 and page2["reads_used"] == 2 and page2["reads_remaining"] == 1

        swarm_messages.send_message(conn, "root-d2", sender="maker", recipient="checker", body="only one read", comms=comms, message_id="once")
        first = swarm_messages.read_messages(conn, "root-d2", role="checker", comms=COMMS)
        assert first["reads_used"] == 1 and first["reads_remaining"] == 0 and [m["message_id"] for m in first["messages"]] == ["once"]
        before_rows = rows(state, "SELECT COUNT(*) n FROM swarm_messages WHERE root_dag_id='root-d2'")[0]["n"]
        exc = expect("read_budget_exceeded", swarm_messages.read_messages, conn, "root-d2", role="checker", comms=COMMS)
        assert exc.details["role"] == "checker" and exc.details["max_reads"] == 1 and exc.details["reads_used"] == 1
        assert rows(state, "SELECT reads_used FROM swarm_send_budgets WHERE root_dag_id='root-d2' AND role='checker'")[0]["reads_used"] == 1
        assert rows(state, "SELECT COUNT(*) n FROM swarm_messages WHERE root_dag_id='root-d2'")[0]["n"] == before_rows


def test_send_authorization_and_validation_errors(state):
    with session(state) as conn:
        expect("unknown_role", swarm_messages.send_message, conn, "root-e", sender="ghost", recipient="lead", body="x", comms=COMMS)
        expect("unknown_role", swarm_messages.send_message, conn, "root-e", sender="maker", recipient="ghost", body="x", comms=COMMS)
        expect("self_send", swarm_messages.send_message, conn, "root-e", sender="maker", recipient="maker", body="x", comms=COMMS)
        expect("recipient_not_allowed", swarm_messages.send_message, conn, "root-e", sender="checker", recipient="maker", body="x", comms=COMMS)
        expect("validation_error", swarm_messages.send_message, conn, "root-e", sender="maker", recipient="lead", body="", comms=COMMS)
        expect("validation_error", swarm_messages.send_message, conn, "root-e", sender="maker", recipient="lead", body={"x": 1}, comms=COMMS)
        expect("message_too_long", swarm_messages.send_message, conn, "root-e", sender="maker", recipient="lead", body="x" * 21, comms=COMMS)
        assert swarm_messages.count_messages(conn, "root-e") == 0
        assert rows(state, "SELECT COUNT(*) n FROM swarm_send_budgets WHERE root_dag_id='root-e'")[0]["n"] == 0
        wildcard = swarm_messages.send_message(conn, "root-e", sender="lead", recipient="checker", body="broadcast", comms=COMMS)
        assert wildcard["sends_used"] == 1
        open_comms = {"default": "allow", "roles": {k: dict(v) for k, v in COMMS["roles"].items()}}
        open_comms["roles"]["checker"]["can_send_to"] = []
        allowed = swarm_messages.send_message(conn, "root-e", sender="checker", recipient="maker", body="default allow", comms=open_comms)
        assert allowed["seq"] == 2


def test_message_log_digest_matches_shared_formula(state):
    with session(state) as conn:
        assert swarm_messages.message_log_digest(conn, "root-f") == {
            "message_count": 0, "last_seq": 0, "digest": "sha256:" + hashlib.sha256(b"[]").hexdigest(),
        }
        sent = [
            swarm_messages.send_message(conn, "root-f", sender="maker", recipient="checker", body="alpha", comms=COMMS, message_id="m-1", at_ms=111),
            swarm_messages.send_message(conn, "root-f", sender="maker", recipient="lead", body="beta \u00e9", comms=COMMS, message_id="m-2", at_ms=222),
        ]
        expected_rows = [
            [1, "m-1", "maker", "checker", 5, "sha256:" + hashlib.sha256(b"alpha").hexdigest(), 111],
            [2, "m-2", "maker", "lead", 6, "sha256:" + hashlib.sha256("beta \u00e9".encode("utf-8")).hexdigest(), 222],
        ]
        expected_digest = "sha256:" + hashlib.sha256(
            json.dumps(expected_rows, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        ).hexdigest()
        full = swarm_messages.message_log_digest(conn, "root-f")
        assert full == {"message_count": 2, "last_seq": 2, "digest": expected_digest}
        assert sent[1]["body_sha256"] == expected_rows[1][5]
        prefix = swarm_messages.message_log_digest(conn, "root-f", upto_seq=1)
        prefix_digest = "sha256:" + hashlib.sha256(
            json.dumps(expected_rows[:1], sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        ).hexdigest()
        assert prefix == {"message_count": 1, "last_seq": 1, "digest": prefix_digest}
        expect("validation_error", swarm_messages.message_log_digest, conn, "root-f", upto_seq=-1)
        assert swarm_messages.message_log_digest(conn, "root-other")["message_count"] == 0


def _cli_parser():
    parser = argparse.ArgumentParser(prog="dag")
    parser.add_argument("--state-dir", required=True)
    parser.add_argument("--json", action="store_true", dest="as_json")
    sub = parser.add_subparsers(dest="command", required=True)
    swarm = sub.add_parser("swarm")
    ssub = swarm.add_subparsers(dest="swarm_command", required=True)
    swarm_cmd_msg.register(ssub)
    return parser


def _run_cli(argv):
    args = _cli_parser().parse_args(argv)
    try:
        return {"ok": True, "result": args.handler(args)}
    except DagError as exc:
        return {"ok": False, "error": {"code": exc.code, "message": exc.message, "details": exc.details}}


def test_cli_msg_init_send_read_digest(state, tmp_path):
    spec_path = tmp_path / "swarm.yaml"
    spec_path.write_text(SPEC_YAML, encoding="utf-8")
    base = ["--state-dir", str(state), "--json", "swarm", "msg"]
    init = _run_cli(base + ["init", "--spec", str(spec_path)])
    assert init["ok"] is True and init["result"]["root_dag_id"] == "root-msg"
    assert [r["role"] for r in init["result"]["roles"]] == ["maker", "checker", "lead"]

    sent = _run_cli(base + ["send", "--spec", str(spec_path), "--sender", "maker", "--recipient", "checker", "--body", "ping", "--worker", "w9"])
    assert sent["ok"] is True and sent["result"]["seq"] == 1 and sent["result"]["sends_remaining"] == 3
    denied = _run_cli(base + ["send", "--spec", str(spec_path), "--sender", "checker", "--recipient", "maker", "--body", "nope"])
    assert denied["ok"] is False and denied["error"]["code"] == "recipient_not_allowed"

    read = _run_cli(base + ["read", "--spec", str(spec_path), "--role", "checker", "--limit", "1"])
    assert read["ok"] is True and [m["body"] for m in read["result"]["messages"]] == ["ping"]
    bad_limit = _run_cli(base + ["read", "--spec", str(spec_path), "--role", "checker", "--limit", "201"])
    assert bad_limit["ok"] is False and bad_limit["error"]["code"] == "invalid_read_limit"

    digest = _run_cli(base + ["digest", "--root", "root-msg"])
    assert digest["ok"] is True and digest["result"]["message_count"] == 1 and digest["result"]["last_seq"] == 1
    assert digest["result"]["digest"].startswith("sha256:") and len(digest["result"]["digest"]) == 71
    missing = _run_cli(base + ["init", "--spec", str(tmp_path / "missing.yaml")])
    assert missing["ok"] is False and missing["error"]["code"] == "file_not_found"
