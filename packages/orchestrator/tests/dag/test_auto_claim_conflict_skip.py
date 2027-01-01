import json, os, subprocess, sys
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


def node_doc(node_id, path, priority="P1"):
    return {
        "id": node_id, "title": node_id, "kind": "build", "inputs": {}, "outputs": {}, "depends_on": [],
        "lease_scope_paths": [{"repo_id": REPO, "path": path}], "owner_kind": "crew", "priority": priority, "wave": "A",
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


@pytest.fixture()
def state(tmp_path):
    state_dir = tmp_path / "state"
    assert ok(state_dir, "db", "init")["schema_version"] >= 5
    (state_dir / "policy.json").write_text(json.dumps(POLICY), encoding="utf-8")
    assert ok(state_dir, "host", "preflight", "--box", "testbox", "--path", str(tmp_path), "--probe-free-bytes", str(16 * 1024 ** 3))["participating"] is True
    return state_dir


def test_auto_claim_skips_conflicted_head_node_for_next_free_node(state, tmp_path):
    for doc in (node_doc("busy", "scope/busy/", priority="P0"), node_doc("free", "scope/free/", priority="P1"), node_doc("tail", "scope/tail/", priority="P2"), node_doc("busy2", "scope/busy/sub/", priority="P3")):
        assert add(state, tmp_path, doc)[0] == 0
    held = ok(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "busy")
    skipped = ok(state, "claim", "--owner-kind", "crew", "--worker", "w2")
    assert skipped["node_id"] == "free" and skipped["fence_token"] == held["fence_token"] + 1 and skipped["expires_at_ms"] > skipped["acquired_at_ms"]
    assert ok(state, "claim", "--owner-kind", "crew", "--worker", "w3")["node_id"] == "tail"
    blocked = err(state, "claim", "--owner-kind", "crew", "--worker", "w4")
    assert blocked["code"] == "path_conflict" and blocked["details"]["node_id"] == "busy2" and blocked["details"]["conflict"]["lease_id"] == held["lease_id"]
