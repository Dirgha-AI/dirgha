"""Integration tests for the pinned upstream desktop RPC runtime.

These tests require the optional upstream dependencies. They run with the
pinned ``deepcode-sidecar`` or ``deepcode-spike`` environment; local-only tests
do not import this module's runtime fixtures.
"""

from __future__ import annotations

import io
import json
import os
import subprocess
from importlib.resources import files
from pathlib import Path

import pytest

pytest.importorskip("pydantic")
pytest.importorskip("yaml")
pytest.importorskip("httpx")
pytest.importorskip("loguru")

from app_server import AppServer, ArtifactStore, PluginCatalog  # noqa: E402
from app_server.server import UPSTREAM_METHODS  # noqa: E402

INITIALIZE_PARAMS = {
    "protocolVersion": "1.0",
    "clientInfo": {"name": "dirgha-test", "version": "1", "surface": "desktop"},
}


@pytest.fixture()
def server(tmp_path):
    app = AppServer(
        ArtifactStore(tmp_path / "artifacts"),
        io.StringIO(),
        state_dir=tmp_path / "state",
    )
    try:
        yield app
    finally:
        app.close()


def rpc(server, method, params=None):
    response = server.handle_request(
        {
            "jsonrpc": "2.0",
            "id": method,
            "method": method,
            "params": params or {},
        }
    )
    assert response is not None
    assert "error" not in response, response
    return response["result"]


def rpc_error(server, method, params=None):
    response = server.handle_request(
        {
            "jsonrpc": "2.0",
            "id": method,
            "method": method,
            "params": params or {},
        }
    )
    assert response is not None
    error = response["error"]
    assert error["code"] != -32004, response
    assert error["data"]["code"], response
    return error


def add_project(server, workspace: Path, name: str = "test-project") -> dict:
    return rpc(
        server,
        "project/add",
        {
            "path": str(workspace),
            "displayName": name,
            "trustState": "trusted",
        },
    )["project"]


def start_thread(server, project_id: str, workspace: Path) -> dict:
    return rpc(
        server,
        "thread/start",
        {
            "projectId": project_id,
            "title": "test thread",
            "workspacePath": str(workspace),
        },
    )["thread"]


def git(args: list[str], cwd: Path) -> None:
    subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True)


def make_git_workspace(path: Path) -> None:
    path.mkdir(parents=True)
    git(["git", "init"], path)
    git(["git", "config", "user.email", "test@example.invalid"], path)
    git(["git", "config", "user.name", "Dirgha Test"], path)
    (path / "README.md").write_text("initial\n", encoding="utf-8")
    (path / "package.json").write_text(
        json.dumps({"name": "fixture", "private": True, "scripts": {"test": "echo ok"}}),
        encoding="utf-8",
    )
    git(["git", "add", "README.md", "package.json"], path)
    git(["git", "commit", "-m", "fixture"], path)


def test_initialize_and_vendored_resource_namespaces(server):
    initialized = rpc(server, "initialize", INITIALIZE_PARAMS)
    assert initialized["protocolVersion"] == "1.0"
    assert initialized["capabilities"]["requestRetry"]
    assert set(UPSTREAM_METHODS).issubset(initialized["capabilities"]["methods"])

    presets = rpc(server, "mcp/presets")
    assert presets["presets"]
    assert presets["sourceRevision"]

    runtime = server._upstream
    assert runtime is not None
    expected_prompt = (
        files("app_server._upstream.core.application.goal_prompts")
        .joinpath("continuation.md")
        .read_text(encoding="utf-8")
        .strip()
    )
    assert runtime._application.goals._continuation_template == expected_prompt
    assert "{{OBJECTIVE}}" in expected_prompt


