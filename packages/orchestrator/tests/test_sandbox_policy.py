import copy, json, os, sqlite3, subprocess, sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
sys.path.insert(0, str(SRC))

from dag_ctl import db, leases, sandbox  # noqa: E402

REPO = "00000000-0000-4000-8000-000000000001"
BRIEF = "sha256:b3b8aaf97dbe50feb517554592ef51f3ea99125bf22da9eb092a73ac20dc046f"
IMAGE = "a" * 64
TEN_GIB = 10 * 1024 ** 3

POLICY = {
    "schema": "dirgha.sandbox-policy/v1", "policy_version": "test-1", "image_sha256": IMAGE,
    "rootfs": {"read_only": True, "source": "pinned-image"},
    "mounts": [{"type": "cow", "target": "/work/arniko", "writable": True}, {"type": "scratch", "target": "/scratch/tmp", "writable": True}],
    "credentials": {"host_credentials": "stripped", "docker_socket": False, "env": [], "private_did": "ephemeral"},
    "network": {"egress": "deny", "allowlist": []},
}

def node_doc(node_id="sbx.node.v1", path="sbx/work/", **overrides):
    doc = {
        "id": node_id, "title": "Sandbox policy fixture", "kind": "build", "inputs": {"brief": BRIEF},
        "outputs": {}, "depends_on": [], "lease_scope_paths": [{"repo_id": REPO, "path": path}], "owner_kind": "crew",
        "priority": "P1", "wave": "A", "state": "queued", "expected_outputs": ["diff"],
        "execution": {"image_sha256": IMAGE, "argv": ["fixture"], "egress_allowlist": []},
    }
    doc.update(overrides)
    return doc

def run_cli(state_dir, *args, fixture=True):
    env = {**os.environ, "PYTHONPATH": str(SRC)}
    if fixture:
        env["DAG_FIXTURE_PROBES"] = "1"
    else:
        env.pop("DAG_FIXTURE_PROBES", None)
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

def write_json(path, doc):
    path.write_text(json.dumps(doc), encoding="utf-8")
    return str(path)

def add_node(state_dir, tmp_path, doc):
    code, payload = run_cli(state_dir, "node", "add", "--file", write_json(tmp_path / f"{doc['id']}.json", doc))
    assert code == 0 and payload["ok"] is True, payload

def preflight(state_dir, tmp_path, box, free_bytes):
    return ok(state_dir, "host", "preflight", "--box", box, "--path", str(tmp_path), "--probe-free-bytes", str(free_bytes))

def claim(state_dir, policy_file, *args, box="testbox", worker="w1", node="sbx.node.v1"):
    return ok(state_dir, "claim", "--owner-kind", "crew", "--worker", worker, "--node", node, "--box", box, "--policy", str(policy_file), *args)

def claim_err(state_dir, policy_file, *args, box="testbox", worker="w1", node="sbx.node.v1"):
    return err(state_dir, "claim", "--owner-kind", "crew", "--worker", worker, "--node", node, "--box", box, "--policy", str(policy_file), *args)

