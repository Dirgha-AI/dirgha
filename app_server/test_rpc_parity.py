"""Parity tests: local app_server/rpc handlers vs the pinned upstream dispatcher.

The 70 methods in ``RUNTIME_METHODS`` used to be delegated to the pinned
upstream app-server dispatcher. They are now implemented in ``app_server/rpc``
over the same vendored core services. These tests drive the same requests
through both paths on separate state directories (one process each, because
``DEEPCODE_HOME`` is process-global) and assert the responses and errors match.
"""

from __future__ import annotations

import io
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from typing import Any

from app_server import AppServer, ArtifactStore
from app_server.errors import RpcError
from app_server.rpc import RUNTIME_METHODS, RpcHandlers
from app_server.server import RUNTIME_METHODS as SERVER_RUNTIME_METHODS
from app_server.server import UPSTREAM_METHODS
from app_server.upstream import UpstreamRuntime

INITIALIZE_PARAMS = {
    "protocolVersion": "1.0",
    "clientInfo": {"name": "dirgha-parity", "version": "1", "surface": "desktop"},
}


def _git(args: list[str], cwd: Path) -> None:
    subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True)


def make_git_workspace(path: Path) -> None:
    path.mkdir(parents=True)
    _git(["git", "init"], path)
    _git(["git", "config", "user.email", "test@example.invalid"], path)
    _git(["git", "config", "user.name", "Dirgha Test"], path)
    (path / "README.md").write_text("initial\n", encoding="utf-8")
    (path / "package.json").write_text(
        json.dumps({"name": "fixture", "private": True, "scripts": {"test": "echo ok"}}),
        encoding="utf-8",
    )
    _git(["git", "add", "README.md", "package.json"], path)
    _git(["git", "commit", "-m", "fixture"], path)


