"""Unit tests for the git panel projections."""

from __future__ import annotations

import subprocess

import pytest

from app_server import git_panel


class FakeRun:
    """Stands in for :func:`git_panel._run` with a scripted git surface."""

    def __init__(self, responses: dict[str, tuple[int, str, str]]) -> None:
        self.responses = responses
        self.calls: list[list[str]] = []

    def __call__(self, root: str, *arguments: str, check: bool = True):
        self.calls.append(list(arguments))
        key = " ".join(arguments)
        if key in self.responses:
            code, out, err = self.responses[key]
            return subprocess.CompletedProcess(["git", *arguments], code, out, err)
        return subprocess.CompletedProcess(["git", *arguments], 0, "", "")


def test_list_branches_marks_current_and_remote(monkeypatch: pytest.MonkeyPatch) -> None:
    run = FakeRun({
        "rev-parse --show-toplevel": (0, "/repo\n", ""),
        "for-each-ref --format=%(refname)%00%(refname:short) refs/heads refs/remotes": (
            0,
            "refs/heads/main\0main\n"
            "refs/remotes/origin/main\0origin/main\n"
            "refs/heads/feat/x\0feat/x\n"
            "refs/remotes/origin/HEAD\0origin/HEAD\n",
            "",
        ),
        "symbolic-ref --quiet --short HEAD": (0, "main\n", ""),
    })
    monkeypatch.setattr(git_panel, "_run", run)
    branches = git_panel.list_branches("/repo")
    assert branches[0] == {"name": "main", "current": True, "remote": False}
    names = {(branch["name"], branch["current"], branch["remote"]) for branch in branches}
    assert ("feat/x", False, False) in names
    assert ("origin/main", False, True) in names
    # origin/HEAD is dropped as symbolic noise.
    assert not any(name == "origin/HEAD" for name, _, _ in names)


def test_list_branches_not_a_repository(monkeypatch: pytest.MonkeyPatch) -> None:
    run = FakeRun({"rev-parse --show-toplevel": (1, "", "not a repo")})
    monkeypatch.setattr(git_panel, "_run", run)
    with pytest.raises(git_panel.GitPanelError, match="not a Git repository"):
        git_panel.list_branches("/repo")


def test_checkout_branch_switches(monkeypatch: pytest.MonkeyPatch) -> None:
    run = FakeRun({
        "rev-parse --show-toplevel": (0, "/repo\n", ""),
        "switch feat/x": (0, "", ""),
        "rev-parse --abbrev-ref HEAD": (0, "feat/x\n", ""),
    })
    monkeypatch.setattr(git_panel, "_run", run)
    result = git_panel.checkout_branch("/repo", "feat/x")
    assert result == {"branch": "feat/x", "changed": True}
    assert "switch feat/x" in [" ".join(call) for call in run.calls]


def test_checkout_branch_rejects_invalid_names(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(git_panel, "_run", FakeRun({}))
    for value in ("", "-evil", "a..b", "a b", "x:y", "x~y"):
        with pytest.raises(git_panel.GitPanelError, match="branch name"):
            git_panel.checkout_branch("/repo", value)


def test_github_remote_parses_ssh_form(monkeypatch: pytest.MonkeyPatch) -> None:
    run = FakeRun({
        "remote get-url origin": (0, "git@github.com:Dirgha-AI/dirgha.git\n", ""),
    })
    monkeypatch.setattr(git_panel, "_run", run)
    assert git_panel._github_remote("/repo") == ("Dirgha-AI", "dirgha")


def test_github_remote_none_without_github(monkeypatch: pytest.MonkeyPatch) -> None:
    run = FakeRun({"remote get-url origin": (0, "https://gitlab.com/x/y.git\n", "")})
    monkeypatch.setattr(git_panel, "_run", run)
    assert git_panel._github_remote("/repo") is None


def test_list_pull_requests_unavailable_without_remote(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(git_panel, "_github_remote", lambda root: None)
    result = git_panel.list_pull_requests("/repo", token=None)
    assert result["available"] is False
    assert result["pullRequests"] == []
    assert result["reason"] == "no GitHub origin remote"


def test_list_pull_requests_maps_summary(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(git_panel, "_github_remote", lambda root: ("o", "r"))
    payload = [{
        "number": 7,
        "title": "Add git panel",
        "state": "open",
        "html_url": "https://github.com/o/r/pull/7",
        "head": {"ref": "feat/git", "sha": "abc123"},
        "base": {"ref": "main"},
        "user": {"login": "alice"},
        "requested_reviewers": [{"login": "bob"}],
        "additions": 12,
        "deletions": 3,
        "updated_at": "2026-12-20T00:00:00Z",
    }]
    monkeypatch.setattr(
        git_panel,
        "_fetch_json",
        lambda url, token: (200, {"login": "alice"} if url.endswith("/user") else payload if "pulls?" in url and "/files" not in url else []),
    )
    monkeypatch.setattr(
        git_panel,
        "_checks_for",
        lambda *a: {"status": "success", "conclusion": "success", "total": 2,
                    "succeeded": 2, "failed": 0, "pending": 0},
    )
    monkeypatch.setattr(git_panel, "_review_for", lambda *a: "APPROVED")
    result = git_panel.list_pull_requests("/repo", token=None)
    assert result["available"] is True
    pr = result["pullRequests"][0]
    assert pr["number"] == 7
    assert pr["title"] == "Add git panel"
    assert pr["state"] == "open"
    assert pr["checks"]["conclusion"] == "success"
    assert pr["reviewState"] == "APPROVED"
    assert pr["requestedReviewers"] == ["bob"]
    assert result["viewer"] == "alice"


def test_list_pull_requests_denied_by_github(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(git_panel, "_github_remote", lambda root: ("o", "r"))
    monkeypatch.setattr(git_panel, "_fetch_json", lambda url, token: (403, None))
    result = git_panel.list_pull_requests("/repo", token=None)
    assert result["available"] is False
    assert "denied" in result["reason"]


def test_pull_request_queue_asks_for_open_prs(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(git_panel, "_github_remote", lambda root: ("o", "r"))
    urls = []

    def fetch(url, token):
        urls.append(url)
        return 200, []

    monkeypatch.setattr(git_panel, "_fetch_json", fetch)
    assert git_panel.list_pull_requests("/repo")["pullRequests"] == []
    assert "state=open" in urls[0]
    assert "state=all" not in urls[0]


def test_list_pull_request_files(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(git_panel, "_github_remote", lambda root: ("o", "r"))
    files = [
        {"filename": "desktop/App.tsx", "status": "modified", "additions": 4, "deletions": 1},
        {"filename": "app_server/git_panel.py", "status": "added", "additions": 300, "deletions": 0},
    ]
    monkeypatch.setattr(git_panel, "_fetch_json", lambda url, token: (200, files))
    result = git_panel.list_pull_request_files("/repo", 7, token=None)
    assert result["files"][0]["path"] == "desktop/App.tsx"
    assert result["files"][1]["status"] == "added"


def test_list_pull_request_files_rejects_missing_repo(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(git_panel, "_github_remote", lambda root: None)
    with pytest.raises(git_panel.GitPanelError, match="no GitHub origin remote"):
        git_panel.list_pull_request_files("/repo", 7)