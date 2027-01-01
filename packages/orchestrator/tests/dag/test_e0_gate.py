"""Mandatory E0 proving gate: nine identity-bound expected-result gates.

Each gate exercises the dag_ctl control plane against a fresh SQLite state
directory. A red result on any gate is a HOLD, never a waiver.
"""
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "src"
sys.path.insert(0, str(SRC))

from dag_ctl import db, e0, e0_gate, imports  # noqa: E402
from dag_ctl.db import DagError  # noqa: E402

REPO = "00000000-0000-4000-8000-000000000001"
BRIEF = "sha256:b3b8aaf97dbe50feb517554592ef51f3ea99125bf22da9eb092a73ac20dc046f"
IMAGE = "a" * 64


def node_doc(node_id, path="arniko/parity/errors/", **overrides):
    doc = {
        "id": node_id, "title": f"E0 gate fixture {node_id}", "kind": "build",
        "inputs": {"brief": BRIEF}, "outputs": {}, "depends_on": [],
        "lease_scope_paths": [{"repo_id": REPO, "path": path}], "owner_kind": "crew",
        "priority": "P1", "wave": "A", "state": "queued",
        "expected_outputs": ["diff"],
        "execution": {"image_sha256": IMAGE, "argv": ["e0-gate", node_id], "egress_allowlist": []},
    }
    doc.update(overrides)
    return doc


def make_state(tmp_path, name):
    state_dir = tmp_path / name / "state"
    db.migrate(str(state_dir))
    return state_dir


def test_gate_01_duplicate_claim_rejection(tmp_path):
    result = e0_gate.gate_1_duplicate_claim(make_state(tmp_path, "g1"), tmp_path)
    assert result["gate"] == "duplicate_claim_rejection" and result["passed"] is True


def test_gate_02_stale_epoch_rejection(tmp_path):
    result = e0_gate.gate_2_stale_epoch(make_state(tmp_path, "g2"), tmp_path)
    assert result["gate"] == "stale_epoch_rejection" and result["passed"] is True


def test_gate_03_no_lease_tool_denial(tmp_path):
    result = e0_gate.gate_3_no_lease_tool_denial(make_state(tmp_path, "g3"), tmp_path)
    assert result["gate"] == "no_lease_tool_denial" and result["passed"] is True


def test_gate_04_independent_checker_abstain_fail_closed(tmp_path):
    result = e0_gate.gate_4_checker_abstain(make_state(tmp_path, "g4"), tmp_path)
    assert result["gate"] == "independent_checker_abstain_fail_closed" and result["passed"] is True


def test_gate_05_disk_floor_exact_boundary(tmp_path):
    assert e0.FLOOR_BYTES == 10 * 1024 ** 3
    with pytest.raises(DagError) as exc:
        e0.disk_preflight(e0.FLOOR_BYTES - 1)
    assert exc.value.code == "disk_below_floor"
    assert e0.disk_preflight(e0.FLOOR_BYTES)["passed"] is True
    result = e0_gate.gate_5_disk_floor(make_state(tmp_path, "g5"), tmp_path)
    assert result["gate"] == "disk_10gib_floor" and result["passed"] is True


def test_gate_06_multi_pool_checker_exercise(tmp_path):
    result = e0_gate.gate_6_multi_pool_checker(make_state(tmp_path, "g6"), tmp_path)
    assert result["gate"] == "multi_pool_checker_exercise" and result["passed"] is True


def test_gate_07_disjoint_car_ff_and_red_rollback(tmp_path):
    result = e0_gate.gate_7_merge_car(make_state(tmp_path, "g7"), tmp_path)
    assert result["gate"] == "disjoint_car_ff_and_red_rollback" and result["passed"] is True


def test_gate_08_outbox_timer_receipt_restart_replay(tmp_path):
    result = e0_gate.gate_8_restart_replay(make_state(tmp_path, "g8"), tmp_path)
    assert result["gate"] == "outbox_timer_receipt_restart_replay" and result["passed"] is True


def test_gate_09_fenced_sweeper_and_owner_file_locks(tmp_path):
    result = e0_gate.gate_9_sweeper_and_owner_locks(make_state(tmp_path, "g9"), tmp_path)
    assert result["gate"] == "fenced_sweeper_and_owner_file_locks" and result["passed"] is True


def test_e0_gate_runs_all_nine_and_records_identity_bound_evidence(tmp_path):
    state_dir = make_state(tmp_path, "all")
    run = e0_gate.run_all(str(state_dir), tmp_path / "workspace")
    assert run["passed"] is True and run["gate_count"] == 9
    assert [g["gate"] for g in run["gates"]] == [
        "duplicate_claim_rejection",
        "stale_epoch_rejection",
        "no_lease_tool_denial",
        "independent_checker_abstain_fail_closed",
        "disk_10gib_floor",
        "multi_pool_checker_exercise",
        "disjoint_car_ff_and_red_rollback",
        "outbox_timer_receipt_restart_replay",
        "fenced_sweeper_and_owner_file_locks",
    ]
    assert all(g["passed"] is True and g["assertions"] for g in run["gates"])
    conn = db.open_db(state_dir)
    try:
        chain = e0.verify_receipt_chain(conn)
        assert chain["valid"] is True and chain["head_seq"] == 9
        events = [r["event"] for r in conn.execute("SELECT event FROM receipt_ledger ORDER BY chain_seq")]
        assert events == ["e0.gate.passed"] * 9
    finally:
        conn.close()


def test_e0_gate_cli_run_is_runnable(tmp_path):
    state_dir = make_state(tmp_path, "cli")
    env = {**os.environ, "PYTHONPATH": str(SRC)}
    proc = subprocess.run(
        [sys.executable, "-m", "dag_ctl", "--state-dir", str(state_dir), "--json",
         "e0", "run", "--workspace", str(tmp_path / "cli-workspace")],
        capture_output=True, text=True, env=env,
    )
    assert proc.returncode == 0, proc.stderr or proc.stdout
    payload = json.loads(proc.stdout)
    assert payload["ok"] is True and payload["result"]["passed"] is True
    assert payload["result"]["gate_count"] == 9
    evidence = tmp_path / "cli-workspace" / "e0-evidence.json"
    assert evidence.is_file()
    saved = json.loads(evidence.read_text(encoding="utf-8"))
    assert saved["passed"] is True and len(saved["gates"]) == 9
