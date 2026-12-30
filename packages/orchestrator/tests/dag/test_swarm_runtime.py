import json
import time
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from dag_ctl import cli, db, swarm_receipts, swarm_runtime
from dag_ctl.db import session


def roles(checker_max_sends=5):
    return {
        "maker": {"can_send_to": ["checker", "lead"], "max_sends": 20, "max_recipients": 2, "max_chars": 2000, "max_reads": 50},
        "checker": {"can_send_to": ["lead"], "max_sends": checker_max_sends, "max_recipients": 1, "max_chars": 2000, "max_reads": 50},
        "lead": {"can_send_to": ["*"], "max_sends": 50, "max_recipients": 8, "max_chars": 4000, "max_reads": 200},
    }


def make_spec(root, nodes, *, checker_max_sends=5, budget=None, fast_cap=2):
    doc = {
        "schema": "dirgha.swarm/v1", "id": root, "root_dag_id": root, "adapter": "shared-host",
        "budget": {"max_tokens": 100000, "max_cost_usd": 0, "max_calls": 20, "max_messages": 100, "max_in_flight": 4},
        "comms": {"default": "deny", "roles": roles(checker_max_sends)},
        "routes": {
            "models": {
                "local-fast": {"provider": "local", "model": "local-echo", "cost_per_1k_tokens_usd": 0, "max_in_flight": fast_cap, "replicas": 2},
                "local-review": {"provider": "local", "model": "local-review", "cost_per_1k_tokens_usd": 0, "max_in_flight": 1, "replicas": 1},
            },
            "role_routes": {"maker": ["local-fast"], "checker": ["local-review"], "lead": ["local-fast"]},
            "allowed_models": {"maker": ["local-echo"], "checker": ["local-review"], "lead": ["local-echo"]},
        },
        "nodes": nodes,
    }
    if budget:
        doc["budget"].update(budget)
    return doc


def node(nid, *, role="maker", deps=(), scope=None, action=None, notify=None, max_attempts=3):
    n = {
        "id": nid, "title": nid, "role": role, "depends_on": list(deps), "scope": scope or [f"out/{nid}.txt"],
        "action": action, "expected_calls": 1, "expected_tokens": 0,
        "stop_rules": {"max_attempts": max_attempts, "max_review_rounds": 1},
    }
    if notify is not None:
        n["notify"] = notify
    return n


def write_spec(tmp_path, root, nodes, name=None, **kw):
    path = tmp_path / f"{name or root}.yaml"
    path.write_text(yaml.safe_dump(make_spec(root, nodes, **kw), sort_keys=False), encoding="utf-8")
    return path


def attempt_receipts(state, root):
    with session(state) as conn:
        rows = conn.execute("SELECT body_json FROM receipt_log WHERE root_dag_id=? ORDER BY seq", (root,)).fetchall()
    out = []
    for row in rows:
        body = json.loads(row["body_json"])["body"]
        if body.get("event") == "swarm_attempt_completed":
            out.append(body)
    return out


EXEC_CHECK = [
    "python3", "-c",
    "import pathlib,sys; sys.exit(0 if pathlib.Path('out/n01.txt').read_text() == 'hello\\n' else 1)",
]


