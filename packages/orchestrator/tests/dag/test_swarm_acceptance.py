import json
import os
import signal
import subprocess
import sys
import time
from pathlib import Path

import pytest
import yaml

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "src"
sys.path.insert(0, str(SRC))
from dag_ctl import cli, db, swarm_messages, swarm_receipts, swarm_routes, swarm_runtime, swarm_spec, swarm_store
from dag_ctl.db import DagError, session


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


def node(nid, *, role="maker", deps=(), scope=None, action=None, notify=None, max_attempts=3, expected_tokens=0):
    n = {
        "id": nid, "title": nid, "role": role, "depends_on": list(deps), "scope": scope or [f"out/{nid}.txt"],
        "action": action, "expected_calls": 1, "expected_tokens": expected_tokens,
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


def receipt_count(state, root):
    with session(state) as conn:
        return conn.execute("SELECT COUNT(*) FROM receipt_log WHERE root_dag_id=?", (root,)).fetchone()[0]


def poll(fn, timeout_s, interval=0.05):
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        value = fn()
        if value:
            return value
        time.sleep(interval)
    return None


def worker_env():
    env = os.environ.copy()
    env["PYTHONPATH"] = str(SRC) + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    return env


def spawn_worker(state, root, worker, workdir, ttl_s, idle_exit_s):
    workdir.mkdir(parents=True, exist_ok=True)
    return subprocess.Popen(
        [sys.executable, "-m", "dag_ctl", "--state-dir", str(state), "--json", "swarm", "worker",
         "--root", root, "--worker", worker, "--workdir", str(workdir),
         "--ttl-s", str(ttl_s), "--idle-exit-s", str(idle_exit_s)],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=worker_env(),
    )


def stop_worker(proc):
    if proc is None or proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.wait(timeout=3)


def setup_run(state, root, nodes, **kw):
    db.migrate(state)
    spec = swarm_spec.validate_spec(make_spec(root, nodes, **kw))
    with session(state) as conn:
        run = swarm_store.create_run(conn, spec)
        swarm_messages.register_from_spec(conn, root, spec["comms"])
        swarm_routes.register_from_spec(conn, root, spec["routes"])
    return spec, run


def active_lease(state, root, node_id):
    with session(state) as conn:
        row = conn.execute(
            "SELECT * FROM swarm_leases WHERE root_dag_id=? AND node_id=? AND status='active' ORDER BY acquired_at_ms DESC LIMIT 1",
            (root, node_id),
        ).fetchone()
        return dict(row) if row else None


def node_row(state, root, node_id):
    with session(state) as conn:
        row = conn.execute("SELECT * FROM swarm_nodes WHERE root_dag_id=? AND node_id=?", (root, node_id)).fetchone()
        return dict(row) if row else None


def test_twenty_node_dag_on_one_host_completes_and_export_verifies(tmp_path):
    root = "root-twenty"
    nodes = []
    for i in range(1, 11):
        nid = f"n{i:02d}"
        nodes.append(node(nid, action={"kind": "write", "path": f"out/{nid}.txt", "content": f"{nid}\n"}))
    for i in range(1, 11):
        nid = f"n{i + 10:02d}"
        dep = f"n{i:02d}"
        notify = {"to": "lead", "body": f"{nid} done"} if i <= 3 else None
        nodes.append(node(nid, role="checker", deps=[dep],
                          action={"kind": "write", "path": f"out/{nid}.txt", "content": f"{nid}\n"},
                          notify=notify))
    spec_path = write_spec(tmp_path, root, nodes, fast_cap=3)
    state = tmp_path / "state"
    workdir = tmp_path / "work"
    result = swarm_runtime.run_swarm(state, spec_path, adapter="shared-host", workers=3, workdir=workdir, timeout_s=90)
    assert result["state"] == "completed"
    assert result["nodes"]["done"] == 20 and result["nodes"]["total"] == 20
    assert result["workers"] == 3
    receipts = attempt_receipts(state, root)
    assert len(receipts) == 20 and {r["node_id"] for r in receipts} == {n["id"] for n in nodes}
    assert all(r["outcome"] == "succeeded" and isinstance(r["route"], str) and isinstance(r["replica"], int) for r in receipts)
    with session(state) as conn:
        manifest = swarm_receipts.export_bundle(conn, root, tmp_path / "export")
        verified = swarm_receipts.verify_export(tmp_path / "export")
    assert verified["verified"] is True
    assert verified["receipt_count"] == manifest["receipt_count"] and verified["receipt_count"] >= 20
    assert verified["message_count"] == 3


def test_two_workers_competing_for_one_path_second_lease_refused(tmp_path):
    root = "root-compete"
    state = tmp_path / "state"
    nodes = [
        node("n01", scope=["out/shared/**"], action={"kind": "write", "path": "out/shared/a.txt", "content": "a\n"}),
        node("n02", scope=["out/shared/**"], action={"kind": "write", "path": "out/shared/b.txt", "content": "b\n"}),
    ]
    setup_run(state, root, nodes)
    with session(state) as conn:
        first = swarm_store.claim_node(conn, root, worker="w1")
        assert first is not None and first["node_id"] == "n01"
        second = swarm_store.claim_node(conn, root, worker="w2")
        assert second is None
        with pytest.raises(DagError) as excinfo:
            swarm_store.claim_node(conn, root, worker="w2", node_id="n02")
        assert excinfo.value.code == "path_conflict"
        active_leases = conn.execute("SELECT COUNT(*) FROM swarm_leases WHERE root_dag_id=? AND status='active'", (root,)).fetchone()[0]
        active_attempts = conn.execute("SELECT COUNT(*) FROM swarm_attempts WHERE root_dag_id=? AND state='running'", (root,)).fetchone()[0]
    assert active_leases == 1 and active_attempts == 1


def test_over_budget_send_rejected_with_no_log_row(tmp_path):
    root = "root-send-budget"
    state = tmp_path / "state"
    db.migrate(state)
    comms = {"default": "deny", "roles": roles(checker_max_sends=1)}
    with session(state) as conn:
        swarm_messages.register_from_spec(conn, root, comms)
        first = swarm_messages.send_message(conn, root, sender="checker", recipient="lead", body="first", comms=comms)
        assert first["sends_used"] == 1
        receipts_before = conn.execute("SELECT COUNT(*) FROM receipt_log WHERE root_dag_id=?", (root,)).fetchone()[0]
        with pytest.raises(DagError) as excinfo:
            swarm_messages.send_message(conn, root, sender="checker", recipient="lead", body="second", comms=comms)
        assert excinfo.value.code == "send_budget_exceeded"
        assert swarm_messages.count_messages(conn, root) == 1
        used = conn.execute("SELECT sends_used FROM swarm_send_budgets WHERE root_dag_id=? AND role='checker'", (root,)).fetchone()[0]
        receipts_after = conn.execute("SELECT COUNT(*) FROM receipt_log WHERE root_dag_id=?", (root,)).fetchone()[0]
    assert used == 1 and receipts_after == receipts_before


def test_kill9_mid_run_reaper_reassigns_then_survivor_finishes_and_orphan_case(tmp_path):
    root = "root-kill"
    state = tmp_path / "state"
    nodes = [
        node("n01", action={"kind": "sleep", "seconds": 3}, max_attempts=3),
        node("n02", action={"kind": "sleep", "seconds": 0.01}, max_attempts=3),
    ]
    setup_run(state, root, nodes)
    proc_a = None
    proc_b = None
    try:
        proc_a = spawn_worker(state, root, "wA", tmp_path / "dirA", ttl_s=1, idle_exit_s=15)
        lease = poll(lambda: (lambda l: l if l and l["worker"] == "wA" and l["node_id"] == "n01" else None)(active_lease(state, root, "n01")), 15)
        assert lease is not None, "wA never leased the slow node"
        os.kill(proc_a.pid, signal.SIGKILL)
        proc_a.wait(timeout=10)
        final_lease = active_lease(state, root, "n01")
        assert final_lease is not None and final_lease["expires_at_ms"] >= lease["expires_at_ms"]
        with session(state) as conn:
            reaped = swarm_store.reap_expired(conn, root, at_ms=final_lease["expires_at_ms"] + 1)
        assert "n01" in reaped["reassigned"] and "n01" not in reaped["orphans"]
        assert node_row(state, root, "n01")["state"] == "queued"
        proc_b = spawn_worker(state, root, "wB", tmp_path / "dirB", ttl_s=5, idle_exit_s=15)
        done = poll(lambda: node_row(state, root, "n01")["state"] == "done", 20)
        assert done, "surviving worker never finished the reassigned node"
        assert node_row(state, root, "n01")["attempts"] == 2
        receipts = attempt_receipts(state, root)
        assert any(r["node_id"] == "n01" and r["outcome"] == "succeeded" and r["worker"] == "wB" for r in receipts)
    finally:
        stop_worker(proc_a)
        stop_worker(proc_b)

    orphan_root = "root-kill-orphan"
    orphan_state = tmp_path / "state-orphan"
    orphan_nodes = [
        node("n01", action={"kind": "sleep", "seconds": 3}, max_attempts=1),
        node("n02", action={"kind": "sleep", "seconds": 0.01}, max_attempts=1),
    ]
    setup_run(orphan_state, orphan_root, orphan_nodes)
    proc_c = None
    try:
        proc_c = spawn_worker(orphan_state, orphan_root, "wA", tmp_path / "dirC", ttl_s=1, idle_exit_s=15)
        lease = poll(lambda: (lambda l: l if l and l["worker"] == "wA" and l["node_id"] == "n01" else None)(active_lease(orphan_state, orphan_root, "n01")), 15)
        assert lease is not None, "wA never leased the slow node"
        os.kill(proc_c.pid, signal.SIGKILL)
        proc_c.wait(timeout=10)
        final_lease = active_lease(orphan_state, orphan_root, "n01")
        assert final_lease is not None and final_lease["expires_at_ms"] >= lease["expires_at_ms"]
        with session(orphan_state) as conn:
            reaped = swarm_store.reap_expired(conn, orphan_root, at_ms=final_lease["expires_at_ms"] + 1)
        assert "n01" in reaped["orphans"] and "n01" not in reaped["reassigned"]
        row = node_row(orphan_state, orphan_root, "n01")
        assert row["state"] == "failed"
        assert row["attempts"] == 1
        assert json.loads(row["result_json"]) == {"failure_reason": "orphaned"}
    finally:
        stop_worker(proc_c)


def test_tampered_export_fails_verify(tmp_path):
    root = "root-tamper"
    nodes = [node("n01", action={"kind": "write", "path": "out/n01.txt", "content": "ok\n"})]
    spec_path = write_spec(tmp_path, root, nodes)
    state = tmp_path / "state"
    result = swarm_runtime.run_swarm(state, spec_path, adapter="local", workers=1, workdir=tmp_path / "work", timeout_s=30)
    assert result["state"] == "completed"
    export_dir = tmp_path / "export"
    with session(state) as conn:
        swarm_receipts.export_bundle(conn, root, export_dir)
    assert swarm_receipts.verify_export(export_dir)["verified"] is True

    receipts_path = export_dir / "receipts.jsonl"
    original = receipts_path.read_bytes()
    tampered = bytearray(original)
    idx = tampered.index(b"swarm_node_leased")
    tampered[idx] ^= 0x01
    receipts_path.write_bytes(bytes(tampered))
    with pytest.raises(DagError) as excinfo:
        swarm_receipts.verify_export(export_dir)
    assert excinfo.value.code == "export_verify_failed"

    receipts_path.write_bytes(original)
    manifest_path = export_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    manifest["receipt_count"] += 1
    manifest_path.write_text(json.dumps(manifest, sort_keys=True, indent=2) + "\n", encoding="utf-8")
    with pytest.raises(DagError) as excinfo:
        swarm_receipts.verify_export(export_dir)
    assert excinfo.value.code == "export_verify_failed"


def test_plan_refuses_budget_overrun_api_and_cli(tmp_path, capsys):
    root = "root-overrun"
    nodes = [node("n01", action={"kind": "sleep", "seconds": 0.01}, expected_tokens=500)]
    spec = make_spec(root, nodes, budget={"max_tokens": 100})
    with pytest.raises(DagError) as excinfo:
        swarm_spec.plan_spec(spec)
    assert excinfo.value.code == "budget_exceeded"
    assert excinfo.value.details["metric"] == "max_tokens"
    assert excinfo.value.details["required"] == 500
    assert excinfo.value.details["budget"] == 100

    spec_path = tmp_path / f"{root}.yaml"
    spec_path.write_text(yaml.safe_dump(spec, sort_keys=False), encoding="utf-8")
    rc = cli.main(["--state-dir", str(tmp_path / "state"), "--json", "swarm", "plan", str(spec_path)])
    payload = json.loads(capsys.readouterr().out)
    assert rc == 1
    assert payload["ok"] is False and payload["error"]["code"] == "budget_exceeded"
    assert payload["error"]["details"]["metric"] == "max_tokens"