class _Runner:
    """One runtime (local handlers or upstream dispatcher) on its own state dir."""

    def __init__(self, root: Path, *, local: bool) -> None:
        self.root = root
        self.workspace = root / "workspace"
        if local:
            self._app: Any = AppServer(
                ArtifactStore(root / "local-artifacts"),
                io.StringIO(),
                state_dir=root / "local-state",
            )
        else:
            self._app = UpstreamRuntime(root / "upstream-state")
        self._local = local

    def __enter__(self) -> _Runner:
        if self._local:
            self._app.handle_request(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "method": "initialize",
                    "params": INITIALIZE_PARAMS,
                }
            )
        else:
            self._app.dispatch("initialize", INITIALIZE_PARAMS)
        return self

    def __exit__(self, *_exc: object) -> None:
        self._app.close()

    def call(self, method: str, params: dict[str, Any] | None = None) -> Any:
        values = params or {}
        if self._local:
            response = self._app.handle_request(
                {
                    "jsonrpc": "2.0",
                    "id": method,
                    "method": method,
                    "params": values,
                }
            )
            if "error" in response:
                raise AssertionError(f"{method}: {response}")
            return response["result"]
        return self._app.dispatch(method, values)

    def error(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        values = params or {}
        if self._local:
            response = self._app.handle_request(
                {
                    "jsonrpc": "2.0",
                    "id": method,
                    "method": method,
                    "params": values,
                }
            )
            if "error" not in response:
                raise AssertionError(f"{method} unexpectedly succeeded: {response}")
            return response["error"]
        try:
            self._app.dispatch(method, values)
        except RpcError as error:
            return {
                "code": error.code,
                "message": str(error),
                "data": error.data,
            }
        raise AssertionError(f"{method} unexpectedly succeeded")


def _run_flow(root: Path, *, local: bool) -> dict[str, Any]:
    results: dict[str, Any] = {}
    workspace = root / "workspace"
    if workspace.exists():
        shutil.rmtree(workspace)
    with _Runner(root, local=local) as runner:
        make_git_workspace(workspace)
        results["directory/list"] = runner.call(
            "directory/list", {"path": str(workspace)}
        )
        project = runner.call(
            "project/add",
            {
                "path": str(workspace),
                "displayName": "parity",
                "trustState": "trusted",
            },
        )["project"]
        results["project/add"] = project
        project_id = project["id"]
        results["project/list"] = runner.call("project/list")
        results["project/update"] = runner.call(
            "project/update", {"projectId": project_id, "displayName": "renamed"}
        )
        settings = runner.call("settings/read")["settings"]
        results["settings/read"] = settings
        results["settings/update"] = runner.call(
            "settings/update",
            {
                "patch": {"agents": {"defaults": {"maxToolIterations": 7}}},
                "expectedRevision": settings["configRevision"],
            },
        )
        thread = runner.call(
            "thread/start",
            {
                "projectId": project_id,
                "title": "parity thread",
                "workspacePath": str(workspace),
            },
        )["thread"]
        results["thread/start"] = thread
        thread_id = thread["id"]
        results["thread/list"] = runner.call("thread/list")
        results["file/list"] = runner.call("file/list", {"threadId": thread_id})
        read = runner.call("file/read", {"threadId": thread_id, "path": "README.md"})
        results["file/read"] = read
        results["file/write"] = runner.call(
            "file/write",
            {
                "threadId": thread_id,
                "path": "README.md",
                "content": "updated\n",
                "expectedSha256": read["file"]["sha256"],
            },
        )
        results["git/status"] = runner.call("git/status", {"threadId": thread_id})
        results["git/diff"] = runner.call("git/diff", {"threadId": thread_id})
        results["event/replay"] = runner.call("event/replay", {"threadId": thread_id})
        results["preset/list"] = runner.call("preset/list", {"projectId": project_id})
        results["preset/current"] = runner.call(
            "preset/current", {"threadId": thread_id}
        )
        results["preset/select"] = runner.call(
            "preset/select", {"threadId": thread_id, "agentPreset": None}
        )
        results["skills/list"] = runner.call("skills/list", {"projectId": project_id})
        results["hooks/list"] = runner.call("hooks/list", {"projectId": project_id})
        results["mcp/list"] = runner.call("mcp/list")
        results["mcp/presets"] = runner.call("mcp/presets")
        results["diagnostics/read"] = runner.call("diagnostics/read")
        results["dictation/status"] = runner.call("dictation/status")
        results["test/discover"] = runner.call("test/discover", {"threadId": thread_id})
        results["terminal/list"] = runner.call("terminal/list", {"threadId": thread_id})
        automation = runner.call(
            "automation/create",
            {
                "projectId": project_id,
                "name": "parity automation",
                "prompt": "Run the fixture",
                "scheduleKind": "manual",
                "enabled": True,
            },
        )
        results["automation/create"] = automation
        automation_id = automation["automation"]["id"]
        results["automation/list"] = runner.call(
            "automation/list", {"projectId": project_id}
        )
        results["automation/runs"] = runner.call(
            "automation/runs", {"automationId": automation_id}
        )
        results["automation/update"] = runner.call(
            "automation/update",
            {"automationId": automation_id, "name": "renamed automation"},
        )
        results["automation/remove"] = runner.call(
            "automation/remove", {"automationId": automation_id}
        )
        results["thread/rename"] = runner.call(
            "thread/rename", {"threadId": thread_id, "title": "renamed"}
        )
        fork = runner.call(
            "thread/fork", {"threadId": thread_id, "title": "fork"}
        )["thread"]
        results["thread/fork"] = fork
        results["thread/resume"] = runner.call(
            "thread/resume", {"sessionId": fork["id"]}
        )
        results["thread/model"] = runner.call(
            "thread/model", {"threadId": thread_id, "model": "missing-model"}
        )
        results["thread/archive"] = runner.call(
            "thread/archive", {"threadId": fork["id"]}
        )
        results["thread/delete"] = runner.call(
            "thread/delete", {"threadId": fork["id"]}
        )
    return results


def _run_error_cases(root: Path, *, local: bool) -> dict[str, dict[str, Any]]:
    errors: dict[str, dict[str, Any]] = {}
    workspace = root / "workspace"
    if workspace.exists():
        shutil.rmtree(workspace)
    with _Runner(root, local=local) as runner:
        make_git_workspace(workspace)
        project = runner.call(
            "project/add",
            {
                "path": str(workspace),
                "displayName": "parity",
                "trustState": "trusted",
            },
        )["project"]
        thread = runner.call(
            "thread/start",
            {
                "projectId": project["id"],
                "title": "parity thread",
                "workspacePath": str(workspace),
            },
        )["thread"]
        cases = [
            ("file/read", {"threadId": thread["id"], "path": "missing.txt"}),
            (
                "git/discard",
                {
                    "threadId": thread["id"],
                    "path": "README.md",
                    "expectedRevision": "invalid",
                },
            ),
            ("skill/read", {"projectId": "missing", "skillId": "missing"}),
            ("approval/respond", {"approvalId": "missing", "decision": "denied"}),
            ("turn/read", {"turnId": "missing"}),
            ("turn/interrupt", {"threadId": "missing", "turnId": "missing"}),
            ("turn/retry", {"turnId": "missing"}),
            ("workflow/interrupt", {"workflowRunId": "missing"}),
            (
                "workflow/respond",
                {
                    "workflowRunId": "missing",
                    "interactionId": "missing",
                    "response": {},
                },
            ),
            ("workflow/retry", {"workflowRunId": "missing"}),
            ("mcp/probe", {"name": "missing-mcp"}),
            ("dictation/transcribe", {"audio": "AA==", "mimeType": "audio/wav"}),
            (
                "test/run",
                {
                    "threadId": thread["id"],
                    "turnId": "missing-turn",
                    "commandId": "npm-test",
                },
            ),
            ("provider/logout", {"connectionId": "missing"}),
            ("provider/discover", {"template": "not-a-provider"}),
        ]
        for method, params in cases:
            errors[method] = runner.error(method, params)
    return errors


class RpcParityTests(unittest.TestCase):
    def test_runtime_methods_cover_the_former_upstream_surface(self):
        self.assertEqual(len(RUNTIME_METHODS), 70)
        self.assertEqual(UPSTREAM_METHODS, frozenset())
        self.assertEqual(SERVER_RUNTIME_METHODS, RUNTIME_METHODS)
        handlers = RpcHandlers(None)
        self.assertEqual(handlers.methods, tuple(sorted(RUNTIME_METHODS)))
        self.assertEqual(set(handlers._handlers), set(RUNTIME_METHODS))

    def test_runtime_methods_require_initialize_like_upstream(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            local = AppServer(
                ArtifactStore(root / "local-artifacts"),
                io.StringIO(),
                state_dir=root / "local-state",
            )
            try:
                response = local.handle_request(
                    {
                        "jsonrpc": "2.0",
                        "id": 1,
                        "method": "project/list",
                        "params": {},
                    }
                )
            finally:
                local.close()
            upstream = UpstreamRuntime(root / "upstream-state")
            try:
                with self.assertRaises(RpcError) as caught:
                    upstream.dispatch("project/list", {})
            finally:
                upstream.close()
            error = response["error"]
            self.assertEqual(error["code"], caught.exception.code)
            self.assertEqual(error["message"], str(caught.exception))
            self.assertEqual(error["data"]["code"], caught.exception.data["code"])
            self.assertEqual(
                error["data"]["retryable"], caught.exception.data["retryable"]
            )

    def test_unknown_parameter_errors_match_upstream_for_every_method(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with _Runner(root / "local", local=True) as local, _Runner(
                root / "upstream", local=False
            ) as upstream:
                for method in sorted(RUNTIME_METHODS):
                    with self.subTest(method=method):
                        local_error = local.error(method, {"__unexpected__": True})
                        upstream_error = upstream.error(method, {"__unexpected__": True})
                        self.assertEqual(local_error["code"], upstream_error["code"])
                        self.assertEqual(local_error["message"], upstream_error["message"])
                        self.assertEqual(
                            local_error["data"]["code"], upstream_error["data"]["code"]
                        )
                        self.assertEqual(
                            local_error["data"]["retryable"],
                            upstream_error["data"]["retryable"],
                        )

    def test_workspace_flow_matches_upstream(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            local = _run_flow(root, local=True)
            upstream = _run_flow(root, local=False)

            def same_keys(left: dict[str, Any], right: dict[str, Any], label: str):
                self.assertEqual(sorted(left), sorted(right), label)

            self.assertEqual(local["directory/list"], upstream["directory/list"])
            same_keys(local["project/add"], upstream["project/add"], "project")
            self.assertEqual(
                local["project/add"]["canonicalPath"],
                upstream["project/add"]["canonicalPath"],
            )
            self.assertEqual(
                local["project/add"]["trustState"], upstream["project/add"]["trustState"]
            )
            same_keys(local["project/list"], upstream["project/list"], "project/list")
            self.assertEqual(len(local["project/list"]["projects"]), 1)
            self.assertEqual(
                local["project/update"]["project"]["displayName"],
                upstream["project/update"]["project"]["displayName"],
            )
            same_keys(local["settings/read"], upstream["settings/read"], "settings")
            self.assertEqual(
                local["settings/update"]["settings"]["agents"]["defaults"][
                    "maxToolIterations"
                ],
                upstream["settings/update"]["settings"]["agents"]["defaults"][
                    "maxToolIterations"
                ],
            )
            same_keys(local["thread/start"], upstream["thread/start"], "thread")
            self.assertEqual(
                local["thread/start"]["title"], upstream["thread/start"]["title"]
            )
            self.assertEqual(len(local["thread/list"]["threads"]), 1)
            same_keys(local["file/list"], upstream["file/list"], "file/list")
            self.assertEqual(
                [(entry["path"], entry["kind"]) for entry in local["file/list"]["entries"]],
                [
                    (entry["path"], entry["kind"])
                    for entry in upstream["file/list"]["entries"]
                ],
            )
            same_keys(local["file/read"]["file"], upstream["file/read"]["file"], "file/read")
            self.assertEqual(
                local["file/read"]["file"]["content"],
                upstream["file/read"]["file"]["content"],
            )
            self.assertEqual(
                local["file/read"]["file"]["sha256"],
                upstream["file/read"]["file"]["sha256"],
            )
            self.assertEqual(
                local["file/write"]["file"]["content"],
                upstream["file/write"]["file"]["content"],
            )
            self.assertEqual(
                local["file/write"]["file"]["sha256"],
                upstream["file/write"]["file"]["sha256"],
            )
            same_keys(local["git/status"]["status"], upstream["git/status"]["status"], "git/status")
            self.assertEqual(
                [entry["path"] for entry in local["git/status"]["status"]["entries"]],
                [entry["path"] for entry in upstream["git/status"]["status"]["entries"]],
            )
            same_keys(local["git/diff"], upstream["git/diff"], "git/diff")
            self.assertEqual(
                [entry["path"] for entry in local["git/diff"]["files"]],
                [entry["path"] for entry in upstream["git/diff"]["files"]],
            )
            same_keys(local["event/replay"], upstream["event/replay"], "event/replay")
            self.assertTrue(local["event/replay"]["events"])
            self.assertTrue(upstream["event/replay"]["events"])
            same_keys(local["preset/list"], upstream["preset/list"], "preset/list")
            self.assertEqual(
                len(local["preset/list"]["presets"]),
                len(upstream["preset/list"]["presets"]),
            )
            self.assertEqual(local["preset/current"], upstream["preset/current"])
            self.assertEqual(local["preset/select"], upstream["preset/select"])
            same_keys(local["skills/list"], upstream["skills/list"], "skills/list")
            self.assertEqual(
                [skill["id"] for skill in local["skills/list"]["skills"]],
                [skill["id"] for skill in upstream["skills/list"]["skills"]],
            )
            same_keys(local["hooks/list"], upstream["hooks/list"], "hooks/list")
            same_keys(local["mcp/list"], upstream["mcp/list"], "mcp/list")
            self.assertEqual(
                [server["name"] for server in local["mcp/list"]["servers"]],
                [server["name"] for server in upstream["mcp/list"]["servers"]],
            )
            same_keys(local["mcp/presets"], upstream["mcp/presets"], "mcp/presets")
            self.assertEqual(
                len(local["mcp/presets"]["presets"]),
                len(upstream["mcp/presets"]["presets"]),
            )
            same_keys(
                local["diagnostics/read"]["diagnostics"],
                upstream["diagnostics/read"]["diagnostics"],
                "diagnostics/read",
            )
            self.assertEqual(local["dictation/status"], upstream["dictation/status"])
            same_keys(local["test/discover"], upstream["test/discover"], "test/discover")
            self.assertEqual(
                [command["id"] for command in local["test/discover"]["commands"]],
                [command["id"] for command in upstream["test/discover"]["commands"]],
            )
            self.assertEqual(local["terminal/list"], upstream["terminal/list"])
            same_keys(
                local["automation/create"]["automation"],
                upstream["automation/create"]["automation"],
                "automation",
            )
            same_keys(
                local["automation/create"]["thread"],
                upstream["automation/create"]["thread"],
                "automation thread",
            )
            same_keys(
                local["automation/list"], upstream["automation/list"], "automation/list"
            )
            self.assertEqual(
                len(local["automation/list"]["automations"]),
                len(upstream["automation/list"]["automations"]),
            )
            self.assertEqual(local["automation/runs"], upstream["automation/runs"])
            self.assertEqual(
                local["automation/update"]["automation"]["name"],
                upstream["automation/update"]["automation"]["name"],
            )
            self.assertEqual(
                local["automation/remove"], upstream["automation/remove"]
            )
            self.assertEqual(
                local["thread/rename"]["thread"]["title"],
                upstream["thread/rename"]["thread"]["title"],
            )
            same_keys(
                local["thread/fork"],
                upstream["thread/fork"],
                "thread/fork",
            )
            self.assertEqual(
                local["thread/resume"]["thread"]["id"],
                local["thread/fork"]["id"],
            )
            self.assertEqual(
                upstream["thread/resume"]["thread"]["id"],
                upstream["thread/fork"]["id"],
            )
            self.assertEqual(
                local["thread/model"]["thread"]["model"],
                upstream["thread/model"]["thread"]["model"],
            )
            self.assertEqual(
                bool(local["thread/archive"]["thread"]["archivedAt"]),
                bool(upstream["thread/archive"]["thread"]["archivedAt"]),
            )
            self.assertEqual(
                local["thread/delete"]["threadId"], local["thread/fork"]["id"]
            )
            self.assertEqual(
                upstream["thread/delete"]["threadId"], upstream["thread/fork"]["id"]
            )
            self.assertEqual(
                local["thread/delete"]["cleanupPending"],
                upstream["thread/delete"]["cleanupPending"],
            )

    def test_domain_errors_match_upstream(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            local = _run_error_cases(root, local=True)
            upstream = _run_error_cases(root, local=False)
            self.assertEqual(sorted(local), sorted(upstream))
            for method in sorted(local):
                with self.subTest(method=method):
                    local_error = local[method]
                    upstream_error = upstream[method]
                    self.assertEqual(local_error["code"], upstream_error["code"])
                    self.assertEqual(local_error["message"], upstream_error["message"])
                    self.assertEqual(
                        local_error["data"]["code"], upstream_error["data"]["code"]
                    )
                    self.assertEqual(
                        local_error["data"]["retryable"],
                        upstream_error["data"]["retryable"],
                    )
                    self.assertEqual(
                        local_error["data"].get("details"),
                        upstream_error["data"].get("details"),
                    )


if __name__ == "__main__":
    unittest.main()