def rows(state_dir, sql, params=()):
    conn = sqlite3.connect(str(state_dir / "db"))
    try:
        conn.row_factory = sqlite3.Row
        return [dict(r) for r in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()

def execute(state_dir, sql, params=()):
    conn = sqlite3.connect(str(state_dir / "db"))
    try:
        conn.execute(sql, params)
        conn.commit()
    finally:
        conn.close()

@pytest.fixture()
def state(tmp_path):
    state_dir = tmp_path / "state"
    assert ok(state_dir, "db", "init")["schema_version"] == 5
    preflight(state_dir, tmp_path, "testbox", 16 * 1024 ** 3)
    return state_dir

@pytest.fixture()
def policy_file(tmp_path):
    return Path(write_json(tmp_path / "policy.json", POLICY))

def test_policy_validation_denies_invalid_configs(state, tmp_path, policy_file):
    assert ok(state, "sandbox", "validate", "--file", str(policy_file))["policy_sha256"]
    bad = [
        ("rootfs", {"rootfs": {"read_only": False, "source": "pinned-image"}}, "rootfs_not_read_only"),
        ("rootfs-unknown", {"rootfs": {"read_only": True, "writable": True}}, "rootfs_not_read_only"),
        ("mount-host", {"mounts": [{"type": "cow", "target": "/etc/passwd", "writable": True}]}, "mount_policy_invalid"),
        ("mount-root", {"mounts": [{"type": "readonly-base", "target": "/", "writable": False}]}, "mount_policy_invalid"),
        ("mount-docker", {"mounts": [{"type": "cow", "target": "/var/run/docker.sock", "writable": True}]}, "mount_policy_invalid"),
        ("mount-ro-writable", {"mounts": [{"type": "readonly-base", "target": "/base/img", "writable": True}]}, "mount_policy_invalid"),
        ("mount-shared", {"mounts": [{"type": "cow", "target": "/work/x", "writable": True, "shared": True}]}, "mount_policy_invalid"),
        ("mount-escape", {"mounts": [{"type": "cow", "target": "/work/../etc", "writable": True}]}, "mount_policy_invalid"),
        ("cred-host", {"credentials": {"host_credentials": "inherited", "docker_socket": False, "env": []}}, "credential_policy_invalid"),
        ("cred-env", {"credentials": {"host_credentials": "stripped", "docker_socket": False, "env": ["GITHUB_TOKEN"]}}, "credential_policy_invalid"),
        ("cred-docker", {"credentials": {"host_credentials": "stripped", "docker_socket": True, "env": []}}, "credential_policy_invalid"),
        ("cred-did", {"credentials": {"host_credentials": "stripped", "docker_socket": False, "env": [], "private_did": "durable"}}, "credential_policy_invalid"),
        ("net-allow", {"network": {"egress": "allow", "allowlist": []}}, "network_policy_invalid"),
        ("net-allowlist", {"network": {"egress": "deny", "allowlist": ["api.example:443"]}}, "network_policy_invalid"),
        ("net-host", {"network": {"egress": "deny", "allowlist": [], "host_network": True}}, "network_policy_invalid"),
        ("image-zero", {"image_sha256": "0" * 64}, "invalid_image_digest"),
        ("extra", {"extra": True}, "policy_schema"),
    ]
    add_node(state, tmp_path, node_doc())
    for name, patch, expected in bad:
        doc = copy.deepcopy(POLICY)
        doc.update(patch)
        assert err(state, "sandbox", "validate", "--file", write_json(tmp_path / f"{name}.json", doc))["code"] == expected, name
        assert claim_err(state, tmp_path / f"{name}.json")["code"] == expected, name
    assert rows(state, "SELECT COUNT(*) AS n FROM leases")[0]["n"] == 0 and rows(state, "SELECT COUNT(*) AS n FROM sandbox_events")[0]["n"] == 0
    allowed = copy.deepcopy(POLICY)
    allowed["network"] = {"egress": "deny", "allowlist": ["api.example:443"], "proxy": {"controlled": True, "default_deny": True}}
    allowed_file = write_json(tmp_path / "allowed.json", allowed)
    doc = node_doc("sbx.node.v3", path="sbx/work3/", execution={"image_sha256": IMAGE, "argv": ["fixture"], "egress_allowlist": ["api.example:443"]})
    add_node(state, tmp_path, doc)
    assert ok(state, "sandbox", "validate", "--file", allowed_file)["network"]["allowlist"] == ["api.example:443"]
    assert ok(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "sbx.node.v3", "--box", "testbox", "--policy", allowed_file)["sandbox"]["sandbox_state"] == "active"

def test_low_space_fixture_cannot_claim(state, tmp_path, policy_file):
    add_node(state, tmp_path, node_doc())
    low = preflight(state, tmp_path, "lowbox", TEN_GIB - 1)
    assert low["participating"] is False and low["free_bytes"] == TEN_GIB - 1 and low["required_free_bytes"] == TEN_GIB
    error = claim_err(state, policy_file, box="lowbox")
    assert error["code"] == "insufficient_disk"
    assert error["details"]["free_bytes"] == TEN_GIB - 1 and error["details"]["required_free_bytes"] == TEN_GIB
    exact = preflight(state, tmp_path, "exactbox", TEN_GIB)
    assert exact["participating"] is True
    lease = claim(state, policy_file, box="exactbox")
    assert lease["sandbox"]["box_id"] == "exactbox" and lease["sandbox"]["sandbox_state"] == "active"

def test_preflight_required_fresh_and_cannot_lower_floor(state, tmp_path, policy_file):
    add_node(state, tmp_path, node_doc())
    empty = tmp_path / "empty"
    assert ok(empty, "db", "init")["schema_version"] == 5
    add_node(empty, tmp_path, node_doc())
    assert claim_err(empty, policy_file)["code"] == "preflight_required"
    assert err(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "sbx.node.v1", "--box", "testbox")["code"] == "sandbox_policy_required"
    assert err(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "sbx.node.v1", "--policy", str(policy_file))["code"] == "preflight_required"
    assert err(state, "host", "preflight", "--box", "testbox", "--path", str(tmp_path), "--require-free-bytes", str(TEN_GIB - 1))["code"] == "invalid_floor"
    assert err(state, "host", "preflight", "--box", "Bad Box", "--path", str(tmp_path))["code"] == "invalid_box_id"
    assert err(state, "host", "preflight", "--box", "testbox", "--path", str(tmp_path / "missing"))["code"] == "filesystem_not_found"
    old = preflight(state, tmp_path, "oldbox", 16 * 1024 ** 3)
    execute(state, "UPDATE host_preflights SET measured_at_ms=1, expires_at_ms=2 WHERE preflight_id=?", (old["preflight_id"],))
    assert claim_err(state, policy_file, box="oldbox")["code"] == "preflight_required"
    expired = err(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "sbx.node.v1", "--box", "oldbox", "--policy", str(policy_file), "--preflight", old["preflight_id"])
    assert expired["code"] == "preflight_expired"
    other = preflight(state, tmp_path, "otherbox", 16 * 1024 ** 3)
    mismatch = err(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "sbx.node.v1", "--box", "testbox", "--policy", str(policy_file), "--preflight", other["preflight_id"])
    assert mismatch["code"] == "preflight_mismatch"
    missing = err(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "sbx.node.v1", "--box", "testbox", "--policy", str(policy_file), "--preflight", "pf-missing")
    assert missing["code"] == "preflight_not_found"

def test_fixture_probe_requires_explicit_test_mode(state, tmp_path, policy_file):
    add_node(state, tmp_path, node_doc())
    code, payload = run_cli(state, "host", "preflight", "--box", "prodb", "--path", str(tmp_path), "--probe-free-bytes", str(16 * 1024 ** 3), fixture=False)
    assert code != 0 and payload["error"]["code"] == "fixture_probe_disabled"
    code, payload = run_cli(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "sbx.node.v1", "--box", "testbox", "--policy", str(policy_file), fixture=False)
    assert code != 0 and payload["error"]["code"] == "fixture_preflight_rejected"

def test_late_claim_failure_rolls_back_policy_and_stale_destroy(state, tmp_path, policy_file, monkeypatch):
    add_node(state, tmp_path, node_doc())
    first = claim(state, policy_file, worker="w1")
    execute(state, "UPDATE leases SET status='released' WHERE lease_id=?", (first["lease_id"],))
    execute(state, "UPDATE nodes SET state='queued' WHERE id='sbx.node.v1'")
    next_policy = copy.deepcopy(POLICY)
    next_policy["policy_version"] = "test-2"
    next_policy_file = write_json(tmp_path / "policy2.json", next_policy)
    monkeypatch.setenv("DAG_FIXTURE_PROBES", "1")
    conn = db.open_db(state)
    try:
        conn.execute("CREATE TRIGGER block_lease BEFORE UPDATE OF state ON nodes WHEN NEW.state='leased' BEGIN SELECT RAISE(ABORT, 'injected failure'); END")
        with pytest.raises(sqlite3.Error):
            leases.claim(conn, owner_kind="crew", worker_id="w2", node_id="sbx.node.v1", box_id="testbox", policy=sandbox.load_policy(next_policy_file))
    finally:
        conn.close()
    old = ok(state, "sandbox", "show", "--lease", first["lease_id"])
    assert old["sandbox_state"] == "active" and [e["event_type"] for e in old["events"]] == ["provisioned"]
    assert rows(state, "SELECT COUNT(*) AS n FROM leases")[0]["n"] == 1
    assert rows(state, "SELECT COUNT(*) AS n FROM sandbox_policies")[0]["n"] == 1
    assert rows(state, "SELECT COUNT(*) AS n FROM sandbox_events")[0]["n"] == 1
    assert rows(state, "SELECT state FROM nodes")[0]["state"] == "queued"

def test_claim_persists_policy_preflight_and_sandbox(state, tmp_path, policy_file):
    add_node(state, tmp_path, node_doc())
    lease = claim(state, policy_file)
    policy = ok(state, "sandbox", "validate", "--file", str(policy_file))
    sandbox = lease["sandbox"]
    assert sandbox["box_id"] == "testbox" and sandbox["sandbox_state"] == "active"
    assert sandbox["sandbox_policy_sha256"] == policy["policy_sha256"] and sandbox["preflight_id"]
    stored = rows(state, "SELECT * FROM leases WHERE lease_id=?", (lease["lease_id"],))[0]
    assert stored["sandbox_id"] == sandbox["sandbox_id"] and stored["box_id"] == "testbox"
    assert stored["sandbox_policy_sha256"] == policy["policy_sha256"] and stored["preflight_id"] == sandbox["preflight_id"]
    assert stored["sandbox_state"] == "active"
    assert len(rows(state, "SELECT * FROM sandbox_policies")) == 1
    shown = ok(state, "sandbox", "show", "--lease", lease["lease_id"])
    assert shown["sandbox_state"] == "active" and shown["events"][0]["event_type"] == "provisioned"
    assert shown["events"][0]["detail"]["policy_sha256"] == policy["policy_sha256"]
    assert err(state, "sandbox", "show", "--lease", "lease-missing")["code"] == "lease_not_found"

def test_policy_must_match_node_image_and_egress(state, tmp_path, policy_file):
    add_node(state, tmp_path, node_doc())
    wrong_image = copy.deepcopy(POLICY)
    wrong_image["image_sha256"] = "b" * 64
    assert claim_err(state, write_json(tmp_path / "wrong-image.json", wrong_image))["code"] == "image_policy_mismatch"
    proxy_policy = copy.deepcopy(POLICY)
    proxy_policy["network"] = {"egress": "deny", "allowlist": ["api.example:443"], "proxy": {"controlled": True, "default_deny": True}}
    assert claim_err(state, write_json(tmp_path / "proxy.json", proxy_policy))["code"] == "network_policy_invalid"
    assert rows(state, "SELECT COUNT(*) AS n FROM leases")[0]["n"] == 0 and rows(state, "SELECT COUNT(*) AS n FROM sandbox_events")[0]["n"] == 0

def test_stale_sandbox_destroyed_before_release(state, tmp_path, policy_file):
    add_node(state, tmp_path, node_doc())
    first = claim(state, policy_file, worker="w1")
    execute(state, "UPDATE leases SET heartbeat_at_ms=acquired_at_ms, expires_at_ms=acquired_at_ms+1 WHERE lease_id=?", (first["lease_id"],))
    second = claim(state, policy_file, worker="w2")
    old = ok(state, "sandbox", "show", "--lease", first["lease_id"])
    new = ok(state, "sandbox", "show", "--lease", second["lease_id"])
    assert old["sandbox_state"] == "destroyed" and [e["event_type"] for e in old["events"]] == ["provisioned", "destroyed"]
    assert old["events"][1]["actor"] == "system:expire" and old["events"][1]["detail"]["reason"] == "lease_expired"
    assert new["sandbox_state"] == "active" and new["sandbox_id"] != old["sandbox_id"]
    events = rows(state, "SELECT event_seq, sandbox_id, event_type FROM sandbox_events ORDER BY event_seq")
    destroyed_seq = next(e["event_seq"] for e in events if e["sandbox_id"] == old["sandbox_id"] and e["event_type"] == "destroyed")
    provisioned_seq = next(e["event_seq"] for e in events if e["sandbox_id"] == new["sandbox_id"] and e["event_type"] == "provisioned")
    assert destroyed_seq < provisioned_seq
    execute(state, "UPDATE leases SET status='released' WHERE lease_id=?", (second["lease_id"],))
    execute(state, "UPDATE nodes SET state='queued' WHERE id='sbx.node.v1'")
    third = claim(state, policy_file, worker="w3")
    released = ok(state, "sandbox", "show", "--lease", second["lease_id"])
    assert released["sandbox_state"] == "destroyed" and released["events"][-1]["actor"] == "system:claim"
    assert released["events"][-1]["detail"]["reason"] == "stale_before_release"
    assert third["sandbox"]["destroyed_before_lease"] == [second["sandbox"]["sandbox_id"]]
    assert third["sandbox"]["sandbox_id"] not in (first["sandbox"]["sandbox_id"], second["sandbox"]["sandbox_id"])
