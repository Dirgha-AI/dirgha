"""Dirgha Desktop App Server.

A stdio JSON-RPC 2.0 sidecar implementing the desktop workbench contract
(desktop/src/generated/app-server.ts). Line-delimited JSON frames in on
stdin, responses and notifications out on stdout.

The store keeps artifacts on disk, versioned per workflow attempt: each
write appends a new version rather than overwriting, so the desktop
preview can read any attempt's output.
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any

from .errors import RpcError
from .store import ArtifactStore

MAX_FRAME_BYTES = 4 * 1024 * 1024

PROTOCOL_NAME = "dirgha.rpc"
SERVER_INFO = {"name": "dirgha-app-server", "version": "2.0.2"}


class AppServer:
    """JSON-RPC method dispatch over the artifact store."""

    def __init__(self, store: ArtifactStore, sink: Any = None) -> None:
        self._store = store
        self._sink = sink or sys.stdout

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
            return {"serverInfo": SERVER_INFO, "protocol": PROTOCOL_NAME}
        if method == "artifact/list":
            return {"artifacts": self._store.list(
                params.get("threadId"), params.get("workflowRunId")
            )}
        if method == "artifact/read":
            return self._store.read(
                params["artifactId"],
                max_bytes=params.get("maxBytes"),
                version=params.get("version"),
            )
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


if __name__ == "__main__":
    raise SystemExit(main())
