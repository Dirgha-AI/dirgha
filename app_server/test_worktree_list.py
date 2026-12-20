"""Tests for the read-only git/worktree/list RPC and module."""

from __future__ import annotations

import io
import subprocess
from pathlib import Path

import pytest

from app_server import AppServer, ArtifactStore, RpcError
from app_server.errors import UNSUPPORTED_METHOD_CODE
from app_server import worktree_list


def _git(cwd: Path, *arguments: str) -> subprocess.CompletedProcess[str]:
    completed = subprocess.run(
        ["git", *arguments], cwd=cwd, capture_output=True, text=True, check=True
    )
    return completed


def _repo(tmp_path: Path, name: str = "repo") -> Path:
    root = tmp_path / name
    root.mkdir()
    _git(root, "init", "-b", "main")
    _git(root, "config", "user.email", "test@example.invalid")
    _git(root, "config", "user.name", "Dirgha Test")
    (root / "README.md").write_text("initial\n", encoding="utf-8")
    _git(root, "add", "README.md")
    _git(root, "commit", "-m", "initial")
    return root


@pytest.fixture()
def repo(tmp_path):
    return _repo(tmp_path)


def test_lists_main_and_linked_worktree_without_sessions(tmp_path, repo):
    feature = tmp_path / "feature"
    _git(repo, "worktree", "add", "-b", "feature", str(feature))
    (feature / "second.txt").write_text("two\n", encoding="utf-8")
    _git(feature, "add", "second.txt")
    _git(feature, "commit", "-m", "second")
    (feature / "dirty.txt").write_text("uncommitted\n", encoding="utf-8")

    entries = worktree_list.list_worktrees(str(repo))
    by_path = {entry["path"]: entry for entry in entries}
    main = by_path[str(repo.resolve())]
    linked = by_path[str(feature.resolve())]

    assert main["branch"] == "main"
    assert main["base"] == "main" and main["baseBranch"] == "main"
    assert main["ahead"] == 0 and main["behind"] == 0
    assert main["dirty"] is False
    assert main["detached"] is False

    assert linked["branch"] == "feature"
    assert linked["base"] == "main" and linked["baseBranch"] == "main"
    assert linked["ahead"] == 1 and linked["behind"] == 0
    assert linked["dirty"] is True
    assert linked["detached"] is False


def test_behind_count_and_detached_worktree(tmp_path, repo):
    feature = tmp_path / "feature"
    _git(repo, "worktree", "add", "-b", "feature", str(feature))
    (repo / "later.txt").write_text("later\n", encoding="utf-8")
    _git(repo, "add", "later.txt")
    _git(repo, "commit", "-m", "later on main")
    detached = tmp_path / "detached"
    _git(repo, "worktree", "add", "--detach", str(detached), "HEAD")

    entries = {
        entry["path"]: entry
        for entry in worktree_list.list_worktrees(str(repo))
    }
    feature_entry = entries[str(feature.resolve())]
    assert feature_entry["behind"] == 1 and feature_entry["ahead"] == 0
    detached_entry = entries[str(detached.resolve())]
    assert detached_entry["branch"] is None
    assert detached_entry["detached"] is True


def test_explicit_base_branch_and_missing_base(tmp_path, repo):
    feature = tmp_path / "feature"
    _git(repo, "worktree", "add", "-b", "feature", str(feature))
    entries = worktree_list.list_worktrees(str(repo), base_branch="main")
    assert all(entry["base"] == "main" for entry in entries)
    with pytest.raises(RpcError) as caught:
        worktree_list.list_worktrees(str(repo), base_branch="does-not-exist")
    assert caught.value.data["code"] == "INVALID_REQUEST"


def test_rejects_non_repo_missing_and_traversal_paths(tmp_path, repo):
    missing = tmp_path / "missing"
    with pytest.raises(RpcError) as caught:
        worktree_list.list_worktrees(str(missing))
    assert caught.value.code == -32602
    assert caught.value.data["code"] == "INVALID_REQUEST"

    outside = tmp_path / "outside"
    outside.mkdir()
    with pytest.raises(RpcError) as caught:
        worktree_list.list_worktrees(str(outside))
    assert caught.value.data["code"] == "GIT_UNAVAILABLE"

    with pytest.raises(RpcError) as caught:
        worktree_list.list_worktrees(str(repo / ".." / "other"))
    assert caught.value.data["code"] == "INVALID_REQUEST"

    # A subdirectory is not the repository root and is refused.
    with pytest.raises(RpcError) as caught:
        worktree_list.list_worktrees(str(repo / "sub"))
    assert caught.value.data["code"] == "INVALID_REQUEST"


def test_argv_only_and_timeout(monkeypatch, repo):
    calls = []
    original = subprocess.run

    def recording(args, **kwargs):
        calls.append((args, kwargs))
        return original(args, **kwargs)

    monkeypatch.setattr(worktree_list.subprocess, "run", recording)
    worktree_list.list_worktrees(str(repo))
    assert calls
    for args, kwargs in calls:
        assert isinstance(args, list)
        assert args[0] == "git"
        assert "shell" not in kwargs
        assert kwargs.get("timeout") in {worktree_list.GIT_TIMEOUT_SECONDS, 30}

    def timed_out(args, **kwargs):
        raise subprocess.TimeoutExpired(args, kwargs.get("timeout"))

    monkeypatch.setattr(worktree_list.subprocess, "run", timed_out)
    with pytest.raises(RpcError) as caught:
        worktree_list.list_worktrees(str(repo))
    assert caught.value.data["code"] == "GIT_UNAVAILABLE"
    assert "timed out" in str(caught.value)


def test_rpc_lists_worktrees_without_upstream(tmp_path, repo):
    server = AppServer(
        ArtifactStore(tmp_path / "artifacts"),
        io.StringIO(),
        enable_upstream=False,
    )
    feature = tmp_path / "feature"
    _git(repo, "worktree", "add", "-b", "feature", str(feature))

    response = server.handle_request(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "git/worktree/list",
            "params": {"workspacePath": str(repo)},
        }
    )
    assert "error" not in response
    worktrees = response["result"]["worktrees"]
    assert {entry["branch"] for entry in worktrees} == {"main", "feature"}
    assert all(entry["base"] == "main" for entry in worktrees)

    bad = server.handle_request(
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "git/worktree/list",
            "params": {"workspacePath": str(repo / ".." / "escape")},
        }
    )
    assert bad["error"]["code"] == -32602
    assert bad["error"]["data"]["code"] == "INVALID_REQUEST"

    no_params = server.handle_request(
        {
            "jsonrpc": "2.0",
            "id": 3,
            "method": "git/worktree/list",
            "params": {},
        }
    )
    assert no_params["error"]["code"] == -32602
    assert no_params["error"]["data"]["code"] == "INVALID_REQUEST"
