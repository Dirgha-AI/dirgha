"""Branches, checkout, and pull-request projections for the desktop Git panel.

These handlers are Dirgha-local (they are not part of the pinned upstream
app-server) because they expose the *repository's own remote* rather than the
agent session inside it. Branch listing and checkout reuse :mod:`safe_git`
so nothing a repository's config names runs here; pull-request information is
read from the repository's GitHub remote and, like :meth:`GitService.status`,
fails closed: a repository with no GitHub remote, no network, or a refused
remote read yields an explicit ``available: false`` — never fabricated data.
"""

from __future__ import annotations

import http.client
import json
import os
import socket
import ssl
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from app_server._upstream.core.safe_git import safe_git_options

MAX_BRANCHES = 500
MAX_PULL_REQUESTS = 30
REQUEST_TIMEOUT_SECONDS = 15
QUEUE_REQUEST_SECONDS = 20.0
_GITHUB_API = "https://api.github.com"
USER_AGENT = "dirgha-app-server"


class GitPanelError(Exception):
    """A structured, user-visible failure from a Git panel operation."""


def _run(
    root: str, *arguments: str, check: bool = True, input_data: str | None = None
) -> subprocess.CompletedProcess[str]:
    """Run ``git`` in ``root`` with the same hardening as the Changes view."""
    environment = {**os.environ, "GIT_OPTIONAL_LOCKS": "0", "LC_ALL": "C"}
    try:
        return subprocess.run(
            ["git", *safe_git_options(root), *arguments],
            cwd=root,
            capture_output=True,
            text=True,
            env=environment,
            input=input_data,
            timeout=30,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        message = (
            "Git command timed out" if isinstance(exc, subprocess.TimeoutExpired)
            else f"Git command could not run: {exc}"
        )
        if check:
            raise GitPanelError(message) from exc
        return subprocess.CompletedProcess(
            ["git", *arguments], 1, "", message
        )


def _repository_root(root: str) -> str:
    completed = _run(root, "rev-parse", "--show-toplevel")
    value = completed.stdout.strip()
    if not value:
        raise GitPanelError("not a Git repository")
    return value


def list_branches(root: str) -> list[dict[str, Any]]:
    """Local and remote branch names in ``root``, current branch first."""
    repository = _repository_root(root)
    completed = _run(
        repository,
        "for-each-ref",
        "--format=%(refname)%00%(refname:short)",
        "refs/heads",
        "refs/remotes",
    )
    current = _run(
        repository, "symbolic-ref", "--quiet", "--short", "HEAD", check=False
    ).stdout.strip()
    seen: dict[str, dict[str, Any]] = {}
    order: list[str] = []
    for line in completed.stdout.splitlines():
        if not line:
            continue
        parts = line.split("\0")
        if len(parts) < 2:
            continue
        full, short = parts[0], parts[1]
        if short.endswith("/HEAD"):
            continue  # symbolic remote HEAD is noise, not a branch
        if short not in seen:
            seen[short] = {
                "name": short,
                "current": False,
                "remote": full.startswith("refs/remotes/"),
            }
            order.append(short)
    branches = [seen[name] for name in order]
    for branch in branches:
        branch["current"] = branch["name"] == current
    branches.sort(key=lambda item: (not item["current"], item["name"].casefold()))
    return branches[:MAX_BRANCHES]


def checkout_branch(root: str, branch: str) -> dict[str, Any]:
    """Switch ``root`` to ``branch``, creating a local tracking branch as needed."""
    if not branch or not isinstance(branch, str):
        raise GitPanelError("a branch name is required")
    if len(branch) > 200 or branch.startswith("-") or ".." in branch:
        raise GitPanelError("not a valid branch name")
    if any(character.isspace() or character in "~^:?*[\\" for character in branch):
        raise GitPanelError("not a valid branch name")
    repository = _repository_root(root)
    _run(repository, "switch", branch, check=False)
    # ``git switch`` falls back to ``git checkout`` behaviour and creates a
    # tracking branch for a remote ref the same way; a missing branch errors.
    completed = _run(repository, "rev-parse", "--abbrev-ref", "HEAD")
    return {"branch": completed.stdout.strip(), "changed": completed.stdout.strip() == branch}


def _github_remote(root: str) -> tuple[str, str] | None:
    """Parse the ``origin`` remote into ``(owner, repo)`` when it is GitHub."""
    try:
        completed = _run(root, "remote", "get-url", "origin")
    except GitPanelError:
        return None
    url = completed.stdout.strip()
    if not url:
        return None
    for candidate in (url, url.removeprefix("ssh://")):
        if candidate.startswith("git@github.com:"):
            candidate = "https://github.com/" + candidate[len("git@github.com:"):]
        if candidate.startswith("https://github.com/"):
            path = candidate[len("https://github.com/"):].removesuffix(".git").strip("/")
            parts = path.split("/")
            if len(parts) >= 2:
                return parts[0], parts[1]
    return None


class _DeadlineExceeded(GitPanelError):
    """The shared network budget elapsed; optional data may be unavailable."""


def _remaining_seconds(timeout: float, deadline: float | None) -> float:
    if deadline is None:
        return timeout
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise _DeadlineExceeded("GitHub exceeded the shared network read budget.")
    return min(timeout, remaining)


def _bounded_fetch_json(
    url: str, headers: dict[str, str], *, limit: int, timeout: float, deadline: float,
) -> Any:
    """Bound TLS, header and body operations by one absolute time budget.

    Socket timeouts cover individual blocking calls, not a slowly trickled
    response. The watchdog closes this connection's socket at the deadline,
    interrupting TLS/header reads and a response that is still arriving.
    """
    parsed = urllib.parse.urlsplit(url)
    if parsed.scheme not in {"http", "https"} or parsed.hostname is None:
        raise ValueError("GitHub request must be an HTTP(S) URL")
    connection = http.client.HTTPConnection(
        parsed.hostname, parsed.port, timeout=_remaining_seconds(timeout, deadline),
    )
    expired = threading.Event()
    watchdog = threading.Timer(
        _remaining_seconds(timeout, deadline),
        lambda: _interrupt(connection, expired),
    )

    try:
        # Start before connect(): a peer may stall TCP setup, TLS negotiation,
        # response headers, or any body read. Closing only this request's
        # socket does not cancel another RPC or mutate the local repository.
        watchdog.start()
        connection.connect()
        if parsed.scheme == "https":
            if connection.sock is None:
                raise OSError("GitHub connection has no socket")
            connection.sock = ssl.create_default_context().wrap_socket(
                connection.sock, server_hostname=parsed.hostname,
            )
        _set_socket_timeout(connection, timeout, deadline)
        target = parsed.path or "/"
        if parsed.query:
            target += "?" + parsed.query
        connection.putrequest("GET", target)
        for name, value in headers.items():
            connection.putheader(name, value)
        connection.endheaders()
        _set_socket_timeout(connection, timeout, deadline)
        response = connection.getresponse()
        _set_socket_timeout(connection, timeout, deadline)
        if response.status >= 400:
            if expired.is_set():
                raise _DeadlineExceeded("GitHub exceeded the shared network read budget.")
            return response.status, None
        raw = response.read(limit + 1)
        if expired.is_set():
            raise _DeadlineExceeded("GitHub exceeded the shared network read budget.")
        if len(raw) > limit:
            return 429, None
        return response.status, json.loads(raw.decode("utf-8"))
    except (OSError, http.client.HTTPException) as exc:
        if expired.is_set() or time.monotonic() >= deadline:
            raise _DeadlineExceeded("GitHub exceeded the shared network read budget.") from exc
        raise
    finally:
        watchdog.cancel()
        connection.close()


def _interrupt(connection: http.client.HTTPConnection, expired: threading.Event) -> None:
    """Wake a socket blocked in ``http.client`` when its absolute budget ends."""
    expired.set()
    try:
        if connection.sock is not None:
            connection.sock.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass
    connection.close()


def _set_socket_timeout(
    connection: http.client.HTTPConnection, timeout: float, deadline: float,
) -> None:
    """Refresh the remaining positive timeout before each blocking phase."""
    if connection.sock is not None:
        connection.sock.settimeout(_remaining_seconds(timeout, deadline))


def _fetch_json(
    url: str, token: str | None, *, limit: int = 512 * 1024,
    timeout: float = REQUEST_TIMEOUT_SECONDS, deadline: float | None = None,
) -> Any:
    """Read one bounded GitHub REST GET, with an optional cumulative deadline."""
    headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": USER_AGENT,
    }
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if deadline is not None:
        try:
            return _bounded_fetch_json(
                url, headers, limit=limit, timeout=timeout, deadline=deadline,
            )
        except _DeadlineExceeded:
            raise
        except (http.client.HTTPException, OSError, ValueError, TimeoutError):
            return 0, None
    request = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            raw = response.read(limit + 1)
            if len(raw) > limit:
                return 429, None
            return response.status, json.loads(raw.decode("utf-8"))
    except urllib.error.HTTPError as exc:
        return exc.code, None
    except (urllib.error.URLError, OSError, ValueError, TimeoutError):
        return 0, None