def test_catalog_project_provider_and_extension_domains(server, tmp_path):
    rpc(server, "initialize", INITIALIZE_PARAMS)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    project = add_project(server, workspace)
    project_id = project["id"]

    assert any(item["id"] == project_id for item in rpc(server, "project/list")["projects"])
    assert rpc(server, "project/update", {"projectId": project_id, "displayName": "renamed"})[
        "project"
    ]["displayName"] == "renamed"
    assert rpc(server, "directory/list", {"path": str(workspace)})["folders"] == []

    settings = rpc(server, "settings/read")["settings"]
    assert settings["configRevision"]
    updated = rpc(
        server,
        "settings/update",
        {
            "patch": {"agents": {"defaults": {"maxToolIterations": 7}}},
            "expectedRevision": settings["configRevision"],
        },
    )["settings"]
    assert updated["agents"]["defaults"]["maxToolIterations"] == 7

    rpc(
        server,
        "provider/upsert",
        {
            "connection": {
                "id": "manual-test",
                "label": "Manual Test",
                "template": "custom",
                "apiBase": "http://127.0.0.1:9/v1",
                "modelCatalog": "manual",
                "manualModels": ["test-model"],
                "enabled": True,
            }
        },
    )
    connections = rpc(server, "provider/list")["connections"]
    assert any(item["id"] == "manual-test" for item in connections)
    assert rpc(server, "model/list", {"connectionId": "manual-test"})["models"]
    verification = rpc(server, "provider/test", {"connectionId": "manual-test"})
    assert verification["status"] in {"error", "limited"}
    rpc_error(server, "provider/discover", {"template": "not-a-provider"})
    rpc_error(server, "provider/logout", {"connectionId": "manual-test"})
    assert rpc(server, "provider/remove", {"connectionId": "manual-test"})["removed"]

    assert "presets" in rpc(server, "preset/list", {"projectId": project_id})
    assert "skills" in rpc(server, "skills/list", {"projectId": project_id})
    assert "hooks" in rpc(server, "hooks/list", {"projectId": project_id})
    assert "servers" in rpc(server, "mcp/list")
    assert rpc(server, "mcp/presets")["presets"]
    configured = rpc(
        server,
        "mcp/upsert",
        {
            "scope": "user",
            "name": "fixture-mcp",
            "server": {
                "type": "stdio",
                "command": "python",
                "args": ["-m", "unused"],
                "enabled": False,
            },
        },
    )
    assert any(item["name"] == "fixture-mcp" for item in configured["servers"])
    rpc(server, "mcp/set-enabled", {"name": "fixture-mcp", "enabled": True})
    rpc(server, "mcp/remove", {"scope": "user", "name": "fixture-mcp"})
    rpc_error(server, "mcp/probe", {"name": "missing-mcp"})

    editor = rpc(
        server,
        "settings/update",
        {
            "patch": {
                "editor": {
                    "inlineCompletions": {
                        "enabled": True,
                        "debounceMs": 50,
                        "latencyBudgetMs": 400,
                        "maxTokens": 32,
                    }
                }
            }
        },
    )["settings"]["editor"]
    assert editor["inlineCompletions"]["enabled"] is True
    assert editor["inlineCompletions"]["debounceMs"] == 50
    assert editor["inlineCompletions"]["latencyBudgetMs"] == 400
    assert editor["inlineCompletions"]["maxTokens"] == 32

    assert "diagnostics" in rpc(server, "diagnostics/read")
    assert rpc(server, "dictation/status")["available"] is False
    rpc_error(
        server,
        "dictation/transcribe",
        {"audio": "AA==", "mimeType": "audio/wav"},
    )


def test_automation_thread_and_preset_domains(server, tmp_path):
    rpc(server, "initialize", INITIALIZE_PARAMS)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    project_id = add_project(server, workspace)["id"]
    thread = start_thread(server, project_id, workspace)
    thread_id = thread["id"]

    created = rpc(
        server,
        "automation/create",
        {
            "projectId": project_id,
            "name": "manual automation",
            "prompt": "Run the fixture",
            "scheduleKind": "manual",
            "enabled": True,
        },
    )
    automation_id = created["automation"]["id"]
    assert created["thread"]["projectId"] == project_id
    assert any(
        item["id"] == automation_id for item in rpc(server, "automation/list")["automations"]
    )
    assert rpc(server, "automation/runs", {"automationId": automation_id})["runs"] == []
    assert rpc(
        server,
        "automation/update",
        {"automationId": automation_id, "name": "renamed automation"},
    )["automation"]["name"] == "renamed automation"
    assert rpc(server, "automation/remove", {"automationId": automation_id})["removed"]

    assert any(item["id"] == thread_id for item in rpc(server, "thread/list")["threads"])
    assert rpc(server, "thread/rename", {"threadId": thread_id, "title": "renamed"})[
        "thread"
    ]["title"] == "renamed"
    fork = rpc(server, "thread/fork", {"threadId": thread_id, "title": "fork"})["thread"]
    assert rpc(server, "thread/resume", {"sessionId": fork["id"]})["thread"]["id"] == fork["id"]
    assert rpc(server, "preset/current", {"threadId": thread_id})["agentPreset"] is None
    assert rpc(server, "preset/select", {"threadId": thread_id, "agentPreset": None})[
        "agentPreset"
    ] is None
    assert rpc(server, "thread/model", {"threadId": thread_id, "model": "missing-model"})[
        "thread"
    ]["model"] == "missing-model"
    assert rpc(server, "thread/archive", {"threadId": fork["id"]})["thread"]["archivedAt"]
    assert rpc(server, "thread/delete", {"threadId": fork["id"]})["threadId"] == fork["id"]
    assert rpc(server, "thread/delete", {"threadId": thread_id})["threadId"] == thread_id


