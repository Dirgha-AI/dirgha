"""F06 contract fixtures: no live VM, provider, credential, or tool execution."""

import copy
import json

import pytest

from dag_ctl.db import connect, migrate, now_ms
from dag_ctl.sandbox import store_policy
from dag_ctl import sandbox_gate

adapter = sandbox_gate._adapter
Adapter = adapter.InstaBoxSandboxAdapter
NOW = 1_800_000_000_000_000_000
COORDS = dict(root_dag_id="root1", node_id="node1", attempt_id="attempt1", lease_id="lease1", epoch=1, worker_did="did:key:z" + "2" * 32)
POLICY = sandbox_gate.validate_policy({
    "schema": "dirgha.sandbox-policy/v1", "policy_version": "fixture-v1", "image_sha256": "1" * 64,
    "rootfs": {"read_only": True, "source": "pinned-snapshot"},
    "mounts": [{"type": "readonly-base", "target": "/base", "writable": False}, {"type": "cow", "target": "/work", "writable": True}],
    "credentials": {"host_credentials": "stripped", "docker_socket": False},
    "network": {"egress": "deny"},
})
BASE = {**COORDS, "role": "maker", "tool": "file.read", "engine": "kashef", "policy": POLICY,
        "policy_sha256": POLICY["policy_sha256"], "snapshot_sha256": "sha256:" + "1" * 64,
        "lokahi_policy": "policy-v1", "secret_refs": ["vault://fixture/step-token"],
        "max_run_ns": 20_000_000_000, "max_idle_ns": 5_000_000_000, "approved_max_cost_milli_usd": 100,
        "project": {"display_name": "function:worker", "location": "parasail:sfo", "branch": "ralph/f06", "head_git_commit": "a" * 40}}


class Gateway:
    contract_version = 1

    def __init__(self, *, overrides=None, tool_overrides=None, whole_tool=True, deny=False):
        self.overrides, self.tool_overrides = overrides or {}, tool_overrides or {}
        self.whole_tool, self.deny, self.calls = whole_tool, deny, []

    def post(self, path, *, json):
        self.calls.append((path, copy.deepcopy(json)))
        fresh = {"observed_at_ns": NOW, "expires_at_ns": NOW + 10_000_000_000}
        coordinates = {key: json[key] for key in adapter.COORDINATES}
        if path == "/v1/sandbox/attest":
            result = coordinates | {
                "schema": adapter.ATTESTATION_SCHEMA, "sandbox_id": "box1", "sandbox_sha256": json["snapshot_sha256"],
                "policy_sha256": json["policy_sha256"], "isolation": "microvm", "root_mode": "read-only", "overlay_filesystem": "overlayfs",
                "credential_state": "sealed-private-did", "root_clear": True, "writable_mounts": ["/scratch", "/work", "/output", "/checkers"],
                "root_usage_bytes_free": 10 * 1024**3, "project_sha256": adapter.canonical_sha256(json["project"]),
                "budget_sha256": adapter.canonical_sha256({key: json[key] for key in ("max_run_ns", "max_idle_ns", "approved_max_cost_milli_usd")}),
                "policy_version": json["lokahi_policy"], **fresh, "receipt_id": "receipt:attest", **self.overrides,
            }
            result["attestation_sha256"] = adapter.canonical_sha256({key: result[key] for key in adapter.ATTESTATION_FIELDS})
        elif path.endswith("/bootstrap"):
            result = {key: json[key] for key in adapter.COORDINATES + ("role", "tool", "engine", "policy_sha256", "policy_version", "attestation_sha256")} | {
                "ready": True, "whole_tool_enforced": self.whole_tool, "worker_did_bound": True, **fresh, "receipt_id": "receipt:bootstrap"}
        elif path == "/v1/secrets:inject":
            names = [ref.rstrip("/").rsplit("/", 1)[-1] for ref in json["secret_refs"]]
            result = {key: json[key] for key in adapter.COORDINATES + ("target_box_id", "attestation_sha256")} | {"secret_refs_sha256": adapter.canonical_sha256(json["secret_refs"]), "secret_names_sha256": adapter.canonical_sha256(names), "receipt_id": "receipt:secrets"}
        elif path == "/v1/lokahi/authorize":
            result = {key: json[key] for key in adapter.COORDINATES + ("role", "tool", "engine", "operation", "nonce")} | {
                "allow": not self.deny, "decision": "deny" if self.deny else "allow", "whole_tool_enforced": True, "sandbox_state": "running",
                "attestation_sha256": json["attestation_sha256"], "secret_refs_sha256": json["secret_refs_sha256"], "request_sha256": adapter.canonical_sha256(json["arguments"]),
                "observed_at_ns": NOW, "expires_at_ns": json["expires_at_ns"], "authorization_id": "auth:1", "receipt_id": "receipt:tool", "execution_grant_ref": "grant://kashef/attempt1/1", "total_grants": 0,
                "execution_target": {"kind": "engine-provider", "sandbox_id": "box1", "engine": json["engine"]}, **self.tool_overrides,
            }
        elif path == "/v1/sandbox/evict":
            result = {key: json[key] for key in adapter.COORDINATES + ("sandbox_id", "attestation_sha256")} | {
                "status": "quarantined", "private_did_destroyed": True, **fresh, "receipt_id": "receipt:evict"}
        else:
            raise AssertionError(f"unexpected endpoint {path}")
        return {"ok": True, "result": copy.deepcopy(result)}