def test_run_swarm_two_workers_completes_and_export_verifies(tmp_path):
    root = "root-runtime"
    nodes = [
        node("n01", action={"kind": "write", "path": "out/n01.txt", "content": "hello\n"}),
        node("n02", deps=["n01"], scope=["out/n02.txt"], action={"kind": "exec", "argv": EXEC_CHECK, "timeout_s": 10}),
        node("n03", role="checker", deps=["n02"], scope=["out/n03.txt"],
             action={"kind": "write", "path": "out/n03.txt", "content": "checked\n"},
             notify={"to": "lead", "body": "n03 done"}),
        node("n04", role="lead", deps=["n03"], scope=["out/n04.txt"], action={"kind": "sleep", "seconds": 0.01}),
    ]
    spec_path = write_spec(tmp_path, root, nodes)
    state = tmp_path / "state"
    workdir = tmp_path / "work"
    result = swarm_runtime.run_swarm(state, spec_path, workers=2, workdir=workdir, timeout_s=30)
    assert result["state"] == "completed"
    assert result["nodes"]["done"] == 4 and result["nodes"]["total"] == 4
    assert result["workers"] == 2 and result["reassigned"] == [] and result["orphans"] == []
    assert result["root_dag_id"] == root and result["run_id"].startswith("run-")
    assert result["receipt_count"] > 0
    assert any((workdir / "workers" / w / "out" / "n01.txt").exists() for w in ("w1", "w2"))
    receipts = attempt_receipts(state, root)
    assert len(receipts) == 4
    by_node = {body["node_id"]: body for body in receipts}
    assert all(body["outcome"] == "succeeded" for body in receipts)
    assert by_node["n01"]["route"] == "local-fast" and isinstance(by_node["n01"]["replica"], int)
    assert by_node["n03"]["route"] == "local-review" and by_node["n03"]["replica"] == 0
    assert by_node["n01"]["edits"][0]["path"] == "out/n01.txt"
    with session(state) as conn:
        manifest = swarm_receipts.export_bundle(conn, root, tmp_path / "export")
        verified = swarm_receipts.verify_export(tmp_path / "export")
    assert verified["verified"] is True
    assert verified["receipt_count"] == manifest["receipt_count"] and verified["message_count"] == 1


def test_gate_denied_write_fails_node_with_edit_denied(tmp_path):
    root = "root-gate-deny"
    nodes = [node("n01", scope=["**/*"], max_attempts=1,
                  action={"kind": "write", "path": ".git/config", "content": "nope\n"})]
    spec_path = write_spec(tmp_path, root, nodes)
    state = tmp_path / "state"
    result = swarm_runtime.run_swarm(state, spec_path, adapter="local", workdir=tmp_path / "work", timeout_s=30)
    assert result["state"] == "failed" and result["nodes"]["failed"] == 1 and result["workers"] == 1
    receipts = attempt_receipts(state, root)
    assert len(receipts) == 1
    body = receipts[0]
    assert body["outcome"] == "failed" and body["detail"] == {"error": "edit_denied", "reason": "denied_path"}
    assert body["gate"]["error"] == "edit_denied" and body["gate"]["decision"] == "deny"
    assert not (tmp_path / "work" / "workers" / "w1" / ".git" / "config").exists()


def test_notify_over_send_budget_fails_node(tmp_path):
    root = "root-send-budget"
    nodes = [node("n01", role="checker", max_attempts=1, action={"kind": "sleep", "seconds": 0.01},
                  notify={"to": "lead", "body": "over budget"})]
    spec_path = write_spec(tmp_path, root, nodes, checker_max_sends=0)
    state = tmp_path / "state"
    result = swarm_runtime.run_swarm(state, spec_path, adapter="local", workdir=tmp_path / "work", timeout_s=30)
    assert result["state"] == "failed" and result["nodes"]["failed"] == 1
    receipts = attempt_receipts(state, root)
    assert len(receipts) == 1 and receipts[0]["detail"] == {"error": "send_budget_exceeded"}
    with session(state) as conn:
        assert conn.execute("SELECT COUNT(*) FROM swarm_messages WHERE root_dag_id=?", (root,)).fetchone()[0] == 0


def test_route_cap_one_still_completes_all_nodes(tmp_path):
    root = "root-route-cap"
    nodes = [
        node("n01", action={"kind": "write", "path": "out/n01.txt", "content": "a\n"}),
        node("n02", action={"kind": "write", "path": "out/n02.txt", "content": "b\n"}),
        node("n03", action={"kind": "write", "path": "out/n03.txt", "content": "c\n"}),
    ]
    spec_path = write_spec(tmp_path, root, nodes, fast_cap=1, budget={"max_in_flight": 1})
    state = tmp_path / "state"
    result = swarm_runtime.run_swarm(state, spec_path, workers=2, workdir=tmp_path / "work", timeout_s=30)
    assert result["state"] == "completed" and result["nodes"]["done"] == 3
    with session(state) as conn:
        active = conn.execute("SELECT COUNT(*) FROM swarm_route_slots WHERE root_dag_id=? AND status='active'", (root,)).fetchone()[0]
    assert active == 0


