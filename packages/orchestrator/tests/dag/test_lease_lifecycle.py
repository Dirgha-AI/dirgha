import json, os, sqlite3, subprocess, sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "src"
sys.path.insert(0, str(SRC))

REPO = "00000000-0000-4000-8000-000000000001"
IMAGE = "a" * 64
POLICY = {
    "schema": "dirgha.sandbox-policy/v1", "policy_version": "test-1", "image_sha256": IMAGE,
    "rootfs": {"read_only": True, "source": "pinned-image"},
    "mounts": [{"type": "cow", "target": "/work/arniko", "writable": True}],
    "credentials": {"host_credentials": "stripped", "docker_socket": False, "env": [], "private_did": "ephemeral"},
    "network": {"egress": "deny", "allowlist": []},
}


def node_doc(node_id="lease.node", path="lease/scope/"):
    return {
        "id": node_id, "title": "lease lifecycle", "kind": "build", "inputs": {}, "outputs": {}, "depends_on": [],
        "lease_scope_paths": [{"repo_id": REPO, "path": path}], "owner_kind": "crew", "priority": "P1", "wave": "A",
        "state": "queued", "expected_outputs": ["diff"],
        "execution": {"image_sha256": IMAGE, "argv": ["run"], "egress_allowlist": []},
    }


def run_cli(state_dir, *args):
    args = list(args)
    env = {**os.environ, "PYTHONPATH": str(SRC), "DAG_FIXTURE_PROBES": "1"}
    if args and args[0] == "claim":
        if "--box" not in args: args += ["--box", "testbox"]
        if "--policy" not in args: args += ["--policy", str(Path(state_dir) / "policy.json")]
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


def add(state_dir, tmp_path, doc):
    file = tmp_path / f"{doc['id']}.json"
    file.write_text(json.dumps(doc), encoding="utf-8")
    return run_cli(state_dir, "node", "add", "--file", str(file))


def rows(state_dir, sql, params=()):
    conn = sqlite3.connect(str(state_dir / "db"))
    conn.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()


@pytest.fixture()
def state(tmp_path):
    state_dir = tmp_path / "state"
    assert ok(state_dir, "db", "init")["schema_version"] >= 5
    (state_dir / "policy.json").write_text(json.dumps(POLICY), encoding="utf-8")
    assert ok(state_dir, "host", "preflight", "--box", "testbox", "--path", str(tmp_path), "--probe-free-bytes", str(16 * 1024 ** 3))["participating"] is True
    return state_dir


def test_lease_renew_heartbeats_extends_and_rejects_stale_fence_and_expiry(state, tmp_path):
    assert add(state, tmp_path, node_doc())[0] == 0
    lease = ok(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "lease.node", "--ttl-s", "60")
    renewed = ok(state, "lease", "renew", "--lease", lease["lease_id"], "--fence-token", str(lease["fence_token"]), "--ttl-s", "120")
    assert renewed["lease_id"] == lease["lease_id"] and renewed["fence_token"] == lease["fence_token"] and renewed["ttl_s"] == 120
    stored = rows(state, "SELECT status, ttl_s, heartbeat_at_ms, expires_at_ms FROM leases WHERE lease_id=?", (lease["lease_id"],))[0]
    assert stored["status"] == "active" and stored["ttl_s"] == 120 and stored["expires_at_ms"] == renewed["expires_at_ms"]
    assert stored["heartbeat_at_ms"] >= lease["acquired_at_ms"] and renewed["expires_at_ms"] > lease["expires_at_ms"]
    assert [e["event_type"] for e in ok(state, "node", "show", "lease.node")["events"]] == ["imported", "leased", "lease_renewed"]
    assert err(state, "lease", "renew", "--lease", lease["lease_id"], "--fence-token", "999")["code"] == "stale_fence"
    assert err(state, "lease", "renew", "--lease", lease["lease_id"], "--fence-token", str(lease["fence_token"]), "--ttl-s", "0")["code"] == "invalid_ttl"
    assert err(state, "lease", "renew", "--lease", "lease-missing", "--fence-token", "1")["code"] == "lease_not_found"
    conn = sqlite3.connect(str(state / "db"))
    conn.execute("UPDATE leases SET acquired_at_ms=0, heartbeat_at_ms=0, expires_at_ms=1 WHERE lease_id=?", (lease["lease_id"],))
    conn.commit()
    conn.close()
    assert err(state, "lease", "renew", "--lease", lease["lease_id"], "--fence-token", str(lease["fence_token"]))["code"] == "lease_expired"


