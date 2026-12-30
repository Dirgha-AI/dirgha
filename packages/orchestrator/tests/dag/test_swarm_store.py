import argparse, json, sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from dag_ctl import db, swarm_cmd_store, swarm_store
from dag_ctl.models import canonical_sha256
from dag_ctl.db import DagError, session


def expect(code, fn, *args, **kw):
    with pytest.raises(DagError) as exc:
        fn(*args, **kw)
    assert exc.value.code == code, (exc.value.code, exc.value.message)


def node(nid, *, deps=(), scope=None, max_attempts=3, role="maker"):
    return {"id": nid, "title": f"node {nid}", "role": role, "route": "local-fast", "depends_on": list(deps),
            "scope": scope or [f"out/{nid}.txt"], "action": {"kind": "write", "path": f"out/{nid}.txt", "content": "hello\n"},
            "notify": None, "expected_calls": 1, "expected_tokens": 0,
            "stop_rules": {"max_attempts": max_attempts, "max_review_rounds": 2}}


def spec(root="root-store", nodes=None):
    return {"schema": "dirgha.swarm/v1", "id": root, "root_dag_id": root, "adapter": "shared-host",
            "nodes": nodes or [node("n01")]}


@pytest.fixture()
def state(tmp_path):
    d = tmp_path / "state"
    db.migrate(d)
    return d


def test_claim_only_hands_out_nodes_whose_dependencies_are_done(state):
    doc = spec("root-dag", [node("a1", deps=["b1"]), node("b1"), node("c1")])
    with session(state) as conn:
        run = swarm_store.create_run(conn, doc)
        assert run["node_count"] == 3 and run["state"] == "running" and run["spec_sha256"].startswith("sha256:")
        expect("run_exists", swarm_store.create_run, conn, doc)
        first = swarm_store.claim_node(conn, "root-dag", worker="w1", ttl_s=30, at_ms=1000)
        assert first["node_id"] == "b1" and first["attempt_no"] == 1
        assert first["node"]["id"] == "b1" and first["node"]["stop_rules"] == {"max_attempts": 3, "max_review_rounds": 2}
        second = swarm_store.claim_node(conn, "root-dag", worker="w2", ttl_s=30, at_ms=1000)
        assert second["node_id"] == "c1"
        assert swarm_store.claim_node(conn, "root-dag", worker="w3", ttl_s=30, at_ms=1000) is None
        expect("node_not_ready", swarm_store.claim_node, conn, "root-dag", worker="w3", node_id="a1", at_ms=1000)
        expect("node_not_queued", swarm_store.claim_node, conn, "root-dag", worker="w3", node_id="c1", at_ms=1000)
        expect("node_not_found", swarm_store.claim_node, conn, "root-dag", worker="w3", node_id="zzz", at_ms=1000)
        done = swarm_store.complete_node(conn, "root-dag", first["lease_id"], fence_token=first["fence_token"], outcome="succeeded", at_ms=1100)
        assert done["node_state"] == "done" and done["retry"] is False
        receipt = json.loads(conn.execute("SELECT body_json FROM receipt_log WHERE root_dag_id=? AND event_id=?", ("root-dag", f"attempt:{first['attempt_id']}:completed")).fetchone()["body_json"])
        assert receipt["body"]["message_log_digest"] == "sha256:" + canonical_sha256([])
        assert receipt["body"]["message_count"] == 0 and receipt["body"]["message_seq"] == 0
        third = swarm_store.claim_node(conn, "root-dag", worker="w3", ttl_s=30, at_ms=1200, node_id="a1")
        assert third["node_id"] == "a1" and third["attempt_no"] == 1
        status = swarm_store.run_status(conn, "root-dag", at_ms=1200)
        assert status["nodes"]["leased"] == 2 and status["nodes"]["done"] == 1 and status["nodes"]["total"] == 3
        assert len(status["active_leases"]) == 2
        assert swarm_store.run_status(conn, "root-dag", at_ms=5_000_000)["active_leases"] == []


