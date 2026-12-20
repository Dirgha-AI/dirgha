"""Machine-local telemetry consent record for Dirgha Desktop.

Consent is opt-in and off by default. The record is a versioned JSON file:

    {"version": 1, "enabled": false, "payloadVersion": "2026-12-1",
     "timestamp": "2026-12-20T00:00:00Z"}

Reads fail closed: a missing, malformed, wrong-version or stale-payload record
reads as disabled. This module only persists the choice; it never sends
anything over the network (the desktop owns any sender).
"""

from __future__ import annotations

import json
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .errors import RpcError

CONSENT_VERSION = 1
DEFAULT_PAYLOAD_VERSION = "2026-12-1"
_MAX_PAYLOAD_VERSION_CHARS = 128


def telemetry_consent_path(root: Path | str | None = None) -> Path:
    base = Path(root) if root is not None else Path.home() / ".dirgha"
    return base / "telemetry-consent.json"


def _encode_record(enabled: bool, payload_version: str, timestamp: str | None) -> dict[str, Any]:
    return {
        "version": CONSENT_VERSION,
        "enabled": bool(enabled),
        "payloadVersion": payload_version,
        "timestamp": timestamp,
    }


def _default_record() -> dict[str, Any]:
    return _encode_record(False, DEFAULT_PAYLOAD_VERSION, None)


def _valid_timestamp(value: Any) -> bool:
    if value is None:
        return True
    if not isinstance(value, str) or not value:
        return False
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    return True


def _decode_record(data: Any) -> dict[str, Any]:
    """Validate a stored record, failing closed to the default-off record."""
    if not isinstance(data, dict):
        return _default_record()
    version = data.get("version", data.get("recordVersion"))
    enabled = data.get("enabled", data.get("optedIn"))
    payload_version = data.get("payloadVersion")
    timestamp = data.get("timestamp", data.get("decidedAt", data.get("updatedAt")))
    if isinstance(version, bool) or version != CONSENT_VERSION:
        return _default_record()
    if not isinstance(enabled, bool):
        return _default_record()
    if (
        not isinstance(payload_version, str)
        or not payload_version
        or len(payload_version) > _MAX_PAYLOAD_VERSION_CHARS
    ):
        return _default_record()
    if not _valid_timestamp(timestamp):
        return _default_record()
    # Consent is bound to the current payload schema; an answer for a stale
    # payload asks again instead of reusing the old permission.
    effective_enabled = enabled and payload_version == DEFAULT_PAYLOAD_VERSION
    return _encode_record(
        effective_enabled,
        payload_version,
        timestamp if isinstance(timestamp, str) else None,
    )


def read_telemetry_consent(root: Path | str | None = None) -> dict[str, Any]:
    """Read and validate the consent record; anything bad means disabled."""
    path = telemetry_consent_path(root)
    try:
        if not path.is_file():
            return _default_record()
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return _default_record()
    return _decode_record(raw)


def write_telemetry_consent(
    enabled: bool,
    *,
    payload_version: str | None = None,
    timestamp: str | None = None,
    root: Path | str | None = None,
) -> dict[str, Any]:
    """Persist one consent answer atomically with private permissions."""
    if not isinstance(enabled, bool):
        raise RpcError(
            -32602,
            "telemetry/consent/set requires a boolean enabled",
            {"code": "INVALID_REQUEST", "retryable": False},
        )
    version = DEFAULT_PAYLOAD_VERSION if payload_version is None else payload_version
    if (
        not isinstance(version, str)
        or not version.strip()
        or len(version) > _MAX_PAYLOAD_VERSION_CHARS
    ):
        raise RpcError(
            -32602,
            "payloadVersion must be a non-empty string",
            {"code": "INVALID_REQUEST", "retryable": False},
        )
    when = timestamp or datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
    if not _valid_timestamp(when):
        raise RpcError(
            -32602,
            "timestamp must be an ISO-8601 instant",
            {"code": "INVALID_REQUEST", "retryable": False},
        )
    record = _encode_record(enabled, version, when)
    path = telemetry_consent_path(root)
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, tmp_name = tempfile.mkstemp(
        prefix=f".telemetry-consent.{os.getpid()}.",
        suffix=".tmp",
        dir=str(path.parent),
    )
    try:
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            json.dump(record, handle, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return record


def get_telemetry_consent(root: Path | str | None = None) -> dict[str, Any]:
    record = read_telemetry_consent(root)
    return {**record, "consent": dict(record)}


def set_telemetry_consent(
    enabled: bool,
    *,
    payload_version: str | None = None,
    timestamp: str | None = None,
    root: Path | str | None = None,
) -> dict[str, Any]:
    record = write_telemetry_consent(
        enabled,
        payload_version=payload_version,
        timestamp=timestamp,
        root=root,
    )
    return {**record, "consent": dict(record)}
