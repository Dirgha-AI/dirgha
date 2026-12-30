import argparse, hashlib, sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
sys.path.insert(0, str(SRC))

from dag_ctl import db, swarm_cmd_route, swarm_routes  # noqa: E402
from dag_ctl.db import DagError  # noqa: E402

ROOT_ID = "root-route"
ROUTES = {
    "models": {
        "local-fast": {"provider": "local", "model": "local-echo", "cost_per_1k_tokens_usd": 0.0, "max_in_flight": 2, "replicas": 2},
        "local-review": {"provider": "local", "model": "local-review", "cost_per_1k_tokens_usd": 0.0, "max_in_flight": 1, "replicas": 1},
    },
    "role_routes": {"maker": ["local-fast", "local-review"]},
    "allowed_models": {"maker": ["local-echo", "local-review"]},
}

SPEC_YAML = """schema: dirgha.swarm/v1
id: swarm-route-test
root_dag_id: root-route-test
adapter: local
budget: {max_tokens: 1000, max_cost_usd: 0, max_calls: 1, max_messages: 10, max_in_flight: 2}
comms:
  default: deny
  roles:
    maker: {can_send_to: [lead], max_sends: 5, max_recipients: 1, max_chars: 200, max_reads: 10}
    lead: {can_send_to: [maker], max_sends: 5, max_recipients: 1, max_chars: 200, max_reads: 10}
routes:
  models:
    local-fast: {provider: local, model: local-echo, cost_per_1k_tokens_usd: 0, max_in_flight: 2, replicas: 2}
    local-review: {provider: local, model: local-review, max_in_flight: 1, replicas: 1}
  role_routes:
    maker: [local-fast, local-review]
    lead: [local-fast]
  allowed_models:
    maker: [local-echo, local-review]
    lead: [local-echo]
nodes:
  - id: n01
    title: route test
    role: maker
    scope: ["out/n01.txt"]
    action: {kind: write, path: out/n01.txt, content: "hello\\n"}
gates:
  edit:
    deny_paths: ["**/.env"]
    max_bytes: 1024
    secrets: true
  review: {family_disjoint: true, max_review_rounds: 2}
"""


@pytest.fixture()
def conn(tmp_path):
    state = tmp_path / "state"
    db.migrate(state)
    c = db.connect(state)
    yield c
    c.close()


def raises(code, fn, *args, **kwargs):
    with pytest.raises(DagError) as info:
        fn(*args, **kwargs)
    assert info.value.code == code, info.value.details
    return info.value


def test_assign_replica_stable_and_bounded():
    for n in range(25):
        attempt = f"att-{n:04d}"
        expected = int(hashlib.sha256(f"local-fast:{attempt}".encode()).hexdigest()[:8], 16) % 3
        assert swarm_routes.assign_replica(attempt, "local-fast", 3) == expected
        assert swarm_routes.assign_replica(attempt, "local-fast", 3) == expected
        assert 0 <= expected < 3
    assert swarm_routes.assign_replica("att-1", "local-fast", 1) == 0
    raises("validation_error", swarm_routes.assign_replica, "att-1", "local-fast", 0)


def test_register_from_spec_and_status(conn):
    rows = swarm_routes.register_from_spec(conn, ROOT_ID, ROUTES)
    by_name = {r["route"]: r for r in rows}
    assert set(by_name) == {"local-fast", "local-review"}
    assert by_name["local-fast"]["max_in_flight"] == 2 and by_name["local-fast"]["replicas"] == 2
    assert by_name["local-review"]["model"] == "local-review"
    reread = swarm_routes.register_route(conn, ROOT_ID, "local-review", max_in_flight=1, replicas=1, model="local-review", provider="local")
    assert reread["route"] == "local-review"
    status = swarm_routes.route_status(conn, ROOT_ID)
    routes = {r["route"]: r for r in status["routes"]}
    assert routes["local-fast"]["active"] == 0 and routes["local-fast"]["available"] == 2
    assert routes["local-review"]["available"] == 1
    assert status["total_active"] == 0 and status["total_available"] == 3


def test_register_from_spec_is_atomic(conn):
    bad = {"models": {
        "good": {"provider": "local", "model": "local-echo", "max_in_flight": 1, "replicas": 1},
        "bad": {"provider": "local", "model": "local-review", "max_in_flight": 0, "replicas": 1},
    }}
    raises("validation_error", swarm_routes.register_from_spec, conn, ROOT_ID, bad)
    assert conn.execute("SELECT COUNT(*) FROM swarm_routes WHERE root_dag_id=?", (ROOT_ID,)).fetchone()[0] == 0
    assert conn.execute("SELECT COUNT(*) FROM receipt_log WHERE root_dag_id=?", (ROOT_ID,)).fetchone()[0] == 0
    non_route = {"models": {"good": {"provider": "local", "model": "local-echo"}, "bad": {"provider": "local", "model": "local-review", "cost_per_1k_tokens_usd": -1}}}
    raises("validation_error", swarm_routes.register_from_spec, conn, ROOT_ID, non_route)
    assert conn.execute("SELECT COUNT(*) FROM swarm_routes WHERE root_dag_id=?", (ROOT_ID,)).fetchone()[0] == 0
    assert len(swarm_routes.register_from_spec(conn, ROOT_ID, ROUTES)) == 2