def test_overlapping_scope_is_never_leased_twice(state):
    doc = spec("root-path", [node("a", scope=["src/**"]), node("b", scope=["src/main.py"]), node("c", scope=["docs/*.md"])])
    with session(state) as conn:
        swarm_store.create_run(conn, doc)
        first = swarm_store.claim_node(conn, "root-path", worker="w1", ttl_s=60, at_ms=1000)
        assert first["node_id"] == "a" and first["paths"] == ["src"]
        expect("path_conflict", swarm_store.claim_node, conn, "root-path", worker="w2", node_id="b", ttl_s=60, at_ms=1000)
        nxt = swarm_store.claim_node(conn, "root-path", worker="w2", ttl_s=60, at_ms=1000)
        assert nxt["node_id"] == "c" and nxt["paths"] == ["docs"]
        assert swarm_store.claim_node(conn, "root-path", worker="w3", ttl_s=60, at_ms=1000) is None
        swarm_store.complete_node(conn, "root-path", first["lease_id"], fence_token=first["fence_token"], outcome="succeeded", at_ms=1100)
        later = swarm_store.claim_node(conn, "root-path", worker="w2", ttl_s=60, node_id="b", at_ms=1200)
        assert later["node_id"] == "b" and later["paths"] == ["src/main.py"]


def test_scope_globs_reject_escapes_and_control_characters(state):
    with session(state) as conn:
        for index, bad_scope in enumerate([["../escape.txt"], ["/abs/path.txt"], ["out\\win.txt"], ["out/nul\x00.txt"]]):
            expect("validation_error", swarm_store.create_run, conn, spec(f"root-bad-{index}", [node("n01", scope=bad_scope)]))
            assert conn.execute("SELECT COUNT(*) FROM swarm_runs WHERE root_dag_id=?", (f"root-bad-{index}",)).fetchone()[0] == 0
        ok = swarm_store.create_run(conn, spec("root-good", [node("n01", scope=["out/**/*.txt"])]))
        assert ok["root_dag_id"] == "root-good"
        lease = swarm_store.claim_node(conn, "root-good", worker="w1", ttl_s=30, at_ms=1000)
        assert lease["paths"] == ["out"]


def test_whole_worktree_glob_conflicts_with_every_path(state):
    doc = spec("root-all", [node("everything", scope=["**/*"]), node("one", scope=["out/one.txt"])])
    with session(state) as conn:
        swarm_store.create_run(conn, doc)
        first = swarm_store.claim_node(conn, "root-all", worker="w1", ttl_s=60, at_ms=1000)
        assert first["node_id"] == "everything" and first["paths"] == [""]
        expect("path_conflict", swarm_store.claim_node, conn, "root-all", worker="w2", node_id="one", ttl_s=60, at_ms=1000)
        assert swarm_store.claim_node(conn, "root-all", worker="w2", ttl_s=60, at_ms=1000) is None


def test_renew_lease_extends_expiry_and_rejects_stale_fence(state):
    with session(state) as conn:
        swarm_store.create_run(conn, spec("root-renew"))
        lease = swarm_store.claim_node(conn, "root-renew", worker="w1", ttl_s=30, at_ms=1_000_000)
        assert lease["expires_at_ms"] == 1_030_000
        renewed = swarm_store.renew_lease(conn, "root-renew", lease["lease_id"], fence_token=lease["fence_token"], ttl_s=60, at_ms=1_010_000)
        assert renewed["expires_at_ms"] == 1_070_000 and renewed["heartbeat_at_ms"] == 1_010_000 and renewed["status"] == "active"
        expect("stale_fence", swarm_store.renew_lease, conn, "root-renew", lease["lease_id"], fence_token=lease["fence_token"] + 1, ttl_s=60, at_ms=1_010_000)
        expect("stale_fence", swarm_store.renew_lease, conn, "root-renew", "lease-missing", fence_token=lease["fence_token"], ttl_s=60, at_ms=1_010_000)
        swarm_store.complete_node(conn, "root-renew", lease["lease_id"], fence_token=lease["fence_token"], outcome="failed", at_ms=1_020_000)
        expect("stale_fence", swarm_store.renew_lease, conn, "root-renew", lease["lease_id"], fence_token=lease["fence_token"], ttl_s=60, at_ms=1_020_000)
        fresh = swarm_store.claim_node(conn, "root-renew", worker="w2", ttl_s=30, at_ms=1_030_000)
        released = swarm_store.release_lease(conn, "root-renew", fresh["lease_id"], fence_token=fresh["fence_token"], at_ms=1_031_000)
        assert released["status"] == "released" and released["node_state"] == "queued"
        assert conn.execute("SELECT updated_at_ms FROM swarm_runs WHERE root_dag_id=?", ("root-renew",)).fetchone()[0] == 1_031_000