def fixture(**kwargs):
    transport, broker = Gateway(**kwargs), Gateway()
    return Adapter({"kashef": transport}, secret_broker=broker, clock_ns=lambda: NOW), transport, broker


def launch(**changes):
    request = copy.deepcopy(BASE)
    request.update(changes)
    return request


def action(**changes):
    request = {key: BASE[key] for key in adapter.COORDINATES + ("role", "tool", "engine", "policy_sha256")}
    request.update(operation="read", arguments={"paths": ["a.py"]}, nonce="nonce-1", expires_at_ns=NOW + 5_000_000_000)
    request.update(changes)
    return request


def test_attests_snapshot_cow_broker_disk_then_authorizes_each_tool():
    sandbox, transport, broker = fixture()
    started = sandbox.start(launch(secret_refs=["vault://fixture/b", "secret://fixture/a"]))
    assert started["ok"] and started["tool_return"] is False and started["sandbox_state"] == "candidate"
    assert [call[0] for call in transport.calls[:2]] == ["/v1/sandbox/attest", "/v1/sandbox/engines/kashef/bootstrap"]
    assert broker.calls[0][1]["secret_refs"] == ["secret://fixture/a", "vault://fixture/b"]
    allowed = sandbox.authorize(action())
    assert allowed["ok"] and allowed["execution_target"]["kind"] == "engine-provider"
    assert "cmd" not in repr(allowed) and "command" not in repr(allowed)
    assert sandbox.authorize(action(nonce="nonce-1"))["code"] == "stale_request"
    assert sandbox.authorize(action(nonce="nonce-2"))["code"] == "sandbox_evicted"


def test_digest_covers_evidence_and_tool_arguments():
    sandbox, transport, _ = fixture(overrides={"observed_at_ns": NOW + 1})
    assert sandbox.start(launch())["code"] == "attestation_invalid"
    sandbox, transport, _ = fixture(tool_overrides={"request_sha256": "sha256:" + "0" * 64})
    sandbox.start(launch())
    assert sandbox.authorize(action(arguments={"paths": ["b.py"]}))["code"] == "tool_denied"


@pytest.mark.parametrize("overrides,code", [
    ({"root_usage_bytes_free": 10 * 1024**3 - 1}, "disk_below_floor"),
    ({"root_mode": "read-write"}, "isolation_denied"),
    ({"overlay_filesystem": "tmpfs"}, "isolation_denied"),
    ({"writable_mounts": ["/work"]}, "cow_namespace_denied"),
    ({"root_dag_id": "other"}, "sandbox_identity_mismatch"),
    ({"epoch": True}, "sandbox_identity_mismatch"),
    ({"epoch": 1.0}, "sandbox_identity_mismatch"),
    ({"epoch": 2}, "sandbox_identity_mismatch"),
    ({"worker_did": "did:key:z" + "3" * 32}, "sandbox_identity_mismatch"),
])
def test_invalid_evidence_denies_and_quarantines(overrides, code):
    sandbox, transport, _ = fixture(overrides=overrides)
    denied = sandbox.start(launch())
    assert denied["code"] == code and denied["sandbox_state"] == "quarantined"
    assert transport.calls[-1][0] == "/v1/sandbox/evict"


def test_secret_broker_failures_never_fall_back_to_environment():
    sandbox, transport, _ = fixture()
    sandbox._broker.contract_version = 0
    assert sandbox.start(launch())["code"] == "secret_bootstrap_end_of_life"
    assert not transport.calls
    assert sandbox.authorize(action())["code"] == "sandbox_not_attested"
    for reference in ["literal-secret", "vault://bad path/x", "vault://x;SECRET=1", {"token": "secret"}]:
        sandbox, transport, _ = fixture()
        denied = sandbox.start(launch(secret_refs=[reference]))
        assert denied["code"] == "secret_broker_denied" and not transport.calls
        assert "literal-secret" not in repr(denied)