def test_workspace_file_git_test_and_event_domains(server, tmp_path):
    rpc(server, "initialize", INITIALIZE_PARAMS)
    workspace = tmp_path / "workspace"
    make_git_workspace(workspace)
    project_id = add_project(server, workspace)["id"]
    thread_id = start_thread(server, project_id, workspace)["id"]

    assert rpc(server, "file/list", {"threadId": thread_id})["entries"]
    original = rpc(server, "file/read", {"threadId": thread_id, "path": "README.md"})["file"]
    written = rpc(
        server,
        "file/write",
        {
            "threadId": thread_id,
            "path": "README.md",
            "content": "updated\n",
            "expectedSha256": original["sha256"],
        },
    )["file"]
    assert written["content"] == "updated\n"
    assert rpc(server, "file/read", {"threadId": thread_id, "path": "README.md"})[
        "file"
    ]["content"] == "updated\n"
    assert rpc(server, "git/status", {"threadId": thread_id})["status"]["entries"]
    assert rpc(server, "git/diff", {"threadId": thread_id})["files"]
    rpc_error(
        server,
        "git/discard",
        {"threadId": thread_id, "path": "README.md", "expectedRevision": "invalid"},
    )
    assert rpc(server, "test/discover", {"threadId": thread_id})["commands"]
    rpc_error(
        server,
        "test/run",
        {"threadId": thread_id, "turnId": "missing-turn", "commandId": "npm-test"},
    )
    replay = rpc(server, "event/replay", {"threadId": thread_id})
    assert replay["events"]
    assert replay["headSequence"] >= 1
    assert rpc(server, "terminal/list", {"threadId": thread_id})["terminals"] == []


def test_execution_workflow_and_approval_domains_use_upstream_errors(server):
    rpc(server, "initialize", INITIALIZE_PARAMS)
    for method, params in (
        ("approval/respond", {"approvalId": "missing", "decision": "denied"}),
        ("turn/read", {"turnId": "missing"}),
        ("turn/interrupt", {"threadId": "missing", "turnId": "missing"}),
        ("turn/retry", {"turnId": "missing"}),
        ("turn/steer", {"threadId": "missing", "messageId": "missing", "text": "x"}),
        ("turn/enqueue", {"threadId": "missing", "text": "x"}),
        ("workflow/interrupt", {"workflowRunId": "missing"}),
        ("workflow/respond", {"workflowRunId": "missing", "interactionId": "missing", "response": {}}),
        ("workflow/retry", {"workflowRunId": "missing"}),
        ("skill/read", {"projectId": "missing", "skillId": "missing"}),
    ):
        rpc_error(server, method, params)


@pytest.mark.skipif(os.name == "nt", reason="POSIX terminal lifecycle is covered on non-Windows")
def test_terminal_lifecycle_on_non_windows(server, tmp_path):
    rpc(server, "initialize", INITIALIZE_PARAMS)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    project_id = add_project(server, workspace)["id"]
    thread_id = start_thread(server, project_id, workspace)["id"]

    terminal = rpc(server, "terminal/create", {"threadId": thread_id})["terminal"]
    terminal_id = terminal["terminalId"]
    assert rpc(server, "terminal/write", {"threadId": thread_id, "terminalId": terminal_id, "data": "printf hello\n"})[
        "written"
    ] > 0
    assert isinstance(
        rpc(server, "terminal/read", {"threadId": thread_id, "terminalId": terminal_id}),
        dict,
    )
    assert rpc(
        server,
        "terminal/resize",
        {"threadId": thread_id, "terminalId": terminal_id, "columns": 120, "rows": 40},
    )["terminal"]["columns"] == 120
    assert rpc(server, "terminal/list", {"threadId": thread_id})["terminals"]
    assert rpc(server, "terminal/close", {"threadId": thread_id, "terminalId": terminal_id})[
        "accepted"
    ]


