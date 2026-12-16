"""Browser proof manifests: list/read over ``~/.dirgha/browser-proof``.

Manifests are written by the headless browser tool (see
``src/tools/browser.ts``); screenshots stay on disk in
``~/.dirgha/screenshots`` and manifests store only the basename. ``read``
returns metadata plus base64 screenshot data for files up to 2 MB — it never
exposes an arbitrary on-disk path.
"""

from __future__ import annotations

import base64
import json
import re
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .errors import RpcError

DEFAULT_LIMIT = 20
MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024
_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

_REASON_MISSING = "missing"
_REASON_TOO_LARGE = "too_large"
_REASON_NO_SCREENSHOT = "no_screenshot"
_REASON_OUTSIDE = "outside_screenshots"


def proof_dir() -> Path:
    return Path.home() / ".dirgha" / "browser-proof"


def screenshot_dir() -> Path:
    return Path.home() / ".dirgha" / "screenshots"


def _safe_id(value: Any, field: str = "id") -> str:
    if (
        not isinstance(value, str)
        or value in (".", "..")
        or "\x00" in value
        or not _ID_PATTERN.match(value)
    ):
        raise RpcError(-32602, f"invalid {field}")
    return value


def _is_basename(value: Any) -> bool:
    return (
        isinstance(value, str)
        and value != "."
        and value != ".."
        and "/" not in value
        and "\\" not in value
        and "\x00" not in value
    )


def _parse_time(value: str) -> datetime | None:
    try:
        return datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None


def _validate(data: Any) -> dict[str, Any] | None:
    if not isinstance(data, dict):
        return None
    try:
        proof_id = _safe_id(data.get("id"))
    except RpcError:
        return None
    session_id = data.get("sessionId")
    action = data.get("action")
    created_at = data.get("createdAt")
    if not isinstance(session_id, str) or not session_id.strip():
        return None
    if not isinstance(action, str) or not action.strip():
        return None
    if not isinstance(data.get("url"), str):
        return None
    if not isinstance(data.get("title"), str):
        return None
    path_value = data.get("path")
    if not isinstance(path_value, str) or not _is_basename(path_value):
        return None
    if (
        not isinstance(created_at, str)
        or not created_at
        or _parse_time(created_at) is None
    ):
        return None
    preview = data.get("contentPreview")
    if preview is not None and not isinstance(preview, str):
        return None
    manifest: dict[str, Any] = {
        "id": proof_id,
        "sessionId": session_id,
        "action": action,
        "url": data["url"],
        "title": data["title"],
        "path": path_value,
        "createdAt": created_at,
    }
    if preview is not None:
        manifest["contentPreview"] = preview
    return manifest


def _load_manifest(path: Path) -> dict[str, Any] | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    manifest = _validate(data)
    if manifest is None or manifest["id"] != path.stem:
        return None
    return manifest


def _coerce_limit(limit: Any) -> int:
    if isinstance(limit, bool) or limit is None:
        return DEFAULT_LIMIT
    try:
        value = int(limit)
    except (TypeError, ValueError):
        return DEFAULT_LIMIT
    return max(0, min(value, 100))


def list_proofs(limit: Any = DEFAULT_LIMIT) -> list[dict[str, Any]]:
    """Proof summaries, newest first; corrupt manifests are skipped."""
    directory = proof_dir()
    if not directory.is_dir():
        return []
    manifests: list[dict[str, Any]] = []
    for path in sorted(directory.glob("*.json")):
        manifest = _load_manifest(path)
        if manifest is not None:
            manifests.append(manifest)

    def sort_key(entry: dict[str, Any]) -> tuple[Any, str]:
        parsed = _parse_time(entry["createdAt"])
        when = parsed or datetime.min.replace(tzinfo=timezone.utc)
        return (when, entry["id"])

    manifests.sort(key=sort_key, reverse=True)
    return manifests[: _coerce_limit(limit)]


def read_proof(proof_id: Any) -> dict[str, Any]:
    """Metadata plus base64 screenshot (<= 2 MB), or an honest reason."""
    safe = _safe_id(proof_id)
    path = proof_dir() / f"{safe}.json"
    if not path.is_file():
        raise RpcError(-32602, f"browser proof not found: {safe}")
    manifest = _load_manifest(path)
    if manifest is None:
        raise RpcError(-32602, f"invalid browser proof: {safe}")

    screenshot: str | None = None
    reason: str | None = None
    stored = manifest["path"]
    if not stored:
        reason = _REASON_NO_SCREENSHOT
    else:
        shots = screenshot_dir()
        candidate = (shots / stored).resolve()
        if not candidate.is_relative_to(shots.resolve()):
            reason = _REASON_OUTSIDE
        elif not candidate.is_file():
            reason = _REASON_MISSING
        elif candidate.stat().st_size > MAX_SCREENSHOT_BYTES:
            reason = _REASON_TOO_LARGE
        else:
            screenshot = base64.b64encode(candidate.read_bytes()).decode("ascii")

    return {"proof": manifest, "screenshot": screenshot, "reason": reason}
