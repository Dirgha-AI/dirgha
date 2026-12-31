# SPDX-License-Identifier: Apache-2.0
"""Forge-owned pull-request diffs for the desktop review queue.

This is a read-only integration, not another review system: the forge remains
responsible for review state, comments, approvals, and the final decision.
"""
from __future__ import annotations

from collections.abc import Callable
import json
import os
import re
import time
from typing import Any

from .git_panel import GitPanelError, _fetch_json, _github_remote, _run

MAX_FILES = 300
MAX_PATCH_BYTES = 400_000
MAX_TOTAL_PATCH_BYTES = 2_000_000
# Leave headroom for the JSON-RPC envelope and the server's response writer.
MAX_RESULT_BYTES = 3_500_000
REVIEW_REQUEST_SECONDS = 20.0
PAGE_SIZE = 100
_HUNK_HEADER = re.compile(
    r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: ?(.*))?$"
)
_FETCH_LIMIT = 8 * 1024 * 1024
_CALLER = Callable[..., Any]
_STATUSES = {
    "added": "added", "removed": "deleted", "renamed": "renamed",
    "copied": "renamed", "changed": "modified", "modified": "modified",
    "unchanged": "unmodified",
}


def _categories(repo_root: str, paths: list[str]) -> dict[str, list[str]]:
    """Native .gitattributes labels, never an invented language categorization."""
    if not paths:
        return {}
    try:
        result = _run(
            repo_root,
            "check-attr", "-z", "--stdin", "linguist-generated",
            "linguist-documentation", "linguist-vendored", "generated",
            input_data="\0".join(paths) + "\0",
        )
        if result.returncode != 0:
            return {}
    except GitPanelError:
        return {}
    fields = result.stdout.split("\0")
    categories: dict[str, list[str]] = {path: [] for path in paths}
    for index in range(0, len(fields) - 2, 3):
        path, attribute, value = fields[index:index + 3]
        if path not in categories or value in {"unspecified", "unset", "false"}:
            continue
        category = attribute.removeprefix("linguist-")
        if category not in categories[path]:
            categories[path].append(category)
    return categories


def _validate_hunk(hunk: dict[str, Any]) -> None:
    old = 0
    new = 0
    for line in hunk["lines"]:
        if line["kind"] not in {"add", "no-newline"}:
            old += 1
        if line["kind"] not in {"delete", "no-newline"}:
            new += 1
    if old != hunk["oldLines"] or new != hunk["newLines"]:
        raise GitPanelError("The forge returned a malformed diff hunk.")


def parse_patch(patch: str) -> list[dict[str, Any]]:
    """Parse only GitHub's file patch, never a patch against the local tree."""
    hunks: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    old_line = new_line = 0
    for line in patch.splitlines():
        if line.startswith("@@") and not _HUNK_HEADER.fullmatch(line):
            raise GitPanelError("The forge returned an invalid diff hunk.")
        match = _HUNK_HEADER.fullmatch(line)
        if match:
            if current:
                _validate_hunk(current)
            old_start, old_count, new_start, new_count, heading = match.groups()
            old_line, new_line = int(old_start), int(new_start)
            current = {
                "oldStart": old_line,
                "oldLines": int(old_count) if old_count is not None else 1,
                "newStart": new_line,
                "newLines": int(new_count) if new_count is not None else 1,
                "heading": heading or "", "lines": [],
            }
            hunks.append(current)
            continue
        if current is None:
            continue
        if line.startswith("\\ No newline at end of file"):
            current["lines"].append({"kind": "no-newline", "text": line, "oldLine": None, "newLine": None})
            continue
        if not line:
            line = " "
        if line[0] not in {"+", "-", " "}:
            continue
        item = {
            "kind": {"+": "add", "-": "delete", " ": "context"}[line[0]],
            "text": line[1:],
            "oldLine": None if line[0] == "+" else old_line,
            "newLine": None if line[0] == "-" else new_line,
        }
        if line[0] != "+":
            old_line += 1
        if line[0] != "-":
            new_line += 1
        current["lines"].append(item)
    if current:
        _validate_hunk(current)
    return hunks


def _text(row: dict[str, Any], key: str) -> str:
    value = row.get(key)
    return value if isinstance(value, str) else ""


def _count(row: dict[str, Any], key: str) -> int:
    value = row.get(key)
    return value if isinstance(value, int) and not isinstance(value, bool) and value >= 0 else 0


def _encoded_size(value: Any) -> int:
    return len(json.dumps(value, separators=(",", ":")).encode("utf-8"))


def _read_page(
    url: str, token: str | None, *, limit: int, fetch: _CALLER,
    deadline: float, clock: _CALLER,
) -> tuple[Any, Any]:
    remaining = deadline - clock()
    if remaining <= 0:
        raise GitPanelError("GitHub did not answer within the 20-second review read budget; retry the diff.")
    if fetch is _fetch_json:
        # The transport closes the active socket at this absolute deadline;
        # urlopen's per-operation timeout alone does not bound a slow body.
        return fetch(
            url, token, limit=limit, timeout=min(remaining, 15.0), deadline=deadline,
        )
    return fetch(url, token, limit=limit)