def test_peer_survives_invalid_utf8_frame(tmp_path, monkeypatch):
    monkeypatch.setenv("DEEPCODE_HOME", str(tmp_path / "original-home"))
    sink = io.StringIO()
    app = AppServer(
        ArtifactStore(tmp_path / "artifacts"),
        sink,
        plugins=PluginCatalog(tmp_path / "plugins", state_path=tmp_path / "plugins.json"),
        state_dir=tmp_path / "state",
    )
    valid = json.dumps(
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": INITIALIZE_PARAMS}
    )
    raw = b"\xff\xfe\n" + valid.encode("utf-8") + b"\n"
    try:
        app.serve(io.TextIOWrapper(io.BytesIO(raw), encoding="utf-8"))
    finally:
        app.close()
    messages = [json.loads(line) for line in sink.getvalue().splitlines()]
    responses = {message["id"]: message for message in messages if "id" in message}
    assert responses[1]["result"]["capabilities"]["requestRetry"]


def test_peer_serves_local_methods_notifications_unknown_and_shutdown(tmp_path, monkeypatch):
    original_home = str(tmp_path / "original-home")
    monkeypatch.setenv("DEEPCODE_HOME", original_home)
    sink = io.StringIO()
    plugins = PluginCatalog(tmp_path / "plugins", state_path=tmp_path / "plugins.json")
    app = AppServer(
        ArtifactStore(tmp_path / "artifacts"),
        sink,
        plugins=plugins,
        state_dir=tmp_path / "state",
    )
    requests = [
        {"jsonrpc": "2.0", "id": 0, "method": "artifact/list", "params": {}},
        {"jsonrpc": "2.0", "id": -1, "method": "project/list", "params": {}},
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": INITIALIZE_PARAMS},
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "mcp/upsert",
            "params": {
                "scope": "user",
                "name": "peer-mcp",
                "server": {"type": "stdio", "command": "python", "enabled": False},
            },
        },
        {"jsonrpc": "2.0", "id": 3, "method": "artifact/list", "params": {}},
        {"jsonrpc": "2.0", "id": 4, "method": "plugins/list", "params": {}},
        {
            "jsonrpc": "2.0",
            "id": 5,
            "method": "workflow/start",
            "params": {
                "threadId": "local-thread",
                "kind": "paper2code",
                "sourceType": "requirement",
                "source": "peer workflow",
            },
        },
        {"jsonrpc": "2.0", "id": 6, "method": "unknown/method", "params": {}},
        {"jsonrpc": "2.0", "id": 7, "method": "shutdown", "params": {}},
    ]
    try:
        app.serve(io.StringIO("\n".join(json.dumps(item) for item in requests) + "\n"))
    finally:
        app.close()

    messages = [json.loads(line) for line in sink.getvalue().splitlines()]
    responses = {message["id"]: message for message in messages if "id" in message}
    assert responses[0]["result"]["artifacts"] == []
    assert responses[-1]["error"]["code"] == -32002
    assert responses[1]["result"]["capabilities"]["requestRetry"]
    assert any(item["name"] == "peer-mcp" for item in responses[2]["result"]["servers"])
    assert responses[3]["result"]["artifacts"] == []
    assert responses[4]["result"]["plugins"] == []
    assert responses[5]["result"]["workflow"]["status"] == "completed"
    assert responses[6]["error"]["code"] == -32601
    assert responses[6]["error"]["data"]["code"] == "METHOD_NOT_FOUND"
    assert responses[7]["result"] == {"accepted": True}
    assert any(message.get("method") == "mcp.changed" for message in messages)
    assert any(message.get("method") == "workflow.started" for message in messages)
    assert any(message.get("method") == "workflow.completed" for message in messages)
    assert os.environ["DEEPCODE_HOME"] == original_home
    assert app._upstream is None