def test_reaper_reassigns_until_max_attempts_then_orphans(state):
    with session(state) as conn:
        swarm_store.create_run(conn, spec("root-reap", [node("once", max_attempts=1), node("twice", max_attempts=2)]))
        first = swarm_store.claim_node(conn, "root-reap", worker="w1", ttl_s=10, at_ms=1_000_000)
        assert first["node_id"] == "once"
        assert swarm_store.reap_expired(conn, "root-reap", at_ms=1_009_999) == {"reaped": [], "reassigned": [], "orphans": []}
        r1 = swarm_store.reap_expired(conn, "root-reap", at_ms=1_010_000)
        assert r1["orphans"] == ["once"] and r1["reassigned"] == []
        assert [entry["lease_id"] for entry in r1["reaped"]] == [first["lease_id"]]
        assert conn.execute("SELECT updated_at_ms FROM swarm_runs WHERE root_dag_id=?", ("root-reap",)).fetchone()[0] == 1_010_000
        second = swarm_store.claim_node(conn, "root-reap", worker="w2", ttl_s=10, at_ms=1_020_000)
        assert second["node_id"] == "twice" and second["attempt_no"] == 1
        r2 = swarm_store.reap_expired(conn, "root-reap", at_ms=1_030_000)
        assert r2["reassigned"] == ["twice"] and r2["orphans"] == []
        third = swarm_store.claim_node(conn, "root-reap", worker="w3", ttl_s=10, at_ms=1_040_000)
        assert third["node_id"] == "twice" and third["attempt_no"] == 2
        r3 = swarm_store.reap_expired(conn, "root-reap", at_ms=1_050_000)
        assert r3["orphans"] == ["twice"] and r3["reassigned"] == []
        status = swarm_store.run_status(conn, "root-reap")
        assert status["nodes"]["failed"] == 2 and status["nodes"]["leased"] == 0 and status["nodes"]["queued"] == 0
        assert status["nodes"]["pending"] == 0 and status["nodes"]["total"] == 2 and status["active_leases"] == []
        assert swarm_store.run_complete(conn, "root-reap") is True
        events = [json.loads(r["body_json"])["body"]["event"] for r in conn.execute("SELECT body_json FROM receipt_log WHERE root_dag_id=? ORDER BY seq", ("root-reap",))]
        assert events == ["swarm_node_leased", "swarm_lease_expired", "swarm_node_leased", "swarm_lease_expired", "swarm_node_leased", "swarm_lease_expired"]
        orphan = conn.execute("SELECT state, result_json FROM swarm_nodes WHERE root_dag_id=? AND node_id='once'", ("root-reap",)).fetchone()
        assert orphan["state"] == "failed" and json.loads(orphan["result_json"]) == {"failure_reason": "orphaned"}
        attempts = [dict(r) for r in conn.execute("SELECT attempt_no, state FROM swarm_attempts WHERE root_dag_id=? ORDER BY node_id, attempt_no", ("root-reap",))]
        assert [(a["attempt_no"], a["state"]) for a in attempts] == [(1, "abandoned"), (1, "abandoned"), (2, "abandoned")]