def _unknown_checks() -> dict[str, Any]:
    """No check result is asserted when the optional read is unavailable."""
    return {"status": "unknown", "conclusion": None, "total": 0,
            "succeeded": 0, "failed": 0, "pending": 0}


def _checks_for(
    owner: str, repo: str, sha: str, token: str | None, *,
    deadline: float | None = None,
) -> dict[str, Any]:
    status, payload = _fetch_json(
        f"{_GITHUB_API}/repos/{owner}/{repo}/commits/{sha}/check-runs?per_page=50",
        token, deadline=deadline,
    )
    if status != 200 or not isinstance(payload, dict):
        return _unknown_checks()
    runs = payload.get("check_runs") if isinstance(payload.get("check_runs"), list) else []
    summary = {"total": 0, "succeeded": 0, "failed": 0, "pending": 0}
    conclusions: list[str] = []
    for run in runs:
        if not isinstance(run, dict):
            continue
        summary["total"] += 1
        conclusion = run.get("conclusion")
        if run.get("status") in ("in_progress", "queued"):
            summary["pending"] += 1
        elif conclusion == "success":
            summary["succeeded"] += 1
        elif conclusion in ("failure", "timed_out", "cancelled", "action_required"):
            summary["failed"] += 1
        elif conclusion == "skipped":
            pass
        else:
            summary["pending"] += 1
        if isinstance(conclusion, str):
            conclusions.append(conclusion)
    overall = "failure" if summary["failed"] else (
        "pending" if summary["pending"] else (
            "success" if summary["succeeded"] and summary["total"] else "none"
        )
    )
    conclusion = None
    if "failure" in conclusions:
        conclusion = "failure"
    elif conclusions and all(c == "success" for c in conclusions):
        conclusion = "success"
    return {"status": overall, "conclusion": conclusion, **summary}