def test_adapter_local_defaults_to_one_worker(tmp_path):
    root = "root-local"
    nodes = [node("n01", action={"kind": "sleep", "seconds": 0.01})]
    spec_path = write_spec(tmp_path, root, nodes)
    state = tmp_path / "state"
    result = swarm_runtime.run_swarm(state, spec_path, adapter="local", workdir=tmp_path / "work", timeout_s=30)
    assert result["workers"] == 1 and result["state"] == "completed" and result["nodes"]["done"] == 1


def test_cli_swarm_run_smoke(tmp_path, capsys):
    root = "root-cli"
    nodes = [node("n01", action={"kind": "write", "path": "out/n01.txt", "content": "cli\n"})]
    spec_path = write_spec(tmp_path, root, nodes)
    state = tmp_path / "state"
    workdir = tmp_path / "work"
    rc = cli.main(["--state-dir", str(state), "--json", "swarm", "run", str(spec_path),
                   "--adapter", "local", "--workdir", str(workdir), "--timeout-s", "30"])
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["result"]["state"] == "completed" and payload["result"]["nodes"]["done"] == 1


def test_lease_heartbeat_keeps_long_action_alive(tmp_path):
    root = "root-heartbeat"
    nodes = [node("n01", action={"kind": "sleep", "seconds": 1.5}, max_attempts=3)]
    spec_path = write_spec(tmp_path, root, nodes)
    state = tmp_path / "state"
    result = swarm_runtime.run_swarm(state, spec_path, adapter="local", workdir=tmp_path / "work", ttl_s=1, timeout_s=30)
    assert result["state"] == "completed" and result["nodes"]["done"] == 1
    assert result["reassigned"] == [] and result["orphans"] == []
    receipts = attempt_receipts(state, root)
    assert len(receipts) == 1 and receipts[0]["outcome"] == "succeeded"


def test_exec_heartbeat_keeps_long_action_alive(tmp_path):
    root = "root-exec-heartbeat"
    action = {"kind": "exec", "argv": ["python3", "-c", "import time; time.sleep(1.5)"], "timeout_s": 20}
    spec_path = write_spec(tmp_path, root, [node("n01", action=action, max_attempts=2)])
    state = tmp_path / "state"
    result = swarm_runtime.run_swarm(state, spec_path, adapter="local", workdir=tmp_path / "work", ttl_s=1, timeout_s=30)
    assert result["state"] == "completed" and result["nodes"]["done"] == 1
    receipts = attempt_receipts(state, root)
    assert len(receipts) == 1 and receipts[0]["outcome"] == "succeeded"


def test_route_cap_contention_waits_instead_of_burning_attempts(tmp_path):
    root = "root-route-wait"
    nodes = [
        node("n01", action={"kind": "sleep", "seconds": 1.0}, max_attempts=2),
        node("n02", action={"kind": "sleep", "seconds": 1.0}, max_attempts=2),
    ]
    spec_path = write_spec(tmp_path, root, nodes, fast_cap=1)
    state = tmp_path / "state"
    result = swarm_runtime.run_swarm(state, spec_path, workers=2, workdir=tmp_path / "work", timeout_s=30)
    assert result["state"] == "completed" and result["nodes"]["done"] == 2
    receipts = attempt_receipts(state, root)
    assert len(receipts) == 2 and all(r["outcome"] == "succeeded" for r in receipts)
    assert all(r["route"] == "local-fast" and r["replica"] in (0, 1) for r in receipts)


def test_all_workers_exited_ends_run_promptly(tmp_path, monkeypatch):
    root = "root-dead-workers"
    nodes = [node("n01", action={"kind": "sleep", "seconds": 5})]
    spec_path = write_spec(tmp_path, root, nodes)

    class DeadProcess:
        def __init__(self, *args, **kwargs):
            self.returncode = 0

        def poll(self):
            return 0

        def terminate(self):
            pass

        def kill(self):
            pass

        def wait(self, timeout=None):
            return 0

    monkeypatch.setattr(swarm_runtime.subprocess, "Popen", DeadProcess)
    state = tmp_path / "state"
    started = time.monotonic()
    result = swarm_runtime.run_swarm(state, spec_path, workers=1, workdir=tmp_path / "work", timeout_s=30)
    assert time.monotonic() - started < 10
    assert result["state"] == "failed" and "timed_out" not in result
    assert result["nodes"]["done"] == 0