def test_submillisecond_ttl_and_allowed_models_type_are_rejected(conn):
    swarm_routes.register_route(conn, ROOT_ID, "local-fast", max_in_flight=1, replicas=1, model="local-echo")
    raises("validation_error", swarm_routes.acquire_slot, conn, ROOT_ID, route="local-fast", attempt_id="att-1", ttl_s=0.0005)
    raises("validation_error", swarm_routes.acquire_slot, conn, ROOT_ID, route="local-fast", attempt_id="att-1", ttl_s=0)
    raises("validation_error", swarm_routes.acquire_slot, conn, ROOT_ID, route="local-fast", attempt_id="att-1", ttl_s=True)
    assert conn.execute("SELECT COUNT(*) FROM swarm_route_slots WHERE root_dag_id=?", (ROOT_ID,)).fetchone()[0] == 0
    raises("validation_error", swarm_routes.check_model_allowed, "maker", "local-echo", ["local-echo"])
    raises("validation_error", swarm_routes.check_model_allowed, "maker", "local-echo", {"maker": "local-echo"})
    raises("validation_error", swarm_routes.select_route, conn, ROOT_ID, role="maker", attempt_id="att-1", role_routes={"maker": ["local-fast"]}, allowed_models=["local-echo"])
    raises("validation_error", swarm_routes.select_route, conn, ROOT_ID, role="maker", attempt_id="att-1", role_routes={"maker": ["local-fast"]}, allowed_models={"maker": 7})
    assert conn.execute("SELECT COUNT(*) FROM swarm_route_slots WHERE root_dag_id=?", (ROOT_ID,)).fetchone()[0] == 0


def test_cap_refuses_extra_slot_and_release_frees_it(conn):
    swarm_routes.register_route(conn, ROOT_ID, "local-fast", max_in_flight=2, replicas=2, model="local-echo")
    first = swarm_routes.acquire_slot(conn, ROOT_ID, route="local-fast", attempt_id="att-1", at_ms=1000, ttl_s=60)
    second = swarm_routes.acquire_slot(conn, ROOT_ID, route="local-fast", attempt_id="att-2", at_ms=1000, ttl_s=60)
    assert first["slot_id"] != second["slot_id"] and first["active"] == 1
    assert first["expires_at_ms"] == 61000 and first["acquired_at_ms"] == 1000
    receipts_before = conn.execute("SELECT COUNT(*) FROM receipt_log WHERE root_dag_id=?", (ROOT_ID,)).fetchone()[0]
    exc = raises("route_cap_exceeded", swarm_routes.acquire_slot, conn, ROOT_ID, route="local-fast", attempt_id="att-3", at_ms=1000, ttl_s=60)
    assert exc.details == {"route": "local-fast", "max_in_flight": 2, "active": 2}
    assert conn.execute("SELECT COUNT(*) FROM swarm_route_slots WHERE root_dag_id=?", (ROOT_ID,)).fetchone()[0] == 2
    assert conn.execute("SELECT COUNT(*) FROM receipt_log WHERE root_dag_id=?", (ROOT_ID,)).fetchone()[0] == receipts_before
    released = swarm_routes.release_slot(conn, ROOT_ID, slot_id=first["slot_id"], attempt_id="att-1", at_ms=2000)
    assert released["replayed"] is False and released["released_at_ms"] == 2000 and released["status"] == "released"
    replay = swarm_routes.release_slot(conn, ROOT_ID, slot_id=first["slot_id"], attempt_id="att-1", at_ms=3000)
    assert replay["replayed"] is True and replay["released_at_ms"] == 2000
    third = swarm_routes.acquire_slot(conn, ROOT_ID, route="local-fast", attempt_id="att-3", at_ms=3000, ttl_s=60)
    assert third["slot_id"] not in (first["slot_id"], second["slot_id"])
    raises("slot_owner_mismatch", swarm_routes.release_slot, conn, ROOT_ID, slot_id=second["slot_id"], attempt_id="att-1")
    raises("slot_not_found", swarm_routes.release_slot, conn, ROOT_ID, slot_id="slot-missing")
    raises("route_not_found", swarm_routes.acquire_slot, conn, ROOT_ID, route="nope", attempt_id="att-9")