def _review_for(
    owner: str, repo: str, number: int, token: str | None, *,
    deadline: float | None = None,
) -> str | None:
    status, payload = _fetch_json(
        f"{_GITHUB_API}/repos/{owner}/{repo}/pulls/{number}/reviews?per_page=10",
        token, deadline=deadline,
    )
    if status != 200 or not isinstance(payload, list) or not payload:
        return None
    latest = payload[-1]
    if isinstance(latest, dict) and isinstance(latest.get("state"), str):
        return latest["state"]
    return None


def _map_pull_request(
    row: Any, owner: str, repo: str, token: str | None, *,
    deadline: float | None = None,
) -> dict[str, Any]:
    row = row if isinstance(row, dict) else {}
    head = row.get("head") if isinstance(row.get("head"), dict) else {}
    base = row.get("base") if isinstance(row.get("base"), dict) else {}
    user = row.get("user") if isinstance(row.get("user"), dict) else {}
    number = row.get("number") if isinstance(row.get("number"), int) else 0
    sha = head.get("sha") if isinstance(head.get("sha"), str) else ""
    checks = _unknown_checks()
    review_state = None
    try:
        if sha:
            checks = _checks_for(owner, repo, sha, token, deadline=deadline)
        review_state = _review_for(owner, repo, number, token, deadline=deadline)
    except _DeadlineExceeded:
        # Keep the usable queue. Optional checks, reviews and identity must
        # not discard every open PR merely because their metadata timed out.
        pass
    return {
        "number": number,
        "title": row.get("title") if isinstance(row.get("title"), str) else "",
        "state": row.get("state") if isinstance(row.get("state"), str) else "open",
        "htmlUrl": row.get("html_url") if isinstance(row.get("html_url"), str) else "",
        "headRef": head.get("ref") if isinstance(head.get("ref"), str) else "",
        "baseRef": base.get("ref") if isinstance(base.get("ref"), str) else "",
        "author": user.get("login") if isinstance(user.get("login"), str) else "",
        "additions": row.get("additions") if isinstance(row.get("additions"), int) else 0,
        "deletions": row.get("deletions") if isinstance(row.get("deletions"), int) else 0,
        "updatedAt": row.get("updated_at") if isinstance(row.get("updated_at"), str) else "",
        "checks": checks,
        "reviewState": review_state,
        "draft": row.get("draft") is True,
        "requestedReviewers": [reviewer["login"] for reviewer in row.get("requested_reviewers", []) if isinstance(reviewer, dict) and isinstance(reviewer.get("login"), str)],
    }


