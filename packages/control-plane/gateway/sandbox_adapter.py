"""Lease-bound InstaBox launch and whole-tool Lokahi authorization.

Trusted transports own provider calls and verify provider evidence. This adapter
validates that evidence and routes tool requests; it never runs a host shell.
"""

import hashlib
import json
import re
import threading
import time

DISK_FLOOR_BYTES = 10 * 1024**3
POLICY_SCHEMA = "dirgha.sandbox-policy/v1"
ATTESTATION_SCHEMA = "dirgha.instabox-sandbox-attestation/v1"
SECRET_BOOTSTRAP_CONTRACT_VERSION = 1  # EOF; whole-environment v0 is EOL.
MAX_FRESHNESS_NS = 30_000_000_000
MAX_EXTERNAL_WRITE_GRANTS = 256
ROLES = ("maker", "checker", "fixture", "control")
COORDINATES = ("root_dag_id", "node_id", "attempt_id", "lease_id", "epoch", "worker_did")
LAUNCH_FIELDS = frozenset(COORDINATES + ("role", "tool", "engine", "policy", "policy_sha256", "snapshot_sha256", "lokahi_policy", "secret_refs", "project", "max_run_ns", "max_idle_ns", "approved_max_cost_milli_usd"))
ACTION_FIELDS = frozenset(COORDINATES + ("role", "tool", "engine", "policy_sha256", "operation", "arguments", "nonce", "expires_at_ns"))
ATTESTATION_FIELDS = ("schema",) + COORDINATES + ("sandbox_id", "sandbox_sha256", "policy_sha256", "isolation", "root_mode", "overlay_filesystem", "credential_state", "root_clear", "writable_mounts", "root_usage_bytes_free", "project_sha256", "budget_sha256", "policy_version", "observed_at_ns", "expires_at_ns", "receipt_id")
SHA_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$")
DID_RE = re.compile(r"^did:key:z[1-9A-HJ-NP-Za-km-z]{20,120}$")
SECRET_KEY_RE = re.compile(r"password|bearer|private[_-]?key|secret[_-]?value|(?:access|refresh|api)[_-]?token", re.I)


def canonical_sha256(value):
    return "sha256:" + hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()).hexdigest()


def _deny(code, **details):
    return {"ok": False, "code": code, **details}


def _identifier(value):
    return isinstance(value, str) and ID_RE.fullmatch(value) is not None


def _integer(value, minimum=1):
    return isinstance(value, int) and not isinstance(value, bool) and minimum <= value < 2**63


def _same(value, request, fields):
    return all(type(value.get(key)) is type(request[key]) and value.get(key) == request[key] for key in fields)


def _copy(value):
    return json.loads(json.dumps(value))