def test_complete_node_releases_lease_retries_failed_and_mints_receipt(state):
    with session(state) as conn:
        swarm_store.create_run(conn, spec("root-done", [node("flaky", max_attempts=2), node("human")]))
        first = swarm_store.claim_node(conn, "root-done", worker="w1", ttl_s=60, at_ms=1_000_000)
        assert first["node_id"] == "flaky"
        failed = swarm_store.complete_node(conn, "root-done", first["lease_id"], fence_token=first["fence_token"], outcome="failed", detail={"error": "boom"}, at_ms=1_001_000)
        assert failed["node_state"] == "queued" and failed["retry"] is True and failed["attempts"] == 1
        lease_row = conn.execute("SELECT status, released_at_ms FROM swarm_leases WHERE lease_id=?", (first["lease_id"],)).fetchone()
        assert lease_row["status"] == "released" and lease_row["released_at_ms"] == 1_001_000
        expect("stale_fence", swarm_store.complete_node, conn, "root-done", first["lease_id"], fence_token=first["fence_token"] + 5, outcome="succeeded", at_ms=1_001_100)
        expect("validation_error", swarm_store.complete_node, conn, "root-done", first["lease_id"], fence_token=first["fence_token"], outcome="bogus", at_ms=1_001_100)
        second = swarm_store.claim_node(conn, "root-done", worker="w2", ttl_s=60, at_ms=1_002_000)
        assert second["node_id"] == "flaky" and second["attempt_no"] == 2
        edits = [{"path": "out/flaky.txt", "sha256": "sha256:" + "a" * 64, "bytes": 1}]
        final = swarm_store.complete_node(conn, "root-done", second["lease_id"], fence_token=second["fence_token"], outcome="failed", edits=edits, at_ms=1_003_000)
        assert final["node_state"] == "failed" and final["retry"] is False
        record = json.loads(conn.execute("SELECT body_json FROM receipt_log WHERE root_dag_id=? AND event_id=?", ("root-done", f"attempt:{second['attempt_id']}:completed")).fetchone()["body_json"])
        assert record["schema"] == "dirgha.receipt/v1" and record["event_id"] == f"attempt:{second['attempt_id']}:completed"
        body = record["body"]
        assert body["event"] == "swarm_attempt_completed" and body["outcome"] == "failed" and body["node_id"] == "flaky"
        assert body["edits"] == edits and body["attempt_id"] == second["attempt_id"] and body["worker"] == "w2"
        assert set(body) == {"event", "node_id", "attempt_id", "role", "worker", "route", "replica", "outcome", "edits", "gate", "message_count", "message_seq", "message_log_digest", "detail"}
        third = swarm_store.claim_node(conn, "root-done", worker="w3", ttl_s=60, at_ms=1_004_000)
        assert third["node_id"] == "human"
        digest = {"message_count": 2, "last_seq": 7, "digest": "sha256:" + "b" * 64}
        human = swarm_store.complete_node(conn, "root-done", third["lease_id"], fence_token=third["fence_token"], outcome="needs_human", message_digest=digest, at_ms=1_005_000)
        assert human["node_state"] == "needs_human"
        record2 = json.loads(conn.execute("SELECT body_json FROM receipt_log WHERE root_dag_id=? AND event_id=?", ("root-done", f"attempt:{third['attempt_id']}:completed")).fetchone()["body_json"])
        assert record2["body"]["message_count"] == 2 and record2["body"]["message_seq"] == 7 and record2["body"]["message_log_digest"] == digest["digest"]
        status = swarm_store.run_status(conn, "root-done")
        assert status["state"] == "running" and status["nodes"]["failed"] == 1 and status["nodes"]["needs_human"] == 1 and status["nodes"]["done"] == 0
        assert status["receipt_count"] == 6 and swarm_store.run_complete(conn, "root-done") is True
        expect("run_not_found", swarm_store.run_status, conn, "no-such-root")


def test_cli_store_subcommands_parse_and_run(state, tmp_path):
    spec_path = tmp_path / "spec.json"
    spec_path.write_text(json.dumps(spec("root-cli")), encoding="utf-8")
    parser = argparse.ArgumentParser(prog="dag")
    parser.add_argument("--state-dir", required=True)
    parser.add_argument("--json", action="store_true")
    sub = parser.add_subparsers(dest="command", required=True)
    swarm = sub.add_parser("swarm")
    swarm_sub = swarm.add_subparsers(dest="swarm_command", required=True)
    swarm_cmd_store.register(swarm_sub)

    def run(argv):
        args = parser.parse_args(["--state-dir", str(state), "--json", "swarm"] + argv)
        return args.handler(args)

    created = run(["store", "init", "--spec", str(spec_path)])
    assert created["root_dag_id"] == "root-cli" and created["state"] == "running"
    lease = run(["store", "claim", "--root", "root-cli", "--worker", "w1", "--ttl-s", "30"])
    assert lease["node_id"] == "n01"
    renewed = run(["store", "renew", "--root", "root-cli", "--lease", lease["lease_id"], "--fence", str(lease["fence_token"]), "--ttl-s", "45"])
    assert renewed["status"] == "active" and renewed["ttl_s"] == 45
    assert run(["store", "reap", "--root", "root-cli"])["reaped"] == []
    status = run(["store", "status", "--root", "root-cli"])
    assert status["nodes"]["leased"] == 1 and status["nodes"]["total"] == 1
