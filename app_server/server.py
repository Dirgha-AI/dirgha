"""Dirgha Desktop App Server — JSON-RPC method dispatch and stdio loop."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

from .checkpoints import (
    delete_checkpoint,
    list_checkpoints,
    read_checkpoint,
    restore_checkpoint,
)
from .browser_proof import list_proofs, read_proof
from .errors import UNSUPPORTED_METHOD_CODE, RpcError
from .kernel import KernelClient
from .plugins import PluginCatalog
from .savvy_bridge import SavvyBridge
from .store import ArtifactStore
from .workflow import Notifier, WorkflowRunner

MAX_FRAME_BYTES = 4 * 1024 * 1024

PROTOCOL_NAME = "dirgha.rpc"
SERVER_INFO = {"name": "dirgha-app-server", "version": "2.0.4"}

# Methods dispatched to the pinned upstream runtime (see provenance in
# app_server/_upstream/PROVENANCE.json). With enable_upstream=False they
# return the legacy typed unsupported error instead; with upstream enabled
# they run the real pinned implementation.
UPSTREAM_METHODS: frozenset[str] = frozenset(
    {
        "approval/respond",
        "automation/create",
        "automation/list",
        "automation/remove",
        "automation/run",
        "automation/runs",
        "automation/update",
        "diagnostics/read",
        "dictation/status",
        "dictation/transcribe",
        "directory/list",
        "event/replay",
        "file/list",
        "file/read",
        "file/write",
        "git/diff",
        "git/discard",
        "git/status",
        "hooks/list",
        "mcp/list",
        "mcp/presets",
        "mcp/probe",
        "mcp/remove",
        "mcp/set-enabled",
        "mcp/upsert",
        "model/list",
        "preset/current",
        "preset/list",
        "preset/select",
        "project/add",
        "project/list",
        "project/update",
        "provider/discover",
        "provider/list",
        "provider/logout",
        "provider/remove",
        "provider/test",
        "provider/upsert",
        "settings/read",
        "settings/update",
        "skill/read",
        "skills/delete",
        "skills/import",
        "skills/list",
        "skills/set-enabled",
        "terminal/close",
        "terminal/create",
        "terminal/list",
        "terminal/read",
        "terminal/resize",
        "terminal/write",
        "test/discover",
        "test/run",
        "thread/archive",
        "thread/delete",
        "thread/fork",
        "thread/list",
        "thread/model",
        "thread/rename",
        "thread/resume",
        "thread/start",
        "turn/enqueue",
        "turn/interrupt",
        "turn/read",
        "turn/retry",
        "turn/start",
        "turn/steer",
        "workflow/interrupt",
        "workflow/respond",
        "workflow/retry",
    }
)

# Explicit fallback for genuinely unsupported methods (currently none: the
# 70 called-but-locally-unimplemented methods are all delegated upstream).
# Unknown methods not in either set return -32601.
UNSUPPORTED_METHODS: frozenset[str] = frozenset()


class AppServer:
    """JSON-RPC method dispatch over the artifact store.

    With ``enable_upstream=True`` (production default) the 70 upstream
    methods plus ``initialize``/``shutdown`` delegate to the pinned
    upstream runtime; artifact/list, artifact/read, browser proof,
    plugins, checkpoints, and workflow/start stay local. With
    ``enable_upstream=False`` the server is fully local (isolated tests
    and tools that must not import the upstream runtime).
    """

    def __init__(
        self,
        store: ArtifactStore,
        sink: Any = None,
        plugins: PluginCatalog | None = None,
        kernel: KernelClient | None = None,
        *,
        enable_upstream: bool = True,
        state_dir: Path | None = None,
        savvy: SavvyBridge | None = None,
    ) -> None:
        self._store = store
        self._sink = sink or sys.stdout
        self._savvy = savvy or SavvyBridge(
            notify=lambda method, payload: self._emit(
                {"jsonrpc": "2.0", "method": method, "params": payload}
            )
        )
        self._plugins = plugins or PluginCatalog(Path("plugins"))
        self._runner = WorkflowRunner(store, plugins=self._plugins, kernel=kernel)
        self._enable_upstream = bool(enable_upstream)
        self._state_dir = (
            Path(state_dir)
            if state_dir is not None
            else Path(store.root).parent
            if store is not None
            else Path(".dirgha")
        )
        self._upstream: Any = None

    def _runtime(self) -> Any:
        if self._upstream is None:
            from .upstream import UpstreamRuntime

            self._upstream = UpstreamRuntime(
                self._state_dir, max_message_bytes=MAX_FRAME_BYTES
            )
        return self._upstream

    def close(self) -> None:
        if self._upstream is not None:
            try:
                self._upstream.close()
            finally:
                self._upstream = None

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
            error_obj: dict[str, Any] = {"code": error.code, "message": str(error)}
            if error.data is not None:
                error_obj["data"] = error.data
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "error": error_obj,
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
        # Upstream lifecycle + delegated surface. Local handlers below win
        # for the overlapping desktop methods (artifact, plugins,
        # checkpoints, browser proof, workflow/start), which are not in
        # UPSTREAM_METHODS; initialize/shutdown delegate when enabled.
        if self._enable_upstream and method in ("initialize", "shutdown"):
            return self._runtime().dispatch(method, params or {})
        if (
            self._enable_upstream
            and isinstance(method, str)
            and method in UPSTREAM_METHODS
        ):
            return self._runtime().dispatch(method, params or {})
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
        if method == "browser/proof/list":
            return {"proofs": list_proofs(params.get("limit"))}
        if method == "browser/proof/read":
            if "id" not in params:
                raise RpcError(-32602, "browser/proof/read requires id")
            return read_proof(params["id"])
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
        if method == "checkpoint/list":
            return {
                "checkpoints": list_checkpoints(
                    params.get("sessionId"), bool(params.get("all"))
                )
            }
        if method == "checkpoint/read":
            if not isinstance(params.get("id"), str):
                raise RpcError(-32602, "checkpoint/read requires id")
            return {"checkpoint": read_checkpoint(params["id"])}
        if method == "checkpoint/restore":
            if not isinstance(params.get("id"), str):
                raise RpcError(-32602, "checkpoint/restore requires id")
            if not isinstance(params.get("sessionId"), str):
                raise RpcError(-32602, "checkpoint/restore requires sessionId")
            return restore_checkpoint(params["id"], params["sessionId"])
        if method == "checkpoint/delete":
            if not isinstance(params.get("id"), str):
                raise RpcError(-32602, "checkpoint/delete requires id")
            return delete_checkpoint(params["id"])
        if method == "savvy/voice/start":
            return self._savvy.voice_start(params)
        if method == "savvy/voice/stop":
            return self._savvy.voice_stop(params)
        if method == "savvy/dictation/write":
            return self._savvy.dictation_write(params)
        if method == "savvy/computeruse/plan":
            return self._savvy.computeruse_plan(params)
        if method == "savvy/computeruse/act":
            return self._savvy.computeruse_act(params)
        if method == "savvy/kill":
            return self._savvy.kill(params)
        if isinstance(method, str) and (
            method in UPSTREAM_METHODS or method in UNSUPPORTED_METHODS
        ):
            raise RpcError(
                UNSUPPORTED_METHOD_CODE,
                f"UNSUPPORTED_METHOD: {method} — not implemented by the desktop app-server",
            )
        raise RpcError(-32601, f"method not found: {method}")

    # -- stdio loop -------------------------------------------------------

    def serve(self, input: Any = None) -> None:
        if self._enable_upstream:
            self._serve_upstream(input)
            return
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

    def _serve_upstream(self, input: Any = None) -> None:
        """Serve stdio through the upstream peer.

        The peer owns framing, notifications, the request retry policy,
        timeouts, and stable error data; Dirgha text framing and the
        4 MiB oversized-frame check are kept around it.
        """
        stream = input or sys.stdin
        runtime = self._runtime()

        def send(encoded: bytes) -> None:
            self._sink.write(encoded.decode("utf-8"))
            self._sink.flush()

        peer = None
        try:
            peer = runtime.connect(send, self._dispatch)
            for line in stream:
                if peer.closed:
                    break
                line = line.strip()
                if not line:
                    continue
                encoded = line.encode("utf-8")
                if len(encoded) + 1 > MAX_FRAME_BYTES:
                    self._emit({"jsonrpc": "2.0", "id": None,
                                "error": {"code": -32700, "message": "frame too large"}})
                    continue
                peer.receive(encoded + b"\n")
        finally:
            try:
                if peer is not None:
                    peer.close()
            finally:
                self.close()

    def _emit(self, payload: dict[str, Any]) -> None:
        self._sink.write(json.dumps(payload) + "\n")
        self._sink.flush()


def main() -> int:
    root = Path(os.environ.get("DIRGHA_ARTIFACT_DIR", ".dirgha/artifacts"))
    server = AppServer(ArtifactStore(root))
    try:
        server.serve()
    finally:
        server.close()
    return 0
