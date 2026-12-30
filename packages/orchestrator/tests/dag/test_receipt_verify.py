import json, os, sqlite3, subprocess, sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "src"
sys.path.insert(0, str(SRC))

from dag_ctl import db, intents  # noqa: E402


def run_cli(state_dir, *args):
    env = {**os.environ, "PYTHONPATH": str(SRC)}
    proc = subprocess.run([sys.executable, "-m", "dag_ctl", "--state-dir", str(state_dir), "--json", *args], capture_output=True, text=True, env=env)
    return proc.returncode, (json.loads(proc.stdout) if proc.stdout.strip() else None)


def ok(state_dir, *args):
    code, payload = run_cli(state_dir, *args)
    assert code == 0 and payload and payload["ok"] is True, payload
    return payload["result"]


def err(state_dir, *args):
    code, payload = run_cli(state_dir, *args)
    assert code != 0 and payload and payload["ok"] is False, payload
    return payload["error"]


@pytest.fixture()
def state(tmp_path):
    state_dir = tmp_path / "state"
    assert db.migrate(state_dir)["schema_version"] == 5
    with db.session(state_dir) as conn:
        for index in range(1, 4):
            intents.append_receipt(conn, "root-a", f"a-{index}", {"event": "test", "n": index})
        for index in range(1, 3):
            intents.append_receipt(conn, "root-b", f"b-{index}", {"event": "test", "n": index})
    return state_dir


def test_verify_receipt_chain_reports_head_and_counts(state):
    result = ok(state, "receipt", "verify", "--root", "root-a")
    assert result["verified"] is True and result["receipts"] == 3 and result["root_dag_id"] == "root-a"
    assert result["head_sha256"] == ok(state, "receipt", "verify", "--root", "root-a")["head_sha256"]
    everything = ok(state, "receipt", "verify")
    assert everything["verified"] is True and everything["receipts"] == 5 and [r["root_dag_id"] for r in everything["roots"]] == ["root-a", "root-b"]
    empty = ok(state, "receipt", "verify", "--root", "root-missing")
    assert empty == {"root_dag_id": "root-missing", "receipts": 0, "head_sha256": None, "verified": True}


def test_verify_receipt_chain_detects_rewritten_body_and_link_and_gap(state):
    conn = sqlite3.connect(str(state / "db"))
    conn.execute("DROP TRIGGER receipt_log_no_update")
    conn.execute("UPDATE receipt_log SET body_json=? WHERE root_dag_id='root-a' AND seq=2", (json.dumps({"schema": "dirgha.receipt/v1", "root_dag_id": "root-a", "event_id": "a-2", "body": {"event": "rewritten"}}),))
    conn.execute("UPDATE receipt_log SET prev_sha256=? WHERE root_dag_id='root-b' AND seq=2", ("sha256:" + "0" * 64,))
    conn.commit()
    conn.close()
    broken = err(state, "receipt", "verify", "--root", "root-a")
    assert broken["code"] == "receipt_chain_invalid" and broken["details"]["broken"][0]["seq"] == 2 and broken["details"]["broken"][0]["reason"] == "body_digest_mismatch"
    broke_link = err(state, "receipt", "verify", "--root", "root-b")
    assert broke_link["code"] == "receipt_chain_invalid" and [b["reason"] for b in broke_link["details"]["broken"]] == ["prev_link_mismatch"]

    with db.session(state) as conn:
        for index in range(1, 4):
            intents.append_receipt(conn, "root-c", f"c-{index}", {"event": "test", "n": index})
    conn = sqlite3.connect(str(state / "db"))
    conn.execute("DROP TRIGGER receipt_log_no_delete")
    conn.execute("DELETE FROM receipt_log WHERE root_dag_id='root-c' AND seq=2")
    conn.commit()
    conn.close()
    gap = err(state, "receipt", "verify", "--root", "root-c")
    assert gap["code"] == "receipt_chain_invalid" and any(b["reason"] == "seq_gap" for b in gap["details"]["broken"])
