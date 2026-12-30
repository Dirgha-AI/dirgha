import json, os, sqlite3, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
sys.path.insert(0, str(SRC))

from dag_ctl import db, imports, paths  # noqa: E402
from dag_ctl.db import DagError  # noqa: E402
from dag_ctl.models import Dependency  # noqa: E402

REPO = "00000000-0000-4000-8000-000000000001"
BRIEF = "sha256:b3b8aaf97dbe50feb517554592ef51f3ea99125bf22da9eb092a73ac20dc046f"
IMAGE = "a" * 64
POLICY = {
    "schema": "dirgha.sandbox-policy/v1", "policy_version": "test-1", "image_sha256": IMAGE,
    "rootfs": {"read_only": True, "source": "pinned-image"},
    "mounts": [{"type": "cow", "target": "/work/arniko", "writable": True}, {"type": "scratch", "target": "/scratch/tmp", "writable": True}],
    "credentials": {"host_credentials": "stripped", "docker_socket": False, "env": [], "private_did": "ephemeral"},
    "network": {"egress": "deny", "allowlist": []},
}

def node_doc(node_id="arn.errors.v1", path="arniko/parity/errors/", **overrides):
    doc = {
        "id": node_id, "title": "Arniko parity: isolated error mapping", "kind": "build", "inputs": {"brief": BRIEF},
        "outputs": {}, "depends_on": [], "lease_scope_paths": [{"repo_id": REPO, "path": path}], "owner_kind": "crew",
        "priority": "P1", "wave": "A", "state": "queued", "expected_outputs": ["diff", "unit-log", "error-matrix"],
        "execution": {"image_sha256": IMAGE, "argv": ["arniko-parity", "errors"], "egress_allowlist": []},
    }
    doc.update(overrides)
    return doc

def run_cli(state_dir, *args):
    args = list(args)
    env = {**os.environ, "PYTHONPATH": str(SRC), "DAG_FIXTURE_PROBES": "1"}
    if args and args[0] == "claim":
        if "--box" not in args: args += ["--box", "testbox"]
        if "--policy" not in args: args += ["--policy", str(Path(state_dir) / "policy.json")]
    proc = subprocess.run([sys.executable, "-m", "dag_ctl", "--state-dir", str(state_dir), "--json", *args], capture_output=True, text=True, env=env)
    return proc.returncode, (json.loads(proc.stdout) if proc.stdout.strip() else None)

def concurrent(state_dir, calls):
    with ThreadPoolExecutor(max_workers=len(calls)) as pool:
        return list(pool.map(lambda args: run_cli(state_dir, *args), calls))

def ok(state_dir, *args):
    code, payload = run_cli(state_dir, *args)
    assert code == 0 and payload and payload["ok"] is True, payload
    return payload["result"]

def err(state_dir, *args):
    code, payload = run_cli(state_dir, *args)
    assert code != 0 and payload and payload["ok"] is False, payload
    return payload["error"]

def add(state_dir, tmp_path, doc, *extra):
    file = tmp_path / f"{doc['id']}.json"
    file.write_text(json.dumps(doc), encoding="utf-8")
    return run_cli(state_dir, "node", "add", "--file", str(file), *extra)

def rows(state_dir, sql, params=()):
    conn = sqlite3.connect(str(state_dir / "db"))
    try:
        conn.row_factory = sqlite3.Row
        return [dict(r) for r in conn.execute(sql, params).fetchall()]
    finally:
        conn.close()

@pytest.fixture()
def state(tmp_path):
    state_dir = tmp_path / "state"
    assert ok(state_dir, "db", "init")["schema_version"] == 4
    (state_dir / "policy.json").write_text(json.dumps(POLICY), encoding="utf-8")
    assert ok(state_dir, "host", "preflight", "--box", "testbox", "--path", str(tmp_path), "--probe-free-bytes", str(16 * 1024 ** 3))["participating"] is True
    return state_dir

def test_fresh_and_reopened_db_same_ready_node(state, tmp_path):
    code, payload = add(state, tmp_path, node_doc())
    assert code == 0 and payload["ok"] and payload["result"]["node"]["state"] == "queued"
    added = payload["result"]
    assert len(added["spec_sha256"]) == 64 and ok(state, "node", "list", "--state", "queued")["nodes"] == [added["node"]]
    assert ok(state, "db", "migrate")["applied"] == [] and ok(state, "db", "check")["counts"]["nodes"] == 1
    show = ok(state, "node", "show", "arn.errors.v1")
    assert show["node"] == added["node"] and show["active_lease"] is None and [e["event_type"] for e in show["events"]] == ["imported"]

