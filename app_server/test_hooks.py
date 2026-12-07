import io
import json

import pytest

from app_server import AppServer, ArtifactStore, HooksStore


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    text = value if isinstance(value, str) else json.dumps(value)
    path.write_text(text, encoding="utf-8")


@pytest.fixture()
def home(tmp_path):
    return tmp_path / "home"


@pytest.fixture()
def workspace(tmp_path):
    return tmp_path / "workspace"


def user_config(home, hooks):
    write_json(home / ".dirgha" / "config.json", {"hooks": hooks})


def project_config(workspace, hooks):
    write_json(workspace / ".dirgha" / "config.json", {"hooks": hooks})


def trust(home, *roots):
    write_json(home / ".dirgha" / "trusted-projects.json", list(roots))


def test_user_only_without_workspace(home):
    user_config(
        home,
        {
            "before_turn": [{"command": "echo start"}],
            "after_tool_call": [{"command": "./audit.sh", "matcher": "fs_write"}],
        },
    )
    result = HooksStore(home_dir=home).list()
    assert result["events"] == [
        "before_turn",
        "after_turn",
        "before_tool_call",
        "after_tool_call",
    ]
    assert result["hooks"]["before_turn"] == [
        {"command": "echo start", "origin": "user"}
    ]
    assert result["hooks"]["after_tool_call"] == [
        {"command": "./audit.sh", "matcher": "fs_write", "origin": "user"}
    ]
    assert result["hooks"]["after_turn"] == []
    assert result["projectHooksDisabledDueToTrust"] is False
    assert result["userConfigPath"] == str(home / ".dirgha" / "config.json")
    assert result["projectConfigPath"] is None


def test_malformed_entries_dropped(home):
    user_config(
        home,
        {
            "before_turn": [
                {"command": "ok"},
                {"matcher": "no command"},
                {"command": 42},
                "plain string",
                {"command": "also ok", "matcher": 7},
            ],
            "after_turn": "not a list",
            "custom_event": [{"command": "extra"}],
        },
    )
    result = HooksStore(home_dir=home).list()
    assert result["hooks"]["before_turn"] == [
        {"command": "ok", "origin": "user"},
        {"command": "also ok", "origin": "user"},
    ]
    assert "after_turn" in result["hooks"]
    assert result["hooks"]["after_turn"] == []
    assert result["hooks"]["custom_event"] == [
        {"command": "extra", "origin": "user"}
    ]


def test_trusted_project_overlays_per_event(home, workspace):
    user_config(
        home,
        {
            "before_turn": [{"command": "user-start"}],
            "after_turn": [{"command": "user-end"}],
        },
    )
    project_config(
        workspace,
        {
            "before_turn": [{"command": "project-start"}],
            "before_tool_call": [{"command": "./check.sh", "matcher": "shell"}],
        },
    )
    trust(home, str(workspace))
    result = HooksStore(home_dir=home, workspace_dir=workspace).list()
    assert result["hooks"]["before_turn"] == [
        {"command": "project-start", "origin": "project"}
    ]
    assert result["hooks"]["after_turn"] == [
        {"command": "user-end", "origin": "user"}
    ]
    assert result["hooks"]["before_tool_call"] == [
        {"command": "./check.sh", "matcher": "shell", "origin": "project"}
    ]
    assert result["projectHooksDisabledDueToTrust"] is False
    assert result["projectConfigPath"] == str(
        workspace / ".dirgha" / "config.json"
    )


def test_trusted_empty_project_array_shadows_user(home, workspace):
    user_config(home, {"before_turn": [{"command": "user-start"}]})
    project_config(workspace, {"before_turn": []})
    trust(home, str(workspace))
    result = HooksStore(home_dir=home, workspace_dir=workspace).list()
    assert result["hooks"]["before_turn"] == []


def test_untrusted_project_excluded_and_flagged(home, workspace):
    user_config(home, {"before_turn": [{"command": "user-start"}]})
    project_config(workspace, {"before_turn": [{"command": "project-start"}]})
    result = HooksStore(home_dir=home, workspace_dir=workspace).list()
    assert result["hooks"]["before_turn"] == [
        {"command": "user-start", "origin": "user"}
    ]
    assert result["projectHooksDisabledDueToTrust"] is True


def test_untrusted_project_without_hooks_key_is_not_flagged(home, workspace):
    write_json(workspace / ".dirgha" / "config.json", {"model": "x"})
    result = HooksStore(home_dir=home, workspace_dir=workspace).list()
    assert result["projectHooksDisabledDueToTrust"] is False
    assert result["hooks"]["before_turn"] == []


def test_malformed_trust_store_trusts_nobody(home, workspace):
    user_config(home, {"before_turn": [{"command": "user-start"}]})
    project_config(workspace, {"before_turn": [{"command": "project-start"}]})
    write_json(home / ".dirgha" / "trusted-projects.json", "{nope")
    result = HooksStore(home_dir=home, workspace_dir=workspace).list()
    assert result["hooks"]["before_turn"] == [
        {"command": "user-start", "origin": "user"}
    ]
    assert result["projectHooksDisabledDueToTrust"] is True


def test_malformed_and_missing_configs_are_empty(home, workspace):
    write_json(home / ".dirgha" / "config.json", "{not json")
    write_json(workspace / ".dirgha" / "config.json", "[1, 2]")
    result = HooksStore(home_dir=home, workspace_dir=workspace).list()
    assert result["hooks"] == {
        "before_turn": [],
        "after_turn": [],
        "before_tool_call": [],
        "after_tool_call": [],
    }
    assert result["projectHooksDisabledDueToTrust"] is False

    missing = HooksStore(home_dir=tmp_missing(home), workspace_dir=workspace).list()
    assert missing["hooks"]["before_turn"] == []
    assert missing["projectHooksDisabledDueToTrust"] is False


def tmp_missing(home):
    return home.parent / "no-such-home"


def test_dispatch_user_only_and_ignores_caller_paths(home, workspace, tmp_path):
    user_config(home, {"after_turn": [{"command": "echo done"}]})
    project_config(workspace, {"after_turn": [{"command": "project-done"}]})
    server = AppServer(
        ArtifactStore(tmp_path / "artifacts"),
        io.StringIO(),
        hooks_home_dir=home,
    )
    response = server.handle_request(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "hooks/list",
            "params": {
                "workspacePath": str(workspace),
                "path": "/etc",
                "projectId": "whatever",
            },
        }
    )
    result = response["result"]
    assert result["hooks"]["after_turn"] == [
        {"command": "echo done", "origin": "user"}
    ]
    # No server-resolved workspace in v1: nothing is read from the
    # caller's path, and the trust flag stays honestly false.
    assert result["projectConfigPath"] is None
    assert result["projectHooksDisabledDueToTrust"] is False