def test_runtime_restores_absent_deepcode_home(tmp_path, monkeypatch):
    from app_server.upstream import UpstreamRuntime

    monkeypatch.delenv("DEEPCODE_HOME", raising=False)
    runtime = UpstreamRuntime(tmp_path / "state")
    assert os.environ["DEEPCODE_HOME"] == str(
        (tmp_path / "state" / "deepcode-home").resolve()
    )
    runtime.close()
    assert "DEEPCODE_HOME" not in os.environ


def test_two_app_servers_keep_session_stores_and_databases_distinct(tmp_path, monkeypatch):
    original_home = str(tmp_path / "original-home")
    monkeypatch.setenv("DEEPCODE_HOME", original_home)
    first = AppServer(
        ArtifactStore(tmp_path / "first-artifacts"),
        io.StringIO(),
        state_dir=tmp_path / "first-state",
    )
    second = None
    try:
        rpc(first, "initialize", INITIALIZE_PARAMS)
        first_workspace = tmp_path / "first-workspace"
        first_workspace.mkdir()
        first_project = add_project(first, first_workspace, "first")
        start_thread(first, first_project["id"], first_workspace)

        second = AppServer(
            ArtifactStore(tmp_path / "second-artifacts"),
            io.StringIO(),
            state_dir=tmp_path / "second-state",
        )
        rpc(second, "initialize", INITIALIZE_PARAMS)

        first_runtime = first._upstream
        second_runtime = second._upstream
        assert first_runtime is not None and second_runtime is not None
        assert first_runtime._application.session_store is not second_runtime._application.session_store
        assert first_runtime._application.session_store.root == (
            tmp_path / "first-state" / "deepcode-home" / "sessions"
        )
        assert second_runtime._application.session_store.root == (
            tmp_path / "second-state" / "deepcode-home" / "sessions"
        )
        assert first_runtime._application.database.path == tmp_path / "first-state" / "deepcode.sqlite3"
        assert second_runtime._application.database.path == tmp_path / "second-state" / "deepcode.sqlite3"
        assert first_runtime._application.database.path != second_runtime._application.database.path
        assert rpc(second, "project/list")["projects"] == []
        assert rpc(second, "thread/list")["threads"] == []
    finally:
        if second is not None:
            second.close()
        first.close()
    assert os.environ["DEEPCODE_HOME"] == original_home


def test_editor_inline_completions_are_opt_in_and_fail_closed_without_model(server):
    rpc(server, "initialize", INITIALIZE_PARAMS)
    settings = rpc(server, "settings/read")["settings"]
    assert settings["editor"]["inlineCompletions"]["enabled"] is False

    disabled = rpc_error(
        server,
        "editor/complete",
        {"path": "a.py", "language": "python", "prefix": "x = ", "suffix": ""},
    )
    assert disabled["data"]["code"] == "EDITOR_COMPLETIONS_DISABLED"

    rpc(
        server,
        "settings/update",
        {
            "patch": {"editor": {"inlineCompletions": {"enabled": True}}},
            "expectedRevision": settings["configRevision"],
        },
    )
    unavailable = rpc_error(
        server,
        "editor/complete",
        {"path": "a.py", "language": "python", "prefix": "x = ", "suffix": ""},
    )
    assert unavailable["data"]["code"] == "EDITOR_COMPLETION_UNAVAILABLE"