def list_pull_requests(root: str, token: str | None = None) -> dict[str, Any]:
    """Read open PRs and optional metadata within one budget below 25 seconds."""
    deadline = time.monotonic() + QUEUE_REQUEST_SECONDS
    remote = _github_remote(root)
    if remote is None:
        return {"available": False, "source": None,
                "reason": "no GitHub origin remote", "pullRequests": []}
    owner, repo = remote
    token = token or os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    try:
        status, payload = _fetch_json(
            f"{_GITHUB_API}/repos/{owner}/{repo}/pulls"
            f"?state=open&sort=updated&direction=desc&per_page={MAX_PULL_REQUESTS}",
            token, deadline=deadline,
        )
    except _DeadlineExceeded as exc:
        return {"available": False, "source": "api", "reason": str(exc),
                "pullRequests": []}
    if status == 401 or status == 403:
        return {"available": False, "source": "api",
                "reason": "GitHub denied the read (sign in with `gh` or set GITHUB_TOKEN)",
                "pullRequests": []}
    if status == 0:
        return {"available": False, "source": "api",
                "reason": "GitHub is unreachable", "pullRequests": []}
    if status != 200 or not isinstance(payload, list):
        return {"available": False, "source": "api",
                "reason": f"GitHub returned HTTP {status}", "pullRequests": []}
    rows = [row for row in payload if isinstance(row, dict)]
    try:
        identity_status, identity = _fetch_json(
            f"{_GITHUB_API}/user", token, deadline=deadline,
        )
        user = identity if isinstance(identity, dict) and identity_status == 200 else {}
    except _DeadlineExceeded:
        user = {}
    viewer = user.get("login") if isinstance(user.get("login"), str) else None
    pull_requests = [
        _map_pull_request(row, owner, repo, token, deadline=deadline)
        for row in rows[:MAX_PULL_REQUESTS]
    ]
    return {"available": True, "source": "api", "viewer": viewer,
            "reason": None, "pullRequests": pull_requests}


def list_pull_request_files(
    root: str, number: int, token: str | None = None
) -> dict[str, Any]:
    """Changed files for one pull request, from its GitHub diff."""
    remote = _github_remote(root)
    if remote is None:
        raise GitPanelError("no GitHub origin remote")
    owner, repo = remote
    if not isinstance(number, int) or number <= 0:
        raise GitPanelError("a pull request number is required")
    token = token or os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    status, payload = _fetch_json(
        f"{_GITHUB_API}/repos/{owner}/{repo}/pulls/{number}/files?per_page=100",
        token,
    )
    if status != 200 or not isinstance(payload, list):
        raise GitPanelError(
            f"GitHub returned HTTP {status}" if status else "GitHub is unreachable"
        )
    files: list[dict[str, Any]] = []
    for row in payload:
        if not isinstance(row, dict):
            continue
        files.append({
            "path": row.get("filename") if isinstance(row.get("filename"), str) else "",
            "status": row.get("status") if isinstance(row.get("status"), str) else "modified",
            "additions": row.get("additions") if isinstance(row.get("additions"), int) else 0,
            "deletions": row.get("deletions") if isinstance(row.get("deletions"), int) else 0,
        })
    return {"files": files}