def test_digest_and_schema_fixtures_rejected(state, tmp_path):
    bad = [
        (node_doc("bad.digest", inputs={"brief": "sha256:" + "B" * 64}), (), "validation_error"),
        (node_doc("bad.image", execution={"image_sha256": "abc", "argv": ["x"], "egress_allowlist": []}), (), "validation_error"),
        (node_doc("zero.image", execution={"image_sha256": "0" * 64, "argv": ["x"], "egress_allowlist": []}), ("--strict",), "placeholder_image"),
        (node_doc("no.exec", execution=None), (), "invalid_execution"),
        (node_doc("bad.state", state="running"), (), "validation_error"),
        ({**node_doc("extra.field"), "unexpected": 1}, (), "validation_error"),
        ({k: v for k, v in node_doc("missing.field").items() if k != "expected_outputs"}, (), "validation_error"),
    ]
    for doc, extra, expected in bad:
        code, payload = add(state, tmp_path, doc, *extra)
        assert code != 0 and payload["error"]["code"] == expected, (doc["id"], payload)
    assert rows(state, "SELECT COUNT(*) AS n FROM nodes")[0]["n"] == 0 and rows(state, "SELECT COUNT(*) AS n FROM leases")[0]["n"] == 0
    code, payload = add(state, tmp_path, node_doc("zero.image", execution={"image_sha256": "0" * 64, "argv": ["x"], "egress_allowlist": []}), "--no-strict")
    assert code == 0 and payload["result"]["node"]["execution"]["image_sha256"] == "0" * 64
    assert err(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "zero.image")["code"] == "not_executable"
    assert rows(state, "SELECT COUNT(*) AS n FROM leases")[0]["n"] == 0

def test_path_fixtures_rejected(state, tmp_path):
    cases = ["/arniko/parity/", "arniko/../parity/", "./arniko/parity/", "arniko//parity/", "arniko/parity//", "arniko\\parity\\", "arniko/parity/*.py", ".git/config", "arniko/parity/\x00"]
    for index, path in enumerate(cases):
        code, payload = add(state, tmp_path, node_doc(f"bad.path.{index}", path=path))
        assert code != 0 and payload["error"]["code"] == "invalid_path", (path, payload)
    for index, repo in enumerate(("not-a-uuid", "00000000-0000-4000-8000-00000000000A")):
        doc = node_doc(f"bad.repo.{index}", lease_scope_paths=[{"repo_id": repo, "path": "arniko/parity/"}])
        assert add(state, tmp_path, doc)[1]["error"]["code"] == "invalid_path"
    assert rows(state, "SELECT COUNT(*) AS n FROM nodes")[0]["n"] == 0
    assert paths.overlap(REPO, "a/", REPO, "a/b") and paths.overlap(REPO, "a", REPO, "a/b")
    assert not paths.overlap(REPO, "a/b", REPO, "a/c") and not paths.overlap(REPO, "a/", "00000000-0000-4000-8000-000000000002", "a/b")

def test_cycle_and_edge_fixtures_rejected(state, tmp_path):
    code, payload = add(state, tmp_path, node_doc("self.dep", depends_on=[{"node_id": "self.dep", "at_state": "merged"}]))
    assert code != 0 and payload["error"]["code"] == "cycle_detected"
    assert add(state, tmp_path, node_doc("missing.dep", depends_on=[{"node_id": "no.such.node", "at_state": "merged"}]))[1]["error"]["code"] == "unknown_dependency"
    assert add(state, tmp_path, node_doc("a.node"))[0] == 0 and add(state, tmp_path, node_doc("b.node", depends_on=[{"node_id": "a.node", "at_state": "merged"}]))[0] == 0
    assert add(state, tmp_path, node_doc("a.node"))[1]["error"]["code"] == "duplicate_node"
    conn = db.open_db(state)
    try:
        with pytest.raises(DagError) as exc, db.write_tx(conn):
            imports.add_edge(conn, "a.node", Dependency(node_id="b.node", at_state="merged"))
        assert exc.value.code == "cycle_detected"
    finally:
        conn.close()
    assert add(state, tmp_path, node_doc("bad.artifact", depends_on=[{"node_id": "a.node", "at_state": "merged", "artifact": "nope"}]))[1]["error"]["code"] == "validation_error"
    conn = sqlite3.connect(str(state / "db"))
    conn.execute("UPDATE nodes SET outputs_json=? WHERE id='a.node'", (json.dumps({"parity-matrix": BRIEF}),))
    conn.commit()
    conn.close()
    mismatch = node_doc("artifact.mismatch", inputs={"parity-matrix": "sha256:" + "c" * 64}, depends_on=[{"node_id": "a.node", "at_state": "merged", "artifact": "parity-matrix"}])
    assert add(state, tmp_path, mismatch)[1]["error"]["code"] == "artifact_mismatch"
    assert rows(state, "SELECT node_id FROM edges") == [{"node_id": "b.node"}]

def test_claim_creates_single_lease_and_rejects_duplicate(state, tmp_path):
    assert add(state, tmp_path, node_doc())[0] == 0
    lease = ok(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "arn.errors.v1", "--ttl-s", "120")
    assert lease["node_id"] == "arn.errors.v1" and lease["owner"] == "crew:w1" and lease["fence_token"] == 1 and lease["expires_at_ms"] - lease["acquired_at_ms"] == 120000
    assert lease["paths"] == [{"repo_id": REPO, "path": "arniko/parity/errors/"}]
    stored = rows(state, "SELECT * FROM leases")
    assert len(stored) == 1 and stored[0]["status"] == "active" and stored[0]["fence_token"] == 1 and stored[0]["owner"] == "crew:w1"
    assert rows(state, "SELECT * FROM lease_paths") == [{"lease_id": lease["lease_id"], "ordinal": 0, "repo_id": REPO, "path": "arniko/parity/errors/", "is_dir": 1}]
    assert rows(state, "SELECT next_value FROM fence_counter")[0]["next_value"] == 2 and rows(state, "SELECT state FROM nodes")[0]["state"] == "leased"
    code, payload = run_cli(state, "claim", "--owner-kind", "crew", "--worker", "w2", "--node", "arn.errors.v1")
    assert code != 0 and payload["error"]["code"] == "duplicate_lease" and payload["error"]["details"]["lease_id"] == lease["lease_id"]
    assert len(rows(state, "SELECT * FROM leases WHERE status='active'")) == 1
    show = ok(state, "node", "show", "arn.errors.v1")
    assert show["node"]["state"] == "leased" and show["active_lease"]["lease_id"] == lease["lease_id"] and "fence_token" not in show["active_lease"]
    assert [e["event_type"] for e in show["events"]] == ["imported", "leased"]
    assert err(state, "claim", "--owner-kind", "river", "--worker", "w1", "--node", "arn.errors.v1")["code"] == "owner_mismatch"
    assert err(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "arn.errors.v1", "--ttl-s", "0")["code"] == "invalid_ttl"
    assert err(state, "claim", "--owner-kind", "crew", "--worker", "Bad Worker", "--node", "arn.errors.v1")["code"] == "invalid_worker_id"

def test_claim_respects_dependency_and_selection_order(state, tmp_path):
    assert add(state, tmp_path, node_doc("dep.base", path="dep/base/"))[0] == 0
    assert add(state, tmp_path, node_doc("dep.child", path="dep/child/", depends_on=[{"node_id": "dep.base", "at_state": "merged"}]))[0] == 0
    assert err(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "dep.child")["code"] == "node_not_ready"
    for doc in (node_doc("p2.a", path="p2/", priority="P2"), node_doc("p1.b", path="p1b/", wave="B"), node_doc("p1.a", path="p1a/")):
        assert add(state, tmp_path, doc)[0] == 0
    claimed = [ok(state, "claim", "--owner-kind", "crew", "--worker", "w1") for _ in range(4)]
    assert [c["node_id"] for c in claimed] == ["dep.base", "p1.a", "p1.b", "p2.a"] and [c["fence_token"] for c in claimed] == [1, 2, 3, 4]
    assert err(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "dep.child")["code"] == "node_not_ready"
    assert err(state, "claim", "--owner-kind", "crew", "--worker", "w1")["code"] == "no_ready_node"

def test_concurrent_claims_yield_exactly_one_lease(state, tmp_path):
    assert add(state, tmp_path, node_doc())[0] == 0
    results = concurrent(state, [("claim", "--owner-kind", "crew", "--worker", w, "--node", "arn.errors.v1") for w in ("w1", "w2")])
    winners = [payload for code, payload in results if code == 0]
    losers = [payload for code, payload in results if code != 0]
    assert len(winners) == 1 and len(losers) == 1 and winners[0]["ok"] is True and losers[0]["error"]["code"] == "duplicate_lease"
    assert losers[0]["error"]["details"]["lease_id"] == winners[0]["result"]["lease_id"]
    assert len(rows(state, "SELECT * FROM leases WHERE status='active'")) == 1 and rows(state, "SELECT next_value FROM fence_counter")[0]["next_value"] == 2