def test_dictation_settings_are_user_scoped_and_round_trip(server, tmp_path):
    rpc(server, "initialize", INITIALIZE_PARAMS)
    settings = rpc(server, "settings/read")["settings"]
    assert settings["dictation"] is None
    assert rpc(server, "dictation/status")["available"] is False

    updated = rpc(
        server,
        "settings/update",
        {
            "patch": {
                "dictation": {
                    "endpoint": "http://127.0.0.1:8000/v1",
                    "model": "mlx-community/parakeet-tdt-0.6b-v3",
                    "language": "en",
                    "apiKeyEnv": "ASR_TOKEN",
                    "timeoutSeconds": 45,
                    "maxAudioSeconds": 90,
                }
            },
            "expectedRevision": settings["configRevision"],
        },
    )["settings"]
    assert updated["dictation"] == {
        "endpoint": "http://127.0.0.1:8000/v1",
        "model": "mlx-community/parakeet-tdt-0.6b-v3",
        "language": "en",
        "apiKeyEnv": "ASR_TOKEN",
        "timeoutSeconds": 45.0,
        "maxAudioSeconds": 90,
    }
    assert rpc(server, "dictation/status") == {
        "available": True,
        "model": "mlx-community/parakeet-tdt-0.6b-v3",
        "maxAudioSeconds": 90,
    }

    invalid = rpc_error(
        server,
        "settings/update",
        {
            "patch": {"dictation": {"endpoint": "ftp://host", "model": "x"}},
            "expectedRevision": updated["configRevision"],
        },
    )
    assert invalid["data"]["code"] == "INVALID_REQUEST"

    unknown = rpc_error(
        server,
        "settings/update",
        {
            "patch": {"dictation": {"endpoint": "local", "model": "x", "secret": "y"}},
            "expectedRevision": updated["configRevision"],
        },
    )
    assert unknown["data"]["code"] == "INVALID_REQUEST"

    workspace = tmp_path / "workspace"
    workspace.mkdir()
    project_id = add_project(server, workspace)["id"]
    project_scoped = rpc_error(
        server,
        "settings/update",
        {
            "patch": {"dictation": {"endpoint": "local", "model": "x"}},
            "scope": "project",
            "projectId": project_id,
        },
    )
    assert project_scoped["data"]["code"] == "INVALID_REQUEST"
    assert "user-scoped" in project_scoped["message"]

    disabled = rpc(
        server,
        "settings/update",
        {
            "patch": {"dictation": None},
            "expectedRevision": updated["configRevision"],
        },
    )["settings"]
    assert disabled["dictation"] is None
    assert rpc(server, "dictation/status")["available"] is False


def _file_diff(server, thread_id: str, path: str) -> dict:
    files = rpc(server, "git/diff", {"threadId": thread_id, "scope": "all", "path": path})[
        "files"
    ]
    assert len(files) == 1, files
    return files[0]


def _add_active_turn(server, thread_id: str) -> None:
    from app_server._upstream.core.domain.turn import Turn, TurnStatus
    from app_server._upstream.core.persistence.execution_repository import TurnRepository

    runtime = server._runtime()
    runtime._load()
    with runtime._application.database.transaction() as connection:
        TurnRepository(connection).add(
            Turn(
                thread_id=thread_id,
                ordinal=1,
                prompt="active turn",
                status=TurnStatus.QUEUED,
            )
        )