class InstaBoxSandboxAdapter:
    """Attest one attempt, then require a fresh allow for every tool call."""

    def __init__(self, engines=None, *, secret_broker=None, clock_ns=None):
        if not isinstance(engines, dict) or not engines or any(not _identifier(name) or not hasattr(transport, "post") for name, transport in engines.items()):
            raise ValueError("engines must be named trusted gateway transports")
        self._engines = dict(engines)
        self._broker = secret_broker
        self._clock_ns = clock_ns or time.time_ns
        self._lock = threading.RLock()
        self._sessions = {}

    @staticmethod
    def _coordinates(value):
        return isinstance(value, dict) and _integer(value.get("epoch")) and isinstance(value.get("worker_did"), str) and DID_RE.fullmatch(value["worker_did"]) is not None and all(_identifier(value.get(key)) for key in COORDINATES if key not in ("epoch", "worker_did"))

    def _fresh(self, value):
        observed, expires = value.get("observed_at_ns"), value.get("expires_at_ns")
        return _integer(observed, 0) and _integer(expires, 0) and self._clock_ns() - MAX_FRESHNESS_NS <= observed <= self._clock_ns() < expires <= observed + MAX_FRESHNESS_NS

    def _post(self, transport, path, payload):
        try:
            response = transport.post(path, json=payload)
        except Exception:
            return {}, _deny("gateway_unavailable")
        if not isinstance(response, dict) or response.get("ok") is not True or not isinstance(response.get("result"), dict):
            return {}, _deny("gateway_unavailable")
        def forbidden(value):
            if isinstance(value, list):
                return any(forbidden(item) for item in value if isinstance(item, (dict, list)))
            if not isinstance(value, dict):
                return False
            return any(not isinstance(key, str) or key in ("cmd", "command", "argv", "env") or SECRET_KEY_RE.search(key) or (isinstance(item, (dict, list)) and forbidden(item)) for key, item in value.items())
        return ({}, _deny("gateway_response_invalid")) if forbidden(response["result"]) else (response["result"], None)

    def _policy(self, request):
        policy = request.get("policy")
        try:
            unsigned = {key: value for key, value in policy.items() if key != "policy_sha256"}
            # Legacy models.canonical_sha256 is bare hex; attestations use the URI form.
            if request.get("policy_sha256") != policy.get("policy_sha256") or policy["policy_sha256"] != canonical_sha256(unsigned).removeprefix("sha256:") or policy.get("schema") != POLICY_SCHEMA:
                return "policy_mismatch"
        except (AttributeError, KeyError, TypeError, ValueError, RecursionError):
            return "policy_mismatch"
        if policy.get("image_sha256") != request["snapshot_sha256"].removeprefix("sha256:"):
            return "snapshot_mismatch"
        if not isinstance(policy.get("rootfs"), dict) or policy["rootfs"].get("read_only") is not True:
            return "read_only_snapshot_denied"
        mounts = policy.get("mounts")
        cow = [mount for mount in mounts if isinstance(mount, dict) and mount.get("type") == "cow"] if isinstance(mounts, list) else []
        target = cow[0].get("target") if cow else None
        if len(cow) != 1 or cow[0].get("writable") is not True or not isinstance(target, str) or not (target == "/work" or target.startswith("/work/")) or any(not isinstance(mount, dict) or mount.get("shared") is True for mount in mounts):
            return "cow_namespace_denied"
        credentials = policy.get("credentials")
        return None if isinstance(credentials, dict) and credentials.get("host_credentials") == "stripped" and credentials.get("docker_socket") is False else "credential_policy_denied"

    def _attestation_error(self, value, request):
        if set(value) != set(ATTESTATION_FIELDS) | {"attestation_sha256"} or value.get("schema") != ATTESTATION_SCHEMA or not self._fresh(value):
            return "attestation_invalid"
        if not _same(value, request, COORDINATES) or value.get("policy_sha256") != request["policy_sha256"] or value.get("sandbox_sha256") != request["snapshot_sha256"]:
            return "sandbox_identity_mismatch"
        if value.get("isolation") not in ("microvm", "hardened-container") or value.get("root_mode") != "read-only" or value.get("overlay_filesystem") != "overlayfs":
            return "isolation_denied"
        if value.get("credential_state") != "sealed-private-did" or value.get("root_clear") is not True or value.get("writable_mounts") != ["/scratch", "/work", "/output", "/checkers"]:
            return "cow_namespace_denied"
        if not _integer(value.get("root_usage_bytes_free"), 0) or value["root_usage_bytes_free"] < DISK_FLOOR_BYTES:
            return "disk_below_floor"
        if not _identifier(value.get("sandbox_id")) or not _identifier(value.get("receipt_id")):
            return "attestation_invalid"
        project = request.get("project")
        if not isinstance(project, dict) or set(project) != {"display_name", "location", "branch", "head_git_commit"} or any(not _identifier(project.get(key)) for key in project):
            return "attestation_invalid"
        budget = {key: request[key] for key in ("max_run_ns", "max_idle_ns", "approved_max_cost_milli_usd")}
        if value.get("project_sha256") != canonical_sha256(project) or value.get("budget_sha256") != canonical_sha256(budget) or value.get("policy_version") != request["lokahi_policy"]:
            return "attestation_invalid"
        return None if value.get("attestation_sha256") == canonical_sha256({key: value[key] for key in ATTESTATION_FIELDS}) else "attestation_invalid"

    def _evict_start(self, request, sandbox_id, denial, transport, attestation_sha256=None):
        # Keep a failed candidate's coordinates so teardown can always be retried.
        session = {"request": request, "transport": transport, "sandbox_id": sandbox_id, "attestation_sha256": attestation_sha256, "revoked": False, "eviction_pending": False}
        self._sessions[request["attempt_id"]] = session
        return self._evict(session, denial)

    def start(self, request):
        # Serialize nonce check/commit with quarantine; a grant cannot race eviction.
        with self._lock:
            return self._start(request)

    def _start(self, request):
        """Attest a new attempt; this alone grants no tool authority."""
        if not isinstance(request, dict):
            return _deny("request_invalid")
        snapshot = request.get("snapshot_sha256")
        if set(request) != LAUNCH_FIELDS or not self._coordinates(request) or request.get("role") not in ROLES or any(not _identifier(request.get(key)) for key in ("tool", "engine", "lokahi_policy")) or not isinstance(snapshot, str) or SHA_RE.fullmatch(snapshot) is None:
            return _deny("request_invalid")
        transport = self._engines.get(request["engine"])
        if transport is None or request["attempt_id"] in self._sessions:
            return _deny("attempt_conflict")
        if any(not _integer(request.get(key)) for key in ("max_run_ns", "max_idle_ns", "approved_max_cost_milli_usd")):
            return _deny("budget_invalid")
        if error := self._policy(request):
            return _deny(error)
        refs = request["secret_refs"]
        if not isinstance(refs, list) or len(refs) > 64 or any(not isinstance(ref, str) or any(char.isspace() or char == ";" or ord(char) < 32 for char in ref) or not ref.startswith(("vault://", "secret://", "file://", "fd://")) for ref in refs) or len(set(refs)) != len(refs):
            return _deny("secret_broker_denied")
        if refs and self._broker is None:
            return _deny("secret_broker_denied")
        if refs and getattr(self._broker, "contract_version", None) != SECRET_BOOTSTRAP_CONTRACT_VERSION:
            return _deny("secret_bootstrap_end_of_life")
        body = {key: value for key, value in request.items() if key != "secret_refs"}
        evidence, error = self._post(transport, "/v1/sandbox/attest", body)
        if error is not None or (error := self._attestation_error(evidence, request)) is not None:
            return self._evict_start(request, evidence.get("sandbox_id"), error if isinstance(error, dict) else _deny(error), transport)
        digest = evidence["attestation_sha256"]
        bootstrap = {key: request[key] for key in COORDINATES + ("role", "tool", "engine", "policy_sha256")} | {"attestation_sha256": digest, "policy_version": request["lokahi_policy"]}
        health, error = self._post(transport, "/v1/sandbox/engines/%s/bootstrap" % request["engine"], bootstrap)
        if error is not None or not _same(health, bootstrap, COORDINATES + ("role", "tool", "engine", "policy_sha256", "policy_version", "attestation_sha256")) or health.get("ready") is not True or health.get("whole_tool_enforced") is not True or health.get("worker_did_bound") is not True or not self._fresh(health) or not _identifier(health.get("receipt_id")):
            return self._evict_start(request, evidence["sandbox_id"], error or _deny("lokahi_not_ready"), transport, digest)
        if refs:
            names = [ref.rstrip("/").rsplit("/", 1)[-1] for ref in sorted(refs)]
            payload = {key: request[key] for key in COORDINATES} | {"target_box_id": evidence["sandbox_id"], "attestation_sha256": digest, "secret_refs": sorted(refs)}
            result, error = self._post(self._broker, "/v1/secrets:inject", payload)
            if error is not None or not _same(result, payload, COORDINATES + ("target_box_id", "attestation_sha256")) or result.get("secret_refs_sha256") != canonical_sha256(sorted(refs)) or result.get("secret_names_sha256") != canonical_sha256(names) or not _identifier(result.get("receipt_id")):
                return self._evict_start(request, evidence["sandbox_id"], _deny("secret_broker_denied"), transport, digest)
        self._sessions[request["attempt_id"]] = {"request": body, "transport": transport, "sandbox_id": evidence["sandbox_id"], "attestation_sha256": digest, "secret_refs_sha256": canonical_sha256(sorted(refs)), "expires_at_ns": evidence["expires_at_ns"], "revoked": False, "eviction_pending": False, "nonces": set()}
        return {"ok": True, "attestation": _copy({key: evidence[key] for key in ATTESTATION_FIELDS}), "attestation_sha256": digest, "tool_return": False, "sandbox_state": "candidate"}

    def authorize(self, request):
        with self._lock:
            return self._authorize(request)

    def _authorize(self, request):
        """Return an engine reference, never a command or host-shell fallback."""
        if not isinstance(request, dict) or set(request) != ACTION_FIELDS or not self._coordinates(request) or request.get("operation") not in ("read", "exec", "write", "create") or not isinstance(request.get("arguments"), dict) or not _identifier(request.get("nonce")):
            return _deny("request_invalid")
        session = self._sessions.get(request["attempt_id"])
        if session is None or not _same(request, session["request"], COORDINATES + ("role", "tool", "engine", "policy_sha256")):
            return _deny("sandbox_not_attested")
        if session["revoked"]:
            return _deny("sandbox_evicted")
        if request["nonce"] in session["nonces"] or not _integer(request["expires_at_ns"]) or not self._clock_ns() < request["expires_at_ns"] <= min(self._clock_ns() + MAX_FRESHNESS_NS, session["expires_at_ns"]):
            return self._evict(session, _deny("stale_request"))
        try:
            arguments_sha256 = canonical_sha256(request["arguments"])
        except (TypeError, ValueError, RecursionError):
            return _deny("tool_request_invalid")
        body = dict(request) | {"version": "dirgha.tool-auth/v1", "attestation_sha256": session["attestation_sha256"], "secret_refs_sha256": session["secret_refs_sha256"]}
        result, error = self._post(session["transport"], "/v1/lokahi/authorize", body)
        target = result.get("execution_target")
        if (error is not None or not _same(result, request, COORDINATES + ("role", "tool", "engine", "operation", "nonce")) or result.get("allow") is not True or result.get("decision") != "allow" or result.get("whole_tool_enforced") is not True or result.get("sandbox_state") != "running" or result.get("attestation_sha256") != session["attestation_sha256"] or result.get("secret_refs_sha256") != session["secret_refs_sha256"] or result.get("request_sha256") != arguments_sha256 or not self._fresh(result) or result["expires_at_ns"] > request["expires_at_ns"] or not all(_identifier(result.get(key)) for key in ("authorization_id", "receipt_id", "execution_grant_ref")) or not result["execution_grant_ref"].startswith("grant://") or not isinstance(target, dict) or set(target) != {"kind", "sandbox_id", "engine"} or target != {"kind": "engine-provider", "sandbox_id": session["sandbox_id"], "engine": request["engine"]} or (request["operation"] == "create" and not _integer(result.get("total_grants")))):
            return self._evict(session, error or _deny("tool_denied"))
        if not _integer(result.get("total_grants", 0), 0):
            return self._evict(session, _deny("tool_denied"))
        if result.get("total_grants", 0) > MAX_EXTERNAL_WRITE_GRANTS:
            return self._evict(session, _deny("external_write_grant_denied"))
        session["nonces"].add(request["nonce"])
        return {"ok": True, "tool_return": True, "execution_target": _copy(target), "execution_grant_ref": result["execution_grant_ref"], "authorization_id": result["authorization_id"], "attestation_sha256": session["attestation_sha256"], "gateway_receipt_id": result["receipt_id"]}

    def quarantine(self, attempt_id, code="revoked"):
        with self._lock:
            session = self._sessions.get(attempt_id)
            return self._evict(session, _deny(code)) if session is not None else _deny("sandbox_not_attested")

    def _evict(self, session, denial):
        if session["revoked"] and not session.get("eviction_pending"):
            return _deny("sandbox_evicted")
        session["revoked"] = True  # Revoke locally before the remote teardown.
        session["eviction_pending"] = True
        body = {key: session["request"][key] for key in COORDINATES} | {"sandbox_id": session["sandbox_id"], "attestation_sha256": session["attestation_sha256"], "reason": denial["code"]}
        result, error = self._post(session["transport"], "/v1/sandbox/evict", body)
        if session["sandbox_id"] is not None and error is None and _same(result, body, COORDINATES + ("sandbox_id", "attestation_sha256")) and result.get("status") in ("quarantined", "destroyed") and result.get("private_did_destroyed") is True and self._fresh(result) and _identifier(result.get("receipt_id")):
            session["eviction_pending"] = False
            return _deny(denial["code"], sandbox_state="quarantined", eviction_receipt_id=result["receipt_id"])
        return _deny("eviction_unknown", original_code=denial["code"], sandbox_state="unknown", tool_return=False)
