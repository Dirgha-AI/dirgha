"""Session checkpoint file access for the desktop timeline.

Checkpoints are JSON files under ``~/.dirgha/checkpoints/*.json`` written
by the kernel checkpoint tool (see ``src/tools/checkpoint.ts``). Each file
snapshots transcript messages, cwd and timestamp. Restore is additive:
a system marker plus one message entry per snapshot message is appended
to the target session log (``~/.dirgha/sessions/<sessionId>.jsonl``).
Files are never truncated or rewritten here.

All ids are allowlist-validated and rejected (never sanitised) when
invalid, so a bad id can never address a different file.
"""

from __future__ import annotations

import json
import os
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .errors import RpcError

_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{1,128}$")
_INVALID = -32602


def _safe_id(value: Any, field: str) -> str:
    if not isinstance(value, str) or not _ID_PATTERN.match(value):
        raise RpcError(_INVALID, f"invalid {field}")
    if value in {".", ".."}:
        raise RpcError(_INVALID, f"invalid {field}")
    # Basename check: allowlist already forbids separators, but keep the
    # belt-and-braces assertion so a future pattern change cannot open
    # a traversal hole.
    if os.path.basename(value) != value:
        raise RpcError(_INVALID, f"invalid {field}")
    return value


def _base_dir(root: Path | None) -> Path:
    if root is not None:
        return Path(root)
    return Path.home() / ".dirgha"


def _checkpoints_dir(root: Path | None = None) -> Path:
    return _base_dir(root) / "checkpoints"


def _sessions_dir(root: Path | None = None) -> Path:
    return _base_dir(root) / "sessions"


def _checkpoint_path(checkpoint_id: str, root: Path | None = None) -> Path:
    safe = _safe_id(checkpoint_id, "checkpoint id")
    base = _checkpoints_dir(root)
    path = base / f"{safe}.json"
    # Containment: the resolved path must sit directly in the checkpoint dir.
    try:
        path.resolve().relative_to(base.resolve())
    except (ValueError, OSError):
        raise RpcError(_INVALID, "invalid checkpoint id")
    if path.parent != base:
        raise RpcError(_INVALID, "invalid checkpoint id")
    return path


def _session_path(session_id: str, root: Path | None = None) -> Path:
    safe = _safe_id(session_id, "sessionId")
    base = _sessions_dir(root)
    path = base / f"{safe}.jsonl"
    try:
        path.resolve().relative_to(base.resolve())
    except (ValueError, OSError):
        raise RpcError(_INVALID, "invalid sessionId")
    if path.parent != base:
        raise RpcError(_INVALID, "invalid sessionId")
    return path


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _load_checkpoint_file(path: Path) -> dict[str, Any] | None:
    try:
        raw = path.read_text(encoding="utf-8")
    except OSError:
        return None
    try:
        data = json.loads(raw)
    except (json.JSONDecodeError, ValueError):
        return None
    if not isinstance(data, dict):
        return None
    # Required snapshot fields (mirrors CheckpointFile in
    # src/tools/checkpoint.ts). Anything missing makes the entry corrupt.
    if not isinstance(data.get("id"), str):
        return None
    if not isinstance(data.get("sessionId"), str):
        return None
    if not isinstance(data.get("createdAt"), str):
        return None
    if not isinstance(data.get("cwd"), str):
        return None
    if not isinstance(data.get("messages"), list):
        return None
    return data


def _summary(data: dict[str, Any], path: Path) -> dict[str, Any]:
    try:
        size = path.stat().st_size
    except OSError:
        size = 0
    messages = data.get("messages")
    message_count = data.get("messageCount")
    if not isinstance(message_count, int):
        message_count = len(messages) if isinstance(messages, list) else 0
    label = data.get("label")
    return {
        "id": data["id"],
        "sessionId": data["sessionId"],
        "createdAt": data["createdAt"],
        "label": label if isinstance(label, str) else None,
        "cwd": data["cwd"],
        "messageCount": message_count,
        "bytes": size,
    }