def test_git_apply_hunk_reviews_and_patches_only_the_selected_hunk(server, tmp_path):
    rpc(server, "initialize", INITIALIZE_PARAMS)
    workspace = tmp_path / "workspace"
    make_git_workspace(workspace)
    original = "".join(f"line {index}\n" for index in range(1, 13))
    (workspace / "sample.txt").write_text(original, encoding="utf-8")
    git(["git", "add", "sample.txt"], workspace)
    git(["git", "commit", "-m", "add sample"], workspace)
    updated = original.replace("line 2\n", "LINE 2\n").replace("line 11\n", "LINE 11\n")
    (workspace / "sample.txt").write_text(updated, encoding="utf-8")
    project_id = add_project(server, workspace)["id"]
    thread_id = start_thread(server, project_id, workspace)["id"]

    diff = _file_diff(server, thread_id, "sample.txt")
    assert len(diff["hunks"]) == 2
    revision = diff["revision"]

    # Rejecting the first hunk restores only that hunk; the second stays and
    # unrelated files are untouched.
    rejected = rpc(
        server,
        "git/apply-hunk",
        {
            "threadId": thread_id,
            "path": "sample.txt",
            "expectedRevision": revision,
            "hunkIndex": 0,
            "action": "reject",
        },
    )
    assert rejected["applied"] is True
    assert rejected["changed"] is True
    assert rejected["path"] == "sample.txt"
    assert "line 2\n" in rejected["file"]["content"]
    assert "LINE 11\n" in rejected["file"]["content"]
    assert (workspace / "sample.txt").read_text(encoding="utf-8") == rejected["file"]["content"]
    assert (workspace / "README.md").read_text(encoding="utf-8") == "initial\n"
    assert (workspace / "package.json").read_text(encoding="utf-8").startswith('{"name"')

    # The revision changed after the write; the stale revision is rejected.
    stale = rpc_error(
        server,
        "git/apply-hunk",
        {
            "threadId": thread_id,
            "path": "sample.txt",
            "expectedRevision": revision,
            "hunkIndex": 0,
            "action": "reject",
        },
    )
    assert stale["data"]["code"] == "FILE_CHANGED"
    current = _file_diff(server, thread_id, "sample.txt")
    assert current["revision"] != revision
    assert len(current["hunks"]) == 1

    # Accept on a hunk that is already on disk is an idempotent no-op.
    accepted = rpc(
        server,
        "git/apply-hunk",
        {
            "threadId": thread_id,
            "path": "sample.txt",
            "expectedRevision": current["revision"],
            "hunkIndex": 0,
            "action": "accept",
        },
    )
    assert accepted["applied"] is True
    assert accepted["changed"] is False
    assert (workspace / "sample.txt").read_text(encoding="utf-8") == accepted["file"]["content"]

    # Invalid hunk index is a typed invalid request.
    invalid_index = rpc_error(
        server,
        "git/apply-hunk",
        {
            "threadId": thread_id,
            "path": "sample.txt",
            "expectedRevision": current["revision"],
            "hunkIndex": 5,
            "action": "reject",
        },
    )
    assert invalid_index["data"]["code"] == "INVALID_REQUEST"

    # Rejecting the remaining worktree hunk restores the original bytes.
    reverted = rpc(
        server,
        "git/apply-hunk",
        {
            "threadId": thread_id,
            "path": "sample.txt",
            "expectedRevision": current["revision"],
            "hunkIndex": 0,
            "action": "reject",
        },
    )
    assert reverted["changed"] is True
    assert (workspace / "sample.txt").read_text(encoding="utf-8") == original

    # Binary and deleted files are rejected with INVALID_REQUEST.
    (workspace / "binary.bin").write_bytes(b"\x00\x01\x02")
    git(["git", "add", "binary.bin"], workspace)
    git(["git", "commit", "-m", "add binary"], workspace)
    (workspace / "binary.bin").write_bytes(b"\x00\x03\x04")
    binary_diff = _file_diff(server, thread_id, "binary.bin")
    assert binary_diff["binary"] is True
    binary_error = rpc_error(
        server,
        "git/apply-hunk",
        {
            "threadId": thread_id,
            "path": "binary.bin",
            "expectedRevision": binary_diff["revision"],
            "hunkIndex": 0,
            "action": "reject",
        },
    )
    assert binary_error["data"]["code"] == "INVALID_REQUEST"

    (workspace / "sample.txt").unlink()
    deleted_diff = _file_diff(server, thread_id, "sample.txt")
    assert deleted_diff["status"] == "deleted"
    deleted_error = rpc_error(
        server,
        "git/apply-hunk",
        {
            "threadId": thread_id,
            "path": "sample.txt",
            "expectedRevision": deleted_diff["revision"],
            "hunkIndex": 0,
            "action": "accept",
        },
    )
    assert deleted_error["data"]["code"] == "INVALID_REQUEST"

    # Untrusted workspaces are denied.
    untrusted_workspace = tmp_path / "untrusted-workspace"
    make_git_workspace(untrusted_workspace)
    (untrusted_workspace / "README.md").write_text("changed\n", encoding="utf-8")
    untrusted_project = rpc(
        server,
        "project/add",
        {
            "path": str(untrusted_workspace),
            "displayName": "untrusted",
            "trustState": "untrusted",
        },
    )["project"]
    untrusted_thread = start_thread(
        server, untrusted_project["id"], untrusted_workspace
    )["id"]
    untrusted_diff = _file_diff(server, untrusted_thread, "README.md")
    untrusted_error = rpc_error(
        server,
        "git/apply-hunk",
        {
            "threadId": untrusted_thread,
            "path": "README.md",
            "expectedRevision": untrusted_diff["revision"],
            "hunkIndex": 0,
            "action": "reject",
        },
    )
    assert untrusted_error["data"]["code"] == "PERMISSION_DENIED"

    # An active Turn locks hunk review with CONFLICT.
    (workspace / "sample.txt").write_text(updated, encoding="utf-8")
    active_diff = _file_diff(server, thread_id, "sample.txt")
    _add_active_turn(server, thread_id)
    active_error = rpc_error(
        server,
        "git/apply-hunk",
        {
            "threadId": thread_id,
            "path": "sample.txt",
            "expectedRevision": active_diff["revision"],
            "hunkIndex": 0,
            "action": "reject",
        },
    )
    assert active_error["data"]["code"] == "CONFLICT"