def test_malformed_snapshot_and_unbound_secret_ack_denies():
    for bad in (None, 7, True, "sha256:bad"):
        sandbox, transport, _ = fixture()
        assert sandbox.start(launch(snapshot_sha256=bad))["code"] == "request_invalid"
        assert not transport.calls
    assert sandbox.start(None)["code"] == "request_invalid"
    sandbox, transport, _ = fixture()
    assert sandbox.start(launch(snapshot_sha256="sha256:" + "a" * 64))["code"] == "snapshot_mismatch" and not transport.calls
    sandbox, transport, broker = fixture()
    post = broker.post
    def wrong_attempt(path, *, json):
        response = post(path, json=json)
        response["result"]["attempt_id"] = "another-attempt"
        return response
    broker.post = wrong_attempt
    assert sandbox.start(launch())["code"] == "secret_broker_denied"
    assert transport.calls[-1][0] == "/v1/sandbox/evict"


def test_readiness_without_whole_tool_denies():
    sandbox, transport, _ = fixture(whole_tool=False)
    assert sandbox.start(launch())["code"] == "lokahi_not_ready"
    assert transport.calls[-1][0] == "/v1/sandbox/evict"
    assert sandbox.authorize(action())["code"] == "sandbox_evicted"


def test_tool_denial_and_replay_evict_without_execution():
    sandbox, transport, _ = fixture(deny=True)
    assert sandbox.start(launch())["ok"]
    denied = sandbox.authorize(action())
    assert denied["code"] == "tool_denied" and denied["sandbox_state"] == "quarantined"
    assert transport.calls[-1][0] == "/v1/sandbox/evict"
    assert sandbox.authorize(action(nonce="nonce-2"))["code"] == "sandbox_evicted"


def test_external_write_needs_bounded_explicit_grant_count():
    sandbox, _, _ = fixture()
    assert sandbox.start(launch())["ok"]
    assert sandbox.authorize(action(operation="create"))["code"] == "tool_denied"
    sandbox, _, _ = fixture(tool_overrides={"total_grants": 257})
    assert sandbox.start(launch())["ok"]
    assert sandbox.authorize(action(operation="create"))["code"] == "external_write_grant_denied"
    for malformed in (None, "unbounded", [], True):
        sandbox, _, _ = fixture(tool_overrides={"total_grants": malformed})
        assert sandbox.start(launch())["ok"]
        assert sandbox.authorize(action())["code"] == "tool_denied"
    sandbox, _, _ = fixture(tool_overrides={"total_grants": 1})
    assert sandbox.start(launch())["ok"]
    assert sandbox.authorize(action(operation="create"))["tool_return"] is True


def write_lease(tmp_path, *, expires_delta=120_000):
    migrate(tmp_path)
    conn = connect(tmp_path)
    now = now_ms(conn)
    store_policy(conn, POLICY)
    conn.execute("INSERT INTO nodes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", ("node1", "a", "build", "{}", "{}", "[]", "[]", "river", "P3", "A", "leased", "{}", "{}", None, None, None, "1" * 64, now, now))
    conn.execute("INSERT INTO leases(lease_id,node_id,paths_json,owner,ttl_s,heartbeat_at_ms,status,fence_token,acquired_at_ms,expires_at_ms,sandbox_policy_sha256) VALUES (?,?,?,?,?,?,?,?,?,?,?)", ("lease1", "node1", "[]", "local:operator", 120, now, "active", 1, now, now + expires_delta, POLICY["policy_sha256"]))
    conn.commit()
    return conn, now


def authority(now, revoked=False):
    def load(_conn, locator):
        return {**COORDS, "role": "maker", "tool": "file.read", "engine": "kashef", "lokahi_policy": "policy-v1", "did_registered": True, "sandbox_policy_sha256": POLICY["policy_sha256"]}
    return load