def test_expired_slots_are_swept(conn):
    swarm_routes.register_route(conn, ROOT_ID, "local-review", max_in_flight=1, replicas=1, model="local-review")
    slot = swarm_routes.acquire_slot(conn, ROOT_ID, route="local-review", attempt_id="att-1", at_ms=1000, ttl_s=1)
    assert slot["expires_at_ms"] == 2000
    raises("route_cap_exceeded", swarm_routes.acquire_slot, conn, ROOT_ID, route="local-review", attempt_id="att-2", at_ms=1999, ttl_s=1)
    assert swarm_routes.route_status(conn, ROOT_ID, at_ms=1999)["total_active"] == 1
    fresh = swarm_routes.acquire_slot(conn, ROOT_ID, route="local-review", attempt_id="att-2", at_ms=2000, ttl_s=1)
    assert fresh["slot_id"] != slot["slot_id"]
    status = conn.execute("SELECT status FROM swarm_route_slots WHERE slot_id=?", (slot["slot_id"],)).fetchone()
    assert status["status"] == "expired"
    assert swarm_routes.route_status(conn, ROOT_ID, at_ms=2000)["total_active"] == 1


def test_select_route_follows_role_order_and_allowlist(conn):
    swarm_routes.register_from_spec(conn, ROOT_ID, ROUTES)
    first = swarm_routes.select_route(conn, ROOT_ID, role="maker", attempt_id="att-1", role_routes=ROUTES["role_routes"], allowed_models=ROUTES["allowed_models"], at_ms=1000)
    assert first["route"] == "local-fast" and first["model"] == "local-echo" and first["role"] == "maker"
    swarm_routes.acquire_slot(conn, ROOT_ID, route="local-fast", attempt_id="att-2", at_ms=1000)
    strict = {"maker": ["local-echo"]}
    raises("model_not_allowed", swarm_routes.select_route, conn, ROOT_ID, role="maker", attempt_id="att-3", role_routes=ROUTES["role_routes"], allowed_models=strict, at_ms=1000)
    second = swarm_routes.select_route(conn, ROOT_ID, role="maker", attempt_id="att-3", role_routes=ROUTES["role_routes"], allowed_models=ROUTES["allowed_models"], at_ms=1000)
    assert second["route"] == "local-review" and second["model"] == "local-review"
    exc = raises("route_cap_exceeded", swarm_routes.select_route, conn, ROOT_ID, role="maker", attempt_id="att-4", role_routes=ROUTES["role_routes"], allowed_models=ROUTES["allowed_models"], at_ms=1000)
    assert [r["route"] for r in exc.details["routes"]] == ["local-fast", "local-review"]
    raises("no_route_for_role", swarm_routes.select_route, conn, ROOT_ID, role="ghost", attempt_id="att-5", role_routes=ROUTES["role_routes"])
    raises("route_not_found", swarm_routes.select_route, conn, ROOT_ID, role="maker", attempt_id="att-6", role_routes={"maker": ["missing"]})


def test_route_status_reports_active_and_available(conn):
    swarm_routes.register_from_spec(conn, ROOT_ID, ROUTES)
    slot = swarm_routes.acquire_slot(conn, ROOT_ID, route="local-fast", attempt_id="att-1", at_ms=1000, ttl_s=60)
    status = swarm_routes.route_status(conn, ROOT_ID, at_ms=1500)
    routes = {r["route"]: r for r in status["routes"]}
    assert routes["local-fast"]["active"] == 1 and routes["local-fast"]["available"] == 1
    assert routes["local-review"]["active"] == 0 and routes["local-review"]["available"] == 1
    assert routes["local-fast"]["active_slots"][0]["slot_id"] == slot["slot_id"]
    assert routes["local-fast"]["active_slots"][0]["attempt_id"] == "att-1"
    assert status["total_active"] == 1 and status["total_available"] == 2


def test_cli_route_commands_register_and_run(conn, tmp_path):
    state = tmp_path / "state"
    spec_file = tmp_path / "spec.yaml"
    spec_file.write_text(SPEC_YAML, encoding="utf-8")
    parser = argparse.ArgumentParser(prog="dag")
    parser.add_argument("--state-dir", required=True)
    top = parser.add_subparsers(dest="command", required=True)
    swarm_cmd_route.register(top)

    def run(*argv):
        args = parser.parse_args(["--state-dir", str(state), "route", *argv])
        return args.handler(args)

    init = run("init", "--spec", str(spec_file))
    assert init["root_dag_id"] == "root-route-test"
    assert {r["route"] for r in init["routes"]} == {"local-fast", "local-review"}
    acq = run("acquire", "--spec", str(spec_file), "--role", "maker", "--attempt", "att-cli-1", "--ttl-s", "30")
    assert acq["route"] == "local-fast" and acq["role"] == "maker" and acq["model"] == "local-echo"
    status = run("status", "--root", "root-route-test")
    assert status["total_active"] == 1 and status["total_available"] == 2
    rel = run("release", "--root", "root-route-test", "--slot", acq["slot_id"], "--attempt", "att-cli-1")
    assert rel["status"] == "released" and rel["replayed"] is False
    assert run("status", "--root", "root-route-test")["total_active"] == 0
