"""Long-term memory read path for the desktop app server.

Mirrors the read semantics of the CLI store in `src/context/memory.ts`
(`createMemoryStore()` / `FileMemoryStore`): one ``{id}.md`` file per
entry under ``~/.dirgha/memory/`` with flat YAML frontmatter. This
module is read-only — the CLI remains the only writer, so the store
never creates the directory or the ``MEMORY.md`` index.

`list` returns entry summaries (id/type/name/description/createdAt/
updatedAt) sorted by updatedAt descending, skipping ``MEMORY.md``,
non-``.md`` files (e.g. ``index.db``), subdirectories, and files that
do not parse as frontmatter entries — the same skips `list()` in
`memory.ts` performs, plus invalid-id filenames, which would make the
TS `get()` throw and take the whole list down with them. `read`
returns the full entry including body, capped at `max_bytes` with a
`truncated` flag (the sidecar's `artifact/read` shape).
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from .errors import RpcError

DEFAULT_MAX_BYTES = 128 * 1024

# Same key rule as `assertValidKey` in src/context/memory.ts. The
# pattern excludes path separators and a leading dot, so `../x`,
# `a/b`, `a\\b`, and `.hidden` can never become a filename here.
_ID_PATTERN = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_\-.]*$")

# Same frontmatter shape as `parseEntry`: opening fence, flat
# key:value lines, closing fence, then the body verbatim.
_FRONTMATTER_RE = re.compile(r"^---\n(.*?)\n---\n?(.*)$", re.DOTALL)

_SUMMARY_FIELDS = ("id", "type", "name", "description", "createdAt", "updatedAt")


def _unescape_value(value: str) -> str:
    if len(value) >= 2 and value.startswith('"') and value.endswith('"'):
        try:
            parsed = json.loads(value)
        except ValueError:
            return value
        return parsed if isinstance(parsed, str) else value
    return value


def _parse_entry(file_id: str, text: str) -> dict[str, Any] | None:
    match = _FRONTMATTER_RE.match(text)
    if not match:
        return None
    meta: dict[str, str] = {}
    for line in match.group(1).split("\n"):
        idx = line.find(":")
        if idx < 0:
            continue
        meta[line[:idx].strip()] = _unescape_value(line[idx + 1 :].strip())
    return {
        "id": meta.get("id", file_id),
        "type": meta.get("type", "user"),
        "name": meta.get("name", file_id),
        "description": meta.get("description", ""),
        "body": match.group(2),
        "createdAt": meta.get("createdAt", ""),
        "updatedAt": meta.get("updatedAt", ""),
    }


class MemoryStore:
    """Read-only view over `~/.dirgha/memory` (or an injected directory)."""

    def __init__(
        self, directory: Path | None = None, max_bytes: int = DEFAULT_MAX_BYTES
    ) -> None:
        self.dir = (
            Path(directory)
            if directory is not None
            else Path.home() / ".dirgha" / "memory"
        )
        self.max_bytes = max_bytes

    def list(self) -> list[dict[str, Any]]:
        try:
            names = sorted(self.dir.iterdir(), key=lambda path: path.name)
        except OSError:
            return []
        entries: list[dict[str, Any]] = []
        for path in names:
            if path.name == "MEMORY.md" or not path.name.endswith(".md"):
                continue
            file_id = path.name[: -len(".md")]
            if not _ID_PATTERN.match(file_id) or not path.is_file():
                continue
            entry = self._get(file_id)
            if entry is not None:
                entries.append({field: entry[field] for field in _SUMMARY_FIELDS})
        entries.sort(key=lambda entry: entry["updatedAt"], reverse=True)
        return entries

    def read(self, memory_id: Any) -> dict[str, Any]:
        if not isinstance(memory_id, str) or not _ID_PATTERN.match(memory_id):
            raise RpcError(
                -32602,
                f'Invalid memory id "{memory_id}". '
                "Use alphanumeric, dash, dot, underscore.",
            )
        entry = self._get(memory_id)
        if entry is None:
            raise RpcError(-32602, f"memory not found: {memory_id}")
        body = entry["body"].encode("utf-8")
        truncated = len(body) > self.max_bytes
        if truncated:
            entry = {
                **entry,
                "body": body[: self.max_bytes].decode("utf-8", errors="replace"),
            }
        return {"entry": entry, "truncated": truncated}

    def _get(self, file_id: str) -> dict[str, Any] | None:
        try:
            text = (self.dir / f"{file_id}.md").read_text(
                encoding="utf-8", errors="replace"
            )
        except OSError:
            return None
        # Entries are written with LF endings; tolerate CRLF files a
        # user edited by hand between writing them from the CLI.
        return _parse_entry(file_id, text.replace("\r\n", "\n"))