def test_path_conflict_is_structured_and_disjoint_paths_claim(state, tmp_path):
    nodes = (("n.dir", "arniko/parity/errors/"), ("n.file", "arniko/parity/errors/errors.py"), ("n.same", "arniko/parity/errors"), ("n.other", "arniko/parity/transport/"), ("n.a", "arniko/other/a.py"), ("n.b", "arniko/other/b.py"))
    for node_id, path in nodes:
        assert add(state, tmp_path, node_doc(node_id, path=path))[0] == 0
    results = concurrent(state, [("claim", "--owner-kind", "crew", "--worker", w, "--node", n) for w, n in (("w1", "n.dir"), ("w2", "n.file"))])
    winners = [payload for code, payload in results if code == 0]
    losers = [payload for code, payload in results if code != 0]
    assert len(winners) == 1 and len(losers) == 1 and losers[0]["error"]["code"] == "path_conflict"
    conflict = losers[0]["error"]["details"]["conflict"]
    assert conflict["lease_id"] == winners[0]["result"]["lease_id"] and conflict["path"] == winners[0]["result"]["paths"][0]["path"] and conflict["path"] in ("arniko/parity/errors/", "arniko/parity/errors/errors.py")
    assert err(state, "claim", "--owner-kind", "crew", "--worker", "w3", "--node", "n.same")["code"] == "path_conflict"
    assert [ok(state, "claim", "--owner-kind", "crew", "--worker", "w3", "--node", n)["fence_token"] for n in ("n.other", "n.a", "n.b")] == [2, 3, 4]
    assert err(state, "claim", "--owner-kind", "crew", "--worker", "w4")["code"] == "path_conflict"
    assert len(rows(state, "SELECT * FROM leases WHERE status='active'")) == 4

def test_claimed_state_survives_restart_and_expiry_fences(state, tmp_path):
    assert add(state, tmp_path, node_doc())[0] == 0
    lease1 = ok(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "arn.errors.v1", "--ttl-s", "60")
    show = ok(state, "node", "show", "arn.errors.v1")
    assert show["node"]["state"] == "leased" and show["active_lease"]["lease_id"] == lease1["lease_id"]
    assert [n["id"] for n in ok(state, "node", "list", "--state", "leased")["nodes"]] == ["arn.errors.v1"] and ok(state, "node", "list", "--state", "queued")["nodes"] == []
    conn = sqlite3.connect(str(state / "db"))
    conn.execute("UPDATE leases SET heartbeat_at_ms=acquired_at_ms, expires_at_ms=acquired_at_ms+1 WHERE lease_id=?", (lease1["lease_id"],))
    conn.commit()
    conn.close()
    lease2 = ok(state, "claim", "--owner-kind", "crew", "--worker", "w2", "--node", "arn.errors.v1")
    assert lease2["fence_token"] == 2 and lease2["lease_id"] != lease1["lease_id"] and lease2["owner"] == "crew:w2"
    assert rows(state, "SELECT status FROM leases WHERE lease_id=?", (lease1["lease_id"],))[0]["status"] == "expired"
    assert len(rows(state, "SELECT * FROM reclaim_events WHERE lease_id=?", (lease1["lease_id"],))) == 1
    assert [e["event_type"] for e in ok(state, "node", "show", "arn.errors.v1")["events"]] == ["imported", "leased", "lease_expired", "leased"]


def test_running_lease_expiry_fails_node_with_lease_lost(state, tmp_path):
    assert add(state, tmp_path, node_doc("run.node", path="run/"))[0] == 0
    lease = ok(state, "claim", "--owner-kind", "crew", "--worker", "w1", "--node", "run.node")
    conn = sqlite3.connect(str(state / "db"))
    conn.execute("UPDATE nodes SET state='running' WHERE id='run.node'")
    conn.execute("UPDATE leases SET heartbeat_at_ms=acquired_at_ms, expires_at_ms=acquired_at_ms+1 WHERE lease_id=?", (lease["lease_id"],))
    conn.commit()
    conn.close()
    assert err(state, "claim", "--owner-kind", "crew", "--worker", "w2", "--node", "run.node")["code"] == "node_not_queued"
    node = rows(state, "SELECT state, failure_reason FROM nodes WHERE id='run.node'")[0]
    assert node == {"state": "failed", "failure_reason": "lease_lost"}
    assert rows(state, "SELECT status FROM leases WHERE lease_id=?", (lease["lease_id"],))[0]["status"] == "expired"