def test_lease_release_destroys_sandbox_advances_node_and_requires_current_fence(state, tmp_path):
    assert add(state, tmp_path, node_doc())[0] == 0
    lease = ok(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "lease.node", "--ttl-s", "60")
    assert [e["event_type"] for e in ok(state, "sandbox", "show", "--lease", lease["lease_id"])["events"]] == ["provisioned"]
    assert err(state, "lease", "release", "--lease", lease["lease_id"], "--fence-token", "999")["code"] == "stale_fence"
    released = ok(state, "lease", "release", "--lease", lease["lease_id"], "--fence-token", str(lease["fence_token"]))
    assert released["node_state"] == "review" and released["sandbox_destroyed"] == lease["sandbox"]["sandbox_id"]
    stored = rows(state, "SELECT status, sandbox_state FROM leases WHERE lease_id=?", (lease["lease_id"],))[0]
    assert stored == {"status": "released", "sandbox_state": "destroyed"}
    shown = ok(state, "sandbox", "show", "--lease", lease["lease_id"])
    assert [e["event_type"] for e in shown["events"]] == ["provisioned", "destroyed"] and shown["events"][-1]["detail"]["reason"] == "lease_released"
    assert ok(state, "node", "show", "lease.node")["node"]["state"] == "review"
    assert err(state, "lease", "release", "--lease", lease["lease_id"], "--fence-token", str(lease["fence_token"]))["code"] == "stale_fence"
    assert err(state, "claim", "--owner-kind", "crew", "--worker", "w2", "--node", "lease.node")["code"] == "node_not_queued"


def test_lease_release_to_queued_allows_reclaim_under_a_new_fence(state, tmp_path):
    assert add(state, tmp_path, node_doc())[0] == 0
    first = ok(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "lease.node")
    released = ok(state, "lease", "release", "--lease", first["lease_id"], "--fence-token", str(first["fence_token"]), "--state", "queued")
    assert released["node_state"] == "queued" and ok(state, "node", "show", "lease.node")["node"]["state"] == "queued"
    second = ok(state, "claim", "--owner-kind", "crew", "--worker", "w2", "--node", "lease.node")
    assert second["fence_token"] == first["fence_token"] + 1 and second["lease_id"] != first["lease_id"] and second["owner"] == "crew:w2"
    assert rows(state, "SELECT COUNT(*) n FROM leases WHERE node_id='lease.node' AND status='active'")[0]["n"] == 1

def test_lease_release_to_failed_is_terminal(state, tmp_path):
    assert add(state, tmp_path, node_doc())[0] == 0
    lease = ok(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "lease.node", "--ttl-s", "60")
    released = ok(state, "lease", "release", "--lease", lease["lease_id"], "--fence-token", str(lease["fence_token"]), "--state", "failed")
    assert released["node_state"] == "failed" and ok(state, "node", "show", "lease.node")["node"]["state"] == "failed"
    assert err(state, "claim", "--owner-kind", "crew", "--worker", "w2", "--node", "lease.node")["code"] == "node_not_queued"

def test_remote_preflight_records_the_box_path_without_local_stat(state):
    remote = ok(state, "host", "preflight", "--box", "remote-box", "--path", "/mnt/remote-only/data", "--free-bytes", str(16 * 1024 ** 3))
    assert remote["participating"] is True and remote["source"] == "statvfs" and remote["filesystem"] == "/mnt/remote-only/data"
    assert remote["device"] == "remote"
    row = rows(state, "SELECT filesystem, free_bytes, source FROM host_preflights WHERE preflight_id=?", (remote["preflight_id"],))[0]
    assert row == {"filesystem": "/mnt/remote-only/data", "free_bytes": 16 * 1024 ** 3, "source": "statvfs"}
    below = ok(state, "host", "preflight", "--box", "remote-box", "--path", "/mnt/remote-only/data", "--free-bytes", str(1024))
    assert below["participating"] is False

def test_node_fail_is_terminal_without_a_lease(state, tmp_path):
    assert add(state, tmp_path, node_doc("fail.node"))[0] == 0
    failed = ok(state, "node", "fail", "fail.node", "--reason", "host_unreachable")
    assert failed == {"node_id": "fail.node", "state": "failed", "reason": "host_unreachable"}
    shown = ok(state, "node", "show", "fail.node")
    assert shown["node"]["state"] == "failed" and shown["failure_reason"] == "host_unreachable"
    assert [e["event_type"] for e in shown["events"]] == ["imported", "failed"]
    assert err(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "fail.node")["code"] == "node_not_queued"
    assert err(state, "node", "fail", "fail.node")["code"] == "node_not_queued"
    assert err(state, "node", "fail", "missing.node")["code"] == "node_not_found"