def list_checkpoints(
    session_id: str | None = None,
    all_sessions: bool = False,
    *,
    root: Path | None = None,
) -> list[dict[str, Any]]:
    """Newest-first summaries, optionally filtered to one session.

    Corrupt files are skipped, never surfaced as errors.
    """
    if not all_sessions:
        if session_id is None:
            raise RpcError(_INVALID, "sessionId required")
        session_id = _safe_id(session_id, "sessionId")

    checkpoint_dir = _checkpoints_dir(root)
    if not checkpoint_dir.is_dir():
        return []

    summaries: list[dict[str, Any]] = []
    for path in sorted(checkpoint_dir.glob("*.json")):
        if not path.is_file():
            continue
        data = _load_checkpoint_file(path)
        if data is None:
            continue
        if not all_sessions and data["sessionId"] != session_id:
            continue
        summaries.append(_summary(data, path))

    summaries.sort(key=lambda item: item["createdAt"], reverse=True)
    return summaries


def read_checkpoint(
    checkpoint_id: str,
    *,
    root: Path | None = None,
) -> dict[str, Any]:
    """Full checkpoint payload for a validated id."""
    path = _checkpoint_path(checkpoint_id, root)
    if not path.is_file():
        raise RpcError(_INVALID, f"checkpoint not found: {checkpoint_id}")
    data = _load_checkpoint_file(path)
    if data is None:
        raise RpcError(_INVALID, f"checkpoint not found: {checkpoint_id}")
    messages = data.get("messages")
    message_count = data.get("messageCount")
    if not isinstance(message_count, int):
        message_count = len(messages) if isinstance(messages, list) else 0
    label = data.get("label")
    return {
        "id": data["id"],
        "sessionId": data["sessionId"],
        "createdAt": data["createdAt"],
        "label": label if isinstance(label, str) else None,
        "cwd": data["cwd"],
        "messageCount": message_count,
        "messages": messages,
    }


def restore_checkpoint(
    checkpoint_id: str,
    session_id: str,
    *,
    root: Path | None = None,
) -> dict[str, Any]:
    """Append the snapshot onto the target session log (additive only)."""
    checkpoint_id = _safe_id(checkpoint_id, "checkpoint id")
    session_id = _safe_id(session_id, "sessionId")
    checkpoint = read_checkpoint(checkpoint_id, root=root)
    session_path = _session_path(session_id, root)

    marker = {
        "type": "system",
        "ts": _now(),
        "event": "checkpoint_restore",
        "data": {
            "checkpointId": checkpoint["id"],
            "messageCount": checkpoint["messageCount"],
            "originSessionId": checkpoint["sessionId"],
            "originCwd": checkpoint["cwd"],
        },
    }

    session_path.parent.mkdir(parents=True, exist_ok=True)
    # Append-only: open in append mode, never truncate or rewrite.
    with session_path.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(marker) + "\n")
        for message in checkpoint["messages"]:
            entry = {
                "type": "message",
                "ts": checkpoint["createdAt"],
                "message": message,
            }
            handle.write(json.dumps(entry) + "\n")

    path = _checkpoint_path(checkpoint_id, root)
    data = read_checkpoint(checkpoint_id, root=root)
    summary = _summary(
        {
            "id": data["id"],
            "sessionId": data["sessionId"],
            "createdAt": data["createdAt"],
            "label": data["label"],
            "cwd": data["cwd"],
            "messageCount": data["messageCount"],
            "messages": data["messages"],
        },
        path,
    )
    return {"checkpoint": summary, "restoredCount": len(checkpoint["messages"])}


def delete_checkpoint(
    checkpoint_id: str,
    *,
    root: Path | None = None,
) -> dict[str, Any]:
    """Unlink one checkpoint file after id validation."""
    safe = _safe_id(checkpoint_id, "checkpoint id")
    path = _checkpoint_path(safe, root)
    if not path.is_file():
        raise RpcError(_INVALID, f"checkpoint not found: {safe}")
    path.unlink()
    return {"deletedId": safe}
