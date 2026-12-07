"""Dirgha Desktop App Server — JSON-RPC method dispatch and stdio loop."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

from .errors import RpcError
from .hooks import HooksStore
from .kernel import KernelClient
from .memory import MemoryStore
from .plugins import PluginCatalog
from .store import ArtifactStore
from .workflow import Notifier, WorkflowRunner

MAX_FRAME_BYTES = 4 * 1024 * 1024

PROTOCOL_NAME = "dirgha.rpc"
SERVER_INFO = {"name": "dirgha-app-server", "version": "2.0.4"}


class AppServer:
    """JSON-RPC method dispatch over the artifact store."""

    def __init__(
        self,
        store: ArtifactStore,
        sink: Any = None,
        plugins: PluginCatalog | None = None,
        kernel: KernelClient | None = None,
        memory_dir: Path | None = None,
        hooks_home_dir: Path | None = None,
        hooks_workspace_dir: Path | None = None,
    ) -> None:
        self._store = store
        self._sink = sink or sys.stdout
        self._plugins = plugins or PluginCatalog(Path("plugins"))
        # Server-resolved only (~/.dirgha/memory by default); RPC params
        # can never name a directory, so this cannot be widened by a caller.
        self._memory = MemoryStore(memory_dir)
        # Server-resolved only, like memory: RPC params can never name
        # a home or workspace path. `hooks/list` therefore reads the
        # user config in v1 (no workspace is resolved — see hooks.py).
        self._hooks = HooksStore(hooks_home_dir, hooks_workspace_dir)
        self._runner = WorkflowRunner(store, plugins=self._plugins, kernel=kernel)

    def _notify(self) -> Notifier:
        def send(method: str, payload: dict[str, Any]) -> None:
            # Notifications ride the same stdio channel as responses.
            self._emit({"jsonrpc": "2.0", "method": method, "params": payload})

        return send

    def _workflow(
        self, params: dict[str, Any], notify: Notifier | None = None
    ) -> dict[str, Any]:
        if "threadId" not in params:
            raise RpcError(-32602, "workflow/start requires threadId")
        return self._runner.start(params, notify or self._notify())

    # -- dispatch ---------------------------------------------------------

    def handle_request(self, request: dict[str, Any]) -> dict[str, Any] | None:
        method = request.get("method")
        params = request.get("params") or {}
        request_id = request.get("id")
        try:
            result = self._dispatch(method, params)
        except RpcError as error:
            if request_id is None:
                return None  # notification: errors are dropped
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {"code": error.code, "message": str(error)},
            }
        except Exception as error:  # unexpected: still answer the caller
            if request_id is None:
                return None
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": {"code": -32603, "message": f"internal error: {error}"},
            }
        if request_id is None:
            return None
        return {"jsonrpc": "2.0", "id": request_id, "result": result}

    def _dispatch(self, method: str | None, params: dict[str, Any]) -> Any:
        if method == "initialize":
            return {
                "serverInfo": SERVER_INFO,
                "protocol": PROTOCOL_NAME,
                "protocolVersion": "1.0",
            }
        if method == "shutdown":
            return {"ok": True}
        if method == "workflow/start":
            return self._workflow(params)
        if method == "artifact/list":
            return {"artifacts": self._store.list(
                params.get("threadId"), params.get("workflowRunId")
            )}
        if method == "artifact/read":
            return self._store.read(
                params["artifactId"],
                max_bytes=params.get("maxBytes"),
                version=params.get("version"),
                offset=params.get("offset"),
            )
        if method == "plugins/list":
            return self._plugins.list()
        if method == "plugins/add":
            return self._plugins.add(params["path"])
        if method == "plugins/set-enabled":
            return self._plugins.set_enabled(
                params["pluginId"], bool(params["enabled"])
            )
        if method == "plugins/remove":
            return self._plugins.remove(params["pluginId"])
        if method == "memory/list":
            return {"entries": self._memory.list()}
        if method == "memory/read":
            if "id" not in params:
                raise RpcError(-32602, "memory/read requires id")
            return self._memory.read(params["id"])
        if method == "hooks/list":
            # Params are deliberately ignored: no caller-named path.
            return self._hooks.list()
        raise RpcError(-32601, f"method not found: {method}")

    # -- stdio loop -------------------------------------------------------

    def serve(self, input: Any = None) -> None:
        stream = input or sys.stdin
        for line in stream:
            line = line.strip()
            if not line:
                continue
            if len(line) > MAX_FRAME_BYTES:
                self._emit({"jsonrpc": "2.0", "id": None,
                            "error": {"code": -32700, "message": "frame too large"}})
                continue
            try:
                request = json.loads(line)
            except json.JSONDecodeError as error:
                self._emit({"jsonrpc": "2.0", "id": None,
                            "error": {"code": -32700, "message": f"parse error: {error}"}})
                continue
            response = self.handle_request(request)
            if response is not None:
                self._emit(response)

    def _emit(self, payload: dict[str, Any]) -> None:
        self._sink.write(json.dumps(payload) + "\n")
        self._sink.flush()


def main() -> int:
    root = Path(os.environ.get("DIRGHA_ARTIFACT_DIR", ".dirgha/artifacts"))
    AppServer(ArtifactStore(root)).serve()
    return 0