def _read_files(
    base: str, token: str | None, *, fetch: _CALLER, deadline: float, clock: _CALLER,
) -> tuple[list[dict[str, Any]], bool]:
    """Read complete 100-row pages, stopping as soon as item 301 is known."""
    rows: list[dict[str, Any]] = []
    for page in range(1, 5):
        status, payload = _read_page(
            f"{base}/files?per_page={PAGE_SIZE}&page={page}", token,
            limit=_FETCH_LIMIT, fetch=fetch, deadline=deadline, clock=clock,
        )
        if status != 200 or not isinstance(payload, list):
            raise GitPanelError(f"GitHub returned HTTP {status}" if status else "GitHub is unreachable")
        if any(not isinstance(item, dict) or not isinstance(item.get("filename"), str) for item in payload):
            raise GitPanelError("The forge returned an invalid file in the pull-request diff.")
        rows.extend(payload)
        if len(rows) > MAX_FILES or len(payload) < PAGE_SIZE:
            return rows, len(rows) > MAX_FILES
    return rows, True


def list_pr_diff(
    root: str, number: int, *, fetch: _CALLER | None = None, categories: _CALLER = _categories,
    clock: _CALLER = time.monotonic,
) -> dict[str, Any]:
    """Return a bounded PR diff with explicit binary and truncation states.

    All remote reads share one 20-second budget, below the normal RPC timeout.
    """
    deadline = clock() + REVIEW_REQUEST_SECONDS
    forge = fetch or _fetch_json
    remote = _github_remote(root)
    if remote is None:
        raise GitPanelError("no GitHub origin remote")
    owner, repo = remote
    token = os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    base = f"https://api.github.com/repos/{owner}/{repo}/pulls/{number}"
    status, metadata = _read_page(
        base, token, limit=512 * 1024, fetch=forge, deadline=deadline, clock=clock,
    )
    if status != 200 or not isinstance(metadata, dict):
        raise GitPanelError(f"GitHub returned HTTP {status}" if status else "GitHub is unreachable")
    user = metadata.get("user") if isinstance(metadata.get("user"), dict) else {}
    head = metadata.get("head") if isinstance(metadata.get("head"), dict) else {}
    base_ref = metadata.get("base") if isinstance(metadata.get("base"), dict) else {}
    pull_request = {
        "number": metadata.get("number") if isinstance(metadata.get("number"), int) and not isinstance(metadata.get("number"), bool) else 0,
        "title": metadata.get("title") if isinstance(metadata.get("title"), str) else "",
        "url": metadata.get("html_url") if isinstance(metadata.get("html_url"), str) else "",
        "headRefName": head.get("ref") if isinstance(head.get("ref"), str) else None,
        "baseRefName": base_ref.get("ref") if isinstance(base_ref.get("ref"), str) else None,
        "headSha": head.get("sha") if isinstance(head.get("sha"), str) else "",
        "author": user.get("login") if isinstance(user.get("login"), str) else "",
        "draft": metadata.get("draft") is True,
        "state": metadata.get("state") if isinstance(metadata.get("state"), str) else "open",
        "createdAt": metadata.get("created_at") if isinstance(metadata.get("created_at"), str) else "",
    }
    raw_files, file_limit_reached = _read_files(
        base, token, fetch=forge, deadline=deadline, clock=clock,
    )
    labels = categories(root, [item["filename"] for item in raw_files[:MAX_FILES]])
    files: list[dict[str, Any]] = []
    total_patch = 0
    warnings: list[str] = []
    truncated = file_limit_reached
    for item in raw_files[:MAX_FILES]:
        filename = item["filename"]
        patch = item.get("patch")
        files.append({
            "path": filename,
            "oldPath": item.get("previous_filename") if isinstance(item.get("previous_filename"), str) else None,
            "status": _STATUSES.get(item.get("status"), "modified"),
            "additions": _count(item, "additions"), "deletions": _count(item, "deletions"),
            "categories": labels.get(filename, []), "binary": patch is None,
            "hunks": [], "truncated": False,
        })
    # Replacing [] by parsed hunks adds exactly its encoded size minus two
    # bytes. Accumulate this rather than repeatedly serializing large files.
    response_size = _encoded_size({
        "pullRequest": pull_request, "files": files, "truncated": truncated, "warnings": [],
    })
    for item, file in zip(raw_files[:MAX_FILES], files):
        filename = item["filename"]
        patch = item.get("patch")
        if not isinstance(patch, str):
            continue
        patch_bytes = len(patch.encode("utf-8"))
        hunks = parse_patch(patch) if patch_bytes <= MAX_PATCH_BYTES and total_patch + patch_bytes <= MAX_TOTAL_PATCH_BYTES else []
        added_size = _encoded_size(hunks) - 2
        if not hunks or response_size + added_size > MAX_RESULT_BYTES:
            file["truncated"] = True
            truncated = True
            warnings.append(f"{filename}: patch omitted because it exceeds a review-size limit. Open the PR to review it.")
            continue
        file["hunks"] = hunks
        total_patch += patch_bytes
        response_size += added_size
    if truncated:
        warnings.append("The complete review is available on the forge; this view is bounded to 300 files, 2,000,000 UTF-8 patch bytes, and the encoded response limit.")
    result = {"pullRequest": pull_request, "files": files, "truncated": truncated, "warnings": warnings}
    # Keep per-file warnings when possible; per-file truncated flags retain
    # their state even if unusually long paths require shorter diagnostics.
    while len(warnings) > 1 and _encoded_size(result) > 4 * 1024 * 1024 - 4096:
        del warnings[-2]
    if _encoded_size(result) > 4 * 1024 * 1024 - 4096:
        raise GitPanelError("This PR's file metadata exceeds the review response limit; open the forge to review it.")
    return result
