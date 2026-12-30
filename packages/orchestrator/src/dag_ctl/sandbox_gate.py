"""Lease-bound InstaBox admission and the whole-tool DAG gate.

The host preflight and live lease are necessary, not a sandbox attestation.
Only this trusted controller reads policy/attempt authority. Workers cannot
choose their own epoch, DID, role, engine, policy file, or authority callback.
"""

import importlib.util
import json
from pathlib import Path

from .db import DagError, fail, now_ms
from .sandbox import validate_policy


def _load_adapter():
    try:
        from gateway import sandbox_adapter
        return sandbox_adapter
    except ModuleNotFoundError as exc:
        if exc.name not in ("gateway", "gateway.sandbox_adapter"):
            raise
    # Source checkout fallback; deployments can ship the gateway dependency normally.
    path = Path(__file__).resolve().parents[3] / "control-plane" / "gateway" / "sandbox_adapter.py"
    spec = importlib.util.spec_from_file_location("_dirgha_instabox_sandbox", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("InstaBox gateway adapter cannot be loaded")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_adapter = _load_adapter()
InstaBoxSandboxAdapter = _adapter.InstaBoxSandboxAdapter
_REQUIRED_AUTHORITY = ("root_dag_id", "node_id", "attempt_id", "epoch", "worker_did", "lease_id")


def _local_authority(conn, locator):
    """Validate the real legacy lease; root/attempt/DID need F01 authority."""
    if not hasattr(conn, "execute"):
        fail("sandbox_authority_unavailable", "sandbox authority state is unavailable")
    now = now_ms(conn)
    row = conn.execute("SELECT status,expires_at_ms,fence_token FROM leases WHERE lease_id=?", (locator["lease_id"],)).fetchone()
    if row is None:
        fail("lease_unavailable", "sandbox lease does not exist")
    if row["status"] != "active" or row["expires_at_ms"] <= now:
        fail("stale_lease", "sandbox lease is no longer active")
    if row["fence_token"] != locator["epoch"]:
        fail("stale_epoch", "lease epoch does not match the launch attempt")
    return {key: locator[key] for key in ("root_dag_id", "attempt_id")} | {"node_id": locator["node_id"], "did_registered": False}


def _active_lease(conn, locator):
    """Independent of an authoritative loader, require a current DAG lease."""
    if not hasattr(conn, "execute"):
        fail("sandbox_authority_unavailable", "sandbox authority state is unavailable")
    now = now_ms(conn)
    row = conn.execute("SELECT node_id,status,expires_at_ms,fence_token FROM leases WHERE lease_id=?", (locator["lease_id"],)).fetchone()
    if row is None or row["node_id"] != locator["node_id"]:
        fail("lease_unavailable", "sandbox lease does not match the requested node")
    if row["status"] != "active" or row["expires_at_ms"] <= now:
        fail("stale_lease", "sandbox lease is no longer active")
    if row["fence_token"] != locator["epoch"]:
        fail("stale_epoch", "lease epoch does not match the tool attempt")


def _trustworthy_authority(value, locator):
    if not isinstance(value, dict) or not isinstance(value.get("worker_did"), str) or value["worker_did"] != locator["worker_did"] or _adapter.DID_RE.fullmatch(value["worker_did"]) is None or value.get("did_registered") is not True:
        fail("ephemeral_did_required", "a registered, attempt-scoped ephemeral DID is required")
    if any(value.get(k) != locator.get(k) for k in ("root_dag_id", "node_id", "lease_id")):
        fail("sandbox_authority_mismatch", "lease authority belongs to another root/node/lease")
    if value.get("attempt_id") != locator["attempt_id"] or value.get("epoch") != locator["epoch"]:
        fail("stale_epoch", "lease authority belongs to a different attempt or epoch")
    return value


def _failure(exc):
    if isinstance(exc, DagError):
        return {"ok": False, "code": exc.code, "message": str(exc), "details": exc.details}
    return {"ok": False, "code": "sandbox_denied", "message": "sandbox admission denied"}


class SandboxGate:
    """Adapter wrapper; no execute method and no local-process fallback."""

    def __init__(self, adapter=None, *, engine_transports=None, secret_broker=None, authority_loader=None):
        self._adapter = adapter if adapter is not None else InstaBoxSandboxAdapter(engine_transports, secret_broker=secret_broker)
        self._authority_loader = authority_loader or _local_authority

    def _authority_request(self, conn, request, *, snapshot_path=None):
        locator = {key: request.get(key) for key in _REQUIRED_AUTHORITY} if isinstance(request, dict) else {}
        if not InstaBoxSandboxAdapter._coordinates(locator):
            fail("invalid_authority_request", "root/node/attempt/lease/DID/epoch are all required")
        _active_lease(conn, locator)
        authority = self._authority_loader(conn, locator)
        _trustworthy_authority(authority, locator)
        binding = _REQUIRED_AUTHORITY + ("role", "tool", "engine")
        if snapshot_path is not None:
            binding += ("lokahi_policy",)
        if request.get("role") not in _adapter.ROLES or any(request.get(key) != authority.get(key) for key in binding) or any(not _adapter._identifier(authority.get(key)) for key in ("role", "tool", "engine")):
            fail("tool_denied", "role/tool/engine do not match the immutable authority")
        if snapshot_path is not None:
            request = {**request, "policy": _parent_policy(snapshot_path)}
            if request["policy"]["policy_sha256"] != authority.get("sandbox_policy_sha256"):
                fail("policy_mismatch", "snapshot policy differs from the lease-pinned policy")
            if request.get("snapshot_sha256") != "sha256:" + request["policy"]["image_sha256"]:
                fail("snapshot_mismatch", "attested snapshot differs from the pinned image")
        return {**request, **{key: authority[key] for key in binding}}

    def start(self, conn, request, *, snapshot_path):
        """Load the lease and full legacy policy at the actual launch site."""
        try:
            request = self._authority_request(conn, request, snapshot_path=Path(snapshot_path))
        except (DagError, OSError, TypeError, ValueError) as exc:
            return _failure(exc)
        return self._adapter.start(request)

    def tool(self, conn, request):
        """Re-read authority for every tool; readiness never grants authority."""
        try:
            request = self._authority_request(conn, request)
        except (DagError, OSError, TypeError, ValueError) as exc:
            return _failure(exc)
        return self._adapter.authorize(request)


def _parent_policy(path):
    # Complete v1 validation is shared with the preflight implementation.
    fd = -1
    try:
        import os
        fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        import stat
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            fail("sandbox_policy_required", "sandbox policy must be a regular file")
        with os.fdopen(fd, "rb") as source:
            fd = -1
            raw = source.read()
        if len(raw) > 256 * 1024:
            fail("sandbox_policy_invalid", "sandbox policy exceeds 256 KiB")
        return validate_policy(json.loads(raw))
    finally:
        if fd >= 0:
            import os
            os.close(fd)