def test_gate_reuses_coordinator_authority_and_checks_stale_epoch(tmp_path):
    conn, now = write_lease(tmp_path)
    sandbox, transport, _ = fixture()
    gate = sandbox_gate.SandboxGate(adapter=sandbox, authority_loader=authority(now))
    policy = tmp_path / "policy.json"
    policy.write_text(json.dumps(POLICY), encoding="utf-8")
    assert gate.start(None, COORDS, snapshot_path=policy)["code"] == "sandbox_authority_unavailable"
    assert not transport.calls
    assert gate.start(conn, launch(epoch=2), snapshot_path=policy)["code"] == "stale_epoch"
    assert gate.start(conn, launch(engine="worker-chosen-engine"), snapshot_path=policy)["code"] == "tool_denied"
    assert not transport.calls
    assert gate.start(conn, launch(snapshot_sha256="sha256:" + "2" * 64), snapshot_path=policy)["code"] == "snapshot_mismatch"
    assert not transport.calls
    assert gate.start(conn, launch(), snapshot_path=policy)["ok"]
    assert transport.calls[0][1]["epoch"] == 1
    assert gate.tool(conn, action())["tool_return"]
    assert gate.tool(conn, action(nonce="nonce-2", epoch=2))["code"] == "stale_epoch"
    conn.execute("UPDATE leases SET status='expired'")
    assert gate.tool(conn, action(nonce="nonce-2"))["code"] == "stale_lease"


def test_regular_lease_profile_without_registered_did_fails_closed(tmp_path):
    conn, _ = write_lease(tmp_path)
    sandbox, transport, _ = fixture()
    policy = tmp_path / "policy.json"
    policy.write_text(json.dumps(POLICY), encoding="utf-8")
    denied = sandbox_gate.SandboxGate(adapter=sandbox).start(conn, launch(), snapshot_path=policy)
    assert denied["code"] == "ephemeral_did_required" and not transport.calls


def test_concurrent_same_nonce_never_yields_two_grants():
    sandbox, transport, _ = fixture()
    assert sandbox.start(launch())["ok"]
    import threading
    entered, second_started, release = threading.Event(), threading.Event(), threading.Event()
    post = transport.post
    def blocked_authorization(path, *, json):
        if path == "/v1/lokahi/authorize":
            entered.set()
            assert release.wait(timeout=10)
        return post(path, json=json)
    transport.post = blocked_authorization
    results = []
    def invoke(second=False):
        if second:
            second_started.set()
        results.append(sandbox.authorize(action()))
    first = threading.Thread(target=invoke)
    second = threading.Thread(target=invoke, args=(True,))
    first.start()
    assert entered.wait(timeout=10)
    second.start()
    assert second_started.wait(timeout=10)
    release.set()
    first.join(timeout=10)
    second.join(timeout=10)
    assert not first.is_alive() and not second.is_alive()
    assert len(results) == 2
    assert sum(result["ok"] for result in results) == 1
    assert [result.get("code") for result in results].count("stale_request") == 1


def test_failed_eviction_retries_for_active_and_candidate_sandboxes():
    def fail_once(transport):
        original = transport.post
        failed = {"done": False, "evictions": 0}
        def post(path, *, json):
            if path == "/v1/sandbox/evict":
                failed["evictions"] += 1
            if path == "/v1/sandbox/evict" and not failed["done"]:
                failed["done"] = True
                return {"ok": False, "error": {"code": "fixture_timeout"}}
            return original(path, json=json)
        transport.post = post
        return lambda: failed["evictions"]
    sandbox, transport, _ = fixture()
    assert sandbox.start(launch())["ok"]
    evictions = fail_once(transport)
    assert sandbox.quarantine("attempt1")["code"] == "eviction_unknown"
    retry = sandbox.quarantine("attempt1")
    assert retry["sandbox_state"] == "quarantined" and evictions() == 2
    assert sandbox.authorize(action(nonce="later"))["code"] == "sandbox_evicted"
    assert sandbox.quarantine("attempt1")["code"] == "sandbox_evicted"
    assert evictions() == 2
    sandbox, transport, _ = fixture(overrides={"root_usage_bytes_free": adapter.DISK_FLOOR_BYTES - 1})
    evictions = fail_once(transport)
    assert sandbox.start(launch())["code"] == "eviction_unknown"
    assert sandbox.quarantine("attempt1")["sandbox_state"] == "quarantined" and evictions() == 2


def test_remote_failure_does_not_reflect_secret_exception():
    class Unsafe:
        def post(self, path, *, json):
            raise RuntimeError("TOP_SECRET_VALUE")
    sandbox = Adapter({"kashef": Unsafe()}, secret_broker=Gateway(), clock_ns=lambda: NOW)
    denied = sandbox.start(launch())
    assert denied["code"] == "eviction_unknown" and "TOP_SECRET_VALUE" not in repr(denied)
