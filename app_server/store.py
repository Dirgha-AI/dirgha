"""Artifact store: files on disk, versioned per write.

Layout under the root:

    <threadId>/<artifactId>/meta.json          current Artifact record
    <threadId>/<artifactId>/v0001/<name>       version 1 content
    <threadId>/<artifactId>/v0002/<name>       version 2 content, …

Every `write` appends a new version directory, so a workflow attempt's
output is never overwritten by a later run. `read` returns the latest
version unless a specific one is requested.

Producer contract (T-367 step 1): ``metadata.sourceUrl`` is written
ONLY by browser-screenshot ingestion (the kernel browser tool's
screenshot result ``data.url``; that ingestion wiring does not exist
yet) and will be read by the desktop Open-live-page action (future).
This store only validates the key's shape: an http(s) URL with a host
round-trips, any other value (``javascript:``, ``data:``, ``about:``,
non-string) is omitted rather than persisted. Other metadata keys are
stored untouched.
"""

from __future__ import annotations

import base64
import json
import re
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from .errors import RpcError

BINARY_MEDIA = ("image/", "application/octet-stream")
DEFAULT_MAX_BYTES = 128 * 1024
_ID_PATTERN = re.compile(r"^[A-Za-z0-9_.-]{1,128}$")


def _safe_id(value: str, field: str) -> str:
    if not isinstance(value, str) or not _ID_PATTERN.match(value):
        raise RpcError(-32602, f"invalid {field}")
    return value


def _sanitize_metadata(metadata: dict[str, Any] | None) -> dict[str, Any]:
    """Copy caller metadata, applying the `sourceUrl` producer contract.

    `sourceUrl` survives only as a stripped http(s) URL with a host;
    anything else is dropped so a screenshot of e.g. `javascript:` or
    `data:` page can never persist a live-page link. The caller's dict
    is not mutated, and no other key is touched.
    """
    clean = dict(metadata) if metadata else {}
    if "sourceUrl" in clean:
        value = clean["sourceUrl"]
        valid: str | None = None
        if isinstance(value, str):
            candidate = value.strip()
            try:
                parts = urlsplit(candidate)
            except ValueError:
                parts = None
            if (
                parts is not None
                and parts.scheme.lower() in ("http", "https")
                and parts.netloc
            ):
                valid = candidate
        if valid is None:
            del clean["sourceUrl"]
        else:
            clean["sourceUrl"] = valid
    return clean


class ArtifactStore:
    def __init__(self, root: Path, max_bytes: int = DEFAULT_MAX_BYTES) -> None:
        self.root = Path(root)
        self.max_bytes = max_bytes

    # -- writing (server side; used by workflow runs and tests) -----------

    def write(
        self,
        thread_id: str,
        artifact_id: str,
        name: str,
        media_type: str,
        content: bytes,
        *,
        kind: str = "report",
        workflow_run_id: str | None = None,
        turn_id: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        thread = _safe_id(thread_id, "threadId")
        artifact = _safe_id(artifact_id, "artifactId")
        artifact_dir = self.root / thread / artifact
        versions_dir = artifact_dir / "versions"
        versions_dir.mkdir(parents=True, exist_ok=True)
        next_version = len(list(versions_dir.iterdir())) + 1
        version_dir = versions_dir / f"v{next_version:04d}"
        version_dir.mkdir()
        (version_dir / name).write_bytes(content)

        record = {
            "id": artifact,
            "threadId": thread,
            "turnId": turn_id,
            "workflowRunId": workflow_run_id,
            "kind": kind,
            "name": name,
            "mediaType": media_type,
            "storagePath": str(version_dir / name),
            "byteSize": len(content),
            "metadata": _sanitize_metadata(metadata),
            "createdAt": (artifact_dir / "meta.json").exists()
            and self._meta(artifact_dir)["createdAt"]
            or _now(),
            "updatedAt": _now(),
            "version": next_version,
            "versions": self._version_list(artifact_dir, name),
        }
        (artifact_dir / "meta.json").write_text(json.dumps(record, indent=2))
        return record

    # -- reading (the RPC surface) ----------------------------------------

    def list(
        self, thread_id: str | None = None, workflow_run_id: str | None = None
    ) -> list[dict[str, Any]]:
        if thread_id is not None:
            thread_id = _safe_id(thread_id, "threadId")
        if not self.root.exists():
            return []
        records: list[dict[str, Any]] = []
        for meta_path in sorted(self.root.glob("*/*/meta.json")):
            record = self._meta(meta_path.parent)
            if thread_id and record["threadId"] != thread_id:
                continue
            if workflow_run_id and record.get("workflowRunId") != workflow_run_id:
                continue
            records.append(record)
        return records

    def read(
        self,
        artifact_id: str,
        max_bytes: int | None = None,
        version: int | None = None,
        offset: int | None = None,
    ) -> dict[str, Any]:
        meta_paths = sorted(self.root.glob(f"*/{_safe_id(artifact_id, 'artifactId')}/meta.json"))
        if not meta_paths:
            raise RpcError(-32602, f"artifact not found: {artifact_id}")
        artifact_dir = meta_paths[0].parent
        record = self._meta(artifact_dir)

        requested = version or record["version"]
        version_dir = artifact_dir / "versions" / f"v{requested:04d}"
        if not version_dir.is_dir():
            raise RpcError(-32602, f"artifact version not found: v{requested:04d}")
        content_path = version_dir / record["name"]
        content = content_path.read_bytes()
        limit = min(max_bytes or self.max_bytes, self.max_bytes)
        start = offset or 0
        if start < 0 or start > len(content):
            raise RpcError(-32602, f"offset out of range: {start}")
        window = content[start : start + limit]
        next_offset: int | None = start + len(window)
        if next_offset >= len(content):
            next_offset = None
        truncated = next_offset is not None

        directory = record.get("metadata", {}).get("directory", False)
        binary = record["mediaType"].startswith(BINARY_MEDIA) and not record[
            "mediaType"
        ].endswith("svg+xml")
        if binary:
            encoded = base64.b64encode(window).decode("ascii")
        else:
            encoded = window.decode("utf-8", errors="replace")

        return {
            "artifact": record | {"version": requested},
            "content": encoded,
            "directory": directory,
            "truncated": truncated,
            "nextOffset": next_offset,
        }

    # -- helpers -----------------------------------------------------------

    def _meta(self, artifact_dir: Path) -> dict[str, Any]:
        return json.loads((artifact_dir / "meta.json").read_text())

    def _version_list(self, artifact_dir: Path, name: str) -> list[dict[str, Any]]:
        entries = []
        for version_dir in sorted((artifact_dir / "versions").iterdir()):
            path = version_dir / name
            if path.is_file():
                entries.append(
                    {
                        "version": int(version_dir.name[1:]),
                        "byteSize": path.stat().st_size,
                        "storagePath": str(path),
                    }
                )
        return entries


def _now() -> str:
    from datetime import datetime, timezone

    return datetime.now(timezone.utc).isoformat()
