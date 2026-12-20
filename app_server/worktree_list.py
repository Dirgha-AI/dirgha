"""Read-only Git worktree listing for the desktop lanes surface.

``git worktree list --porcelain`` enumerates every worktree registered with a
repository, including linked worktrees that have no Dirgha sessions. For each
entry this module adds the branch/base branch, ahead/behind commit counts
relative to the base branch, and a dirty flag.

Everything runs as argv-only ``git`` subprocesses (never a shell) with
``safe_git_options``, a bounded timeout, and a locale-pinned environment. The
workspace path is validated and must resolve to the repository root itself, so
a traversal or repository config cannot redirect the read elsewhere.
"""

from __future__ import annotations

import os
import re
import subprocess
from pathlib import Path
from typing import Any, Mapping, Sequence

from .errors import RpcError
from ._upstream.core.safe_git import safe_git_options

GIT_TIMEOUT_SECONDS = 10
_BRANCH_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]*$")


def _error(code: str, message: str, numeric: int = -32000) -> RpcError:
    return RpcError(numeric, message, {"code": code, "retryable": False})


def _invalid(message: str) -> RpcError:
    return _error("INVALID_REQUEST", message, -32602)


def _valid_branch_name(value: Any, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise _invalid(f"{field} must be a non-empty string")
    if len(value) > 200 or value.startswith("-") or ".." in value:
        raise _invalid(f"invalid {field}")
    if not _BRANCH_PATTERN.match(value):
        raise _invalid(f"invalid {field}")
    return value


def _validate_workspace(workspace_root: Any) -> Path:
    if not isinstance(workspace_root, str) or not workspace_root.strip():
        raise _invalid("git/worktree/list requires a workspace path")
    if "\x00" in workspace_root:
        raise _invalid("workspace path contains a null byte")
    raw = Path(workspace_root).expanduser()
    if ".." in raw.parts:
        raise _invalid("workspace path must not contain '..'")
    try:
        resolved = raw.resolve(strict=True)
    except OSError as exc:
        raise _invalid("workspace path does not exist") from exc
    if not resolved.is_dir():
        raise _invalid("workspace path must be a directory")
    return resolved


def _run(
    cwd: Path,
    *arguments: str,
    check: bool = True,
    timeout: int = GIT_TIMEOUT_SECONDS,
) -> subprocess.CompletedProcess[str]:
    environment = {
        **os.environ,
        "GIT_OPTIONAL_LOCKS": "0",
        "GIT_TERMINAL_PROMPT": "0",
        "LC_ALL": "C",
    }
    command = ["git", *safe_git_options(cwd), *arguments]
    try:
        completed = subprocess.run(
            command,
            cwd=str(cwd),
            capture_output=True,
            text=True,
            env=environment,
            timeout=timeout,
            check=False,
        )
    except subprocess.TimeoutExpired as exc:
        raise _error("GIT_UNAVAILABLE", "Git worktree command timed out") from exc
    except OSError as exc:
        raise _error("GIT_UNAVAILABLE", f"Git command could not run: {exc}") from exc
    if check and completed.returncode != 0:
        detail = (completed.stderr or completed.stdout or "").strip()
        raise _error(
            "GIT_UNAVAILABLE",
            detail or f"git {' '.join(arguments[:2])} failed",
        )
    return completed


def _repository_root(workspace: Path) -> Path:
    completed = _run(workspace, "rev-parse", "--show-toplevel")
    value = completed.stdout.strip()
    if not value:
        raise _error("GIT_UNAVAILABLE", "not a Git repository")
    try:
        root = Path(value).resolve(strict=True)
    except OSError as exc:
        raise _error("GIT_UNAVAILABLE", "Git repository root cannot be resolved") from exc
    # The resolved repository root must be the workspace root itself: a path
    # outside the caller's workspace (or a config-redirected work tree) is
    # never listed or operated on.
    if root != workspace:
        raise _error(
            "WORKSPACE_OUT_OF_SCOPE",
            "workspace path must resolve to the Git repository root",
        )
    return root


def _parse_porcelain(output: str) -> list[dict[str, Any]]:
    entries: list[dict[str, Any]] = []
    current: dict[str, Any] | None = None
    for raw_line in output.splitlines():
        line = raw_line.rstrip("\r")
        if not line:
            if current is not None:
                entries.append(current)
                current = None
            continue
        if line.startswith("worktree "):
            if current is not None:
                entries.append(current)
            current = {
                "path": line[len("worktree ") :],
                "branch": None,
                "detached": False,
                "bare": False,
                "prunable": False,
            }
        elif current is None:
            continue
        elif line.startswith("branch "):
            ref = line[len("branch ") :]
            prefix = "refs/heads/"
            current["branch"] = ref[len(prefix) :] if ref.startswith(prefix) else ref
        elif line == "detached":
            current["detached"] = True
        elif line == "bare":
            current["bare"] = True
        elif line.startswith("prunable"):
            current["prunable"] = True
    if current is not None:
        entries.append(current)
    return entries


def _branch_exists(root: Path, name: str) -> bool:
    completed = _run(
        root,
        "show-ref",
        "--verify",
        "--quiet",
        f"refs/heads/{name}",
        check=False,
    )
    return completed.returncode == 0


def _default_base_branch(root: Path, entries: Sequence[Mapping[str, Any]]) -> str | None:
    for entry in entries:
        branch = entry.get("branch")
        if isinstance(branch, str) and branch:
            return branch
    for candidate in ("main", "master"):
        if _branch_exists(root, candidate):
            return candidate
    return None


def _counts(
    path: Path,
    base_ref: str | None,
    base_branch: str | None,
    detached: bool,
    branch: str | None,
) -> tuple[int, int]:
    if base_ref is None or not path.is_dir():
        return 0, 0
    if branch == base_branch and not detached:
        return 0, 0
    completed = _run(
        path,
        "rev-list",
        "--left-right",
        "--count",
        f"{base_ref}...HEAD",
    )
    parts = completed.stdout.split()
    if len(parts) != 2:
        raise _error("GIT_UNAVAILABLE", "Git returned an unexpected ahead/behind count")
    try:
        behind, ahead = int(parts[0]), int(parts[1])
    except ValueError as exc:
        raise _error("GIT_UNAVAILABLE", "Git returned an unexpected ahead/behind count") from exc
    return ahead, behind


def _dirty(path: Path) -> bool:
    if not path.is_dir():
        return False
    completed = _run(path, "status", "--porcelain")
    return bool(completed.stdout.strip())


def list_worktrees(
    workspace_root: str | Path,
    *,
    base_branch: str | None = None,
) -> list[dict[str, Any]]:
    """List every registered worktree of ``workspace_root``'s repository.

    The workspace is validated as its own Git repository root. Every git
    invocation is argv-only with a timeout; malformed input or a missing
    repository raises a typed :class:`RpcError`.
    """
    workspace_arg: Any = (
        str(workspace_root) if isinstance(workspace_root, Path) else workspace_root
    )
    workspace = _validate_workspace(workspace_arg)
    root = _repository_root(workspace)
    explicit_base = (
        _valid_branch_name(base_branch, "baseBranch")
        if base_branch is not None
        else None
    )
    completed = _run(root, "worktree", "list", "--porcelain")
    raw_entries = _parse_porcelain(completed.stdout)
    if not raw_entries:
        raise _error("GIT_UNAVAILABLE", "no Git worktrees were reported")

    base = explicit_base or _default_base_branch(root, raw_entries)
    base_ref: str | None = None
    if base is not None:
        if _branch_exists(root, base):
            base_ref = f"refs/heads/{base}"
        else:
            # A remote-tracking base (e.g. origin/main) is valid if git can
            # resolve it; a local branch is the common case.
            verify = _run(
                root,
                "rev-parse",
                "--verify",
                "--quiet",
                f"{base}^{{commit}}",
                check=False,
            )
            if verify.returncode != 0:
                raise _error(
                    "INVALID_REQUEST", f"base branch not found: {base}", -32602
                )
            base_ref = base

    worktrees: list[dict[str, Any]] = []
    for entry in raw_entries:
        raw_path = entry["path"]
        if not isinstance(raw_path, str) or "\x00" in raw_path:
            raise _error("GIT_UNAVAILABLE", "Git reported an invalid worktree path")
        try:
            path = Path(raw_path).resolve(strict=False)
        except OSError as exc:
            raise _error("GIT_UNAVAILABLE", "worktree path cannot be resolved") from exc
        branch = entry.get("branch") if isinstance(entry.get("branch"), str) else None
        detached = bool(entry.get("detached")) or branch is None
        dirty = _dirty(path)
        ahead, behind = _counts(path, base_ref, base, detached, branch)
        worktrees.append(
            {
                "path": str(path),
                "branch": branch,
                "base": base,
                "baseBranch": base,
                "ahead": ahead,
                "behind": behind,
                "detached": detached,
                "dirty": dirty,
            }
        )
    return worktrees


def worktree_list_result(
    workspace_root: str | Path,
    *,
    base_branch: str | None = None,
) -> dict[str, Any]:
    workspace_arg: Any = (
        str(workspace_root) if isinstance(workspace_root, Path) else workspace_root
    )
    workspace = _validate_workspace(workspace_arg)
    return {"worktrees": list_worktrees(workspace, base_branch=base_branch)}
