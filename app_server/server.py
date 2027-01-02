"""Dirgha Desktop App Server — JSON-RPC method dispatch and stdio loop."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from typing import Any, Iterator

from .checkpoints import (
    delete_checkpoint,
    list_checkpoints,
    read_checkpoint,
    restore_checkpoint,
)
from . import marketplace, savvy, savvy_tasks, telemetry_consent, worktree_list
from .browser_proof import list_proofs, read_proof
from .errors import UNSUPPORTED_METHOD_CODE, RpcError
from .git_hunk import apply_hunk
from . import git_panel
from .kernel import KernelClient, KernelToolError, KernelUnavailable, run_gate_check
from .plugins import PluginCatalog
from .store import ArtifactStore
from .state_dir import resolve_state_paths
from .workflow import Notifier, WorkflowRunner


def _gate_decision(verdict: Any, allowed: Any) -> tuple[str, str | None]:
    if isinstance(verdict, dict):
        if isinstance(verdict.get("Allow"), dict):
            return "allow", verdict["Allow"].get("rule_checked")
        if isinstance(verdict.get("Deny"), dict):
            body = verdict["Deny"]
            return "deny", body.get("reason") or body.get("rule_id")
        if isinstance(verdict.get("Ask"), dict):
            body = verdict["Ask"]
            return "escalate", body.get("reason") or body.get("rule_id")
        if isinstance(verdict.get("DenyTimeout"), dict):
            body = verdict["DenyTimeout"]
            waited = body.get("waited_ms")
            reason = (
                f"timed out waiting for approval after {waited} ms"
                if waited is not None
                else "timed out waiting for approval"
            )
            return "escalate", reason
        if isinstance(verdict.get("DissentFreeze"), dict):
            body = verdict["DissentFreeze"]
            count = body.get("dissenting_verifiers")
            reason = (
                f"{count} verifier(s) dissented"
                if count is not None
                else "verifier dissent"
            )
            return "escalate", reason
    return ("allow" if allowed is True else "deny"), None

MAX_FRAME_BYTES = 4 * 1024 * 1024
_OVERSIZED_DRAIN_CHUNK = 64 * 1024


def _iter_framed_lines(
    stream: Any, max_bytes: int = MAX_FRAME_BYTES
) -> Iterator[tuple[str, str]]:
    """Read newline-delimited JSON-RPC frames with strict UTF-8 and bounded RAM.

    Architecture note:
    - RFC 8259 §8.1 requires JSON text exchanged between processes to be valid
      UTF-8. Decoding stdio with ``errors="replace"`` avoids crashing on bare
      garbage lines, but silently mutates invalid bytes embedded inside JSON
      string parameters into U+FFFD and dispatches a corrupted RPC.
    - Reading via ``buffer.readline(max_bytes + 1)`` bounds per-line memory to
      ``max_bytes`` even on a hostile newline-free flood, draining the rest of
      an oversized line in fixed chunks before yielding ``("too_large", ...)``.
    - Invalid UTF-8 bytes yield ``("utf8_error", ...)`` so both ``serve()`` and
      ``_serve_upstream()`` emit a structured JSON-RPC -32700 parse error and
      keep serving subsequent frames instead of exiting 1 or corrupting params.
    - Non-buffered text streams (e.g. ``io.StringIO`` or custom iterators) are
      also guarded against ``UnicodeDecodeError`` so no caller can crash the
      sidecar loop with an uncaught codec traceback.
    """
    buffer = getattr(stream, "buffer", None)
    if buffer is not None and hasattr(buffer, "readline"):
        while True:
            raw = buffer.readline(max_bytes + 1)
            if not raw:
                return
            if len(raw) > max_bytes:
                # Drain the remainder of this oversized frame without buffering it.
                if not raw.endswith(b"\n"):
                    while True:
                        chunk = buffer.readline(_OVERSIZED_DRAIN_CHUNK)
                        if not chunk or chunk.endswith(b"\n"):
                            break
                yield ("too_large", "frame too large")
                continue
            if isinstance(raw, bytes):
                try:
                    yield ("ok", raw.decode("utf-8"))
                except UnicodeDecodeError as exc:
                    yield ("utf8_error", f"parse error: invalid UTF-8 ({exc.reason})")
            else:
                yield ("ok", str(raw))
        return

    iterator = iter(stream)
    while True:
        try:
            line = next(iterator)
        except StopIteration:
            return
        except UnicodeDecodeError as exc:
            yield ("utf8_error", f"parse error: invalid UTF-8 ({exc.reason})")
            continue
        if isinstance(line, bytes):
            if len(line) > max_bytes:
                yield ("too_large", "frame too large")
                continue
            try:
                yield ("ok", line.decode("utf-8"))
            except UnicodeDecodeError as exc:
                yield ("utf8_error", f"parse error: invalid UTF-8 ({exc.reason})")
        else:
            if len(line.encode("utf-8")) > max_bytes:
                yield ("too_large", "frame too large")
                continue
            yield ("ok", line)

PROTOCOL_NAME = "dirgha.rpc"
SERVER_INFO = {"name": "dirgha-app-server", "version": "2.0.4"}

# Methods the desktop app-server implements locally in app_server/rpc/ over the
# vendored core services (see provenance in app_server/_upstream/PROVENANCE.json).
# They are the 70 methods the desktop app calls that were previously delegated
# to the pinned upstream app-server dispatcher. With enable_upstream=False they
# return the legacy typed unsupported error instead; with upstream enabled they
# run the local handlers.
RUNTIME_METHODS: frozenset[str] = frozenset(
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

# No called desktop method is delegated to the pinned upstream app-server
# dispatcher any more. Kept as an empty frozen set so the inventory guard and
# the legacy enable_upstream=False fallback keep one disposition shape.
UPSTREAM_METHODS: frozenset[str] = frozenset()

# Explicit fallback for genuinely unsupported methods (currently none).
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
        marketplace_bridge: marketplace.MarketplaceBridge | None = None,
    ) -> None:
        self._store = store
        self._sink = sink or sys.stdout
        self._state_dir = (
            Path(state_dir)
            if state_dir is not None
            else Path(store.root).parent
            if store is not None
            else Path(".dirgha")
        )
        if plugins is None:
            plugin_state = os.environ.get("DIRGHA_PLUGIN_STATE")
            plugins = PluginCatalog(
                Path("plugins"),
                state_path=Path(plugin_state)
                if plugin_state
                else self._state_dir / "plugins-state.json",
            )
        self._plugins = plugins
        self._enable_upstream = bool(enable_upstream)
        self._owns_kernel = kernel is None
        self._kernel = kernel or KernelClient(workspace=self._state_dir / "kernel")
        self._runner = WorkflowRunner(store, plugins=self._plugins, kernel=self._kernel)
        self._marketplace_bridge = marketplace_bridge
        self._upstream: Any = None

    def _marketplace_service(self) -> marketplace.MarketplaceBridge:
        if self._marketplace_bridge is None:
            self._marketplace_bridge = marketplace.MarketplaceBridge.from_env()
        return self._marketplace_bridge

    def _runtime(self) -> Any:
        if self._upstream is None:
            from .gate import make_gate_checker
            from .upstream import UpstreamRuntime

            self._upstream = UpstreamRuntime(
                self._state_dir,
                max_message_bytes=MAX_FRAME_BYTES,
                gate_checker=make_gate_checker(lambda: self._kernel),
            )
        return self._upstream

    def close(self) -> None:
        if self._upstream is not None:
            try:
                self._upstream.close()
            finally:
                self._upstream = None
        if self._owns_kernel:
            self._kernel.close()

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

    @staticmethod
    def _typed_error(code: str, message: str, numeric: int = -32000) -> RpcError:
        return RpcError(
            numeric,
            message,
            {"code": code, "retryable": False},
        )

    _GATE_PARAMS = frozenset(
        {
            "tool_name",
            "payload",
            "safety_class",
            "human_signature_verified",
            "approval_wait_ms",
        }
    )
    _SAFETY_CLASSES = frozenset(
        {"S0ReadOnly", "S1Simulation", "S2HardwareOrCritical"}
    )

    def _gate_check(self, params: dict[str, Any]) -> dict[str, Any]:
        unknown = sorted(set(params) - self._GATE_PARAMS)
        if unknown:
            raise RpcError(-32602, f"gate/check unknown parameter: {unknown[0]}")
        tool_name = params.get("tool_name")
        if not isinstance(tool_name, str) or not tool_name.strip():
            raise RpcError(-32602, "gate/check requires tool_name")
        raw_payload = params.get("payload", {})
        if isinstance(raw_payload, str):
            payload = raw_payload
        elif isinstance(raw_payload, (dict, list, bool, int, float)) or raw_payload is None:
            payload = json.dumps(raw_payload, separators=(",", ":"), sort_keys=True)
        else:
            raise RpcError(-32602, "gate/check payload must be a JSON value or string")
        safety_class = params.get("safety_class", "S0ReadOnly")
        if safety_class not in self._SAFETY_CLASSES:
            raise RpcError(-32602, "gate/check safety_class is invalid")
        verified = params.get("human_signature_verified", False)
        if not isinstance(verified, bool):
            raise RpcError(-32602, "gate/check human_signature_verified must be a boolean")
        wait_ms = params.get("approval_wait_ms", 0)
        if not isinstance(wait_ms, int) or isinstance(wait_ms, bool) or wait_ms < 0:
            raise RpcError(-32602, "gate/check approval_wait_ms must be a non-negative integer")
        proposal = {
            "tool_name": tool_name.strip(),
            "payload": payload,
            "safety_class": safety_class,
            "human_signature_verified": verified,
            "approval_wait_ms": wait_ms,
        }
        try:
            result = run_gate_check(self._kernel, proposal)
        except KernelUnavailable as error:
            raise self._typed_error(
                "kernel_unavailable",
                f"kernel unavailable for gate/check: {error}",
                -32005,
            ) from error
        except KernelToolError as error:
            raise self._typed_error(
                "gate_check_failed", f"gate/check failed: {error}", -32005
            ) from error
        if not isinstance(result, dict):
            result = {"verdict": result}
        verdict = result.get("verdict")
        decision, reason = _gate_decision(verdict, result.get("allowed"))
        return {
            "allowed": decision == "allow" if result.get("allowed") is None else bool(result.get("allowed")),
            "decision": decision,
            "reason": reason,
            "verdict": verdict,
            "auditEntry": result.get("audit_entry"),
            "kernel": "dirgha-native-host",
        }

    def _apply_hunk(self, params: dict[str, Any]) -> dict[str, Any]:
        thread_id = params.get("threadId")
        path = params.get("path")
        expected_revision = params.get("expectedRevision")
        hunk_index = params.get("hunkIndex")
        action = params.get("action")
        if not isinstance(thread_id, str) or not thread_id.strip():
            raise self._typed_error(
                "INVALID_REQUEST", "git/apply-hunk requires threadId", -32602
            )
        if not isinstance(path, str) or not path.strip():
            raise self._typed_error(
                "INVALID_REQUEST", "git/apply-hunk requires path", -32602
            )
        if not isinstance(expected_revision, str) or not expected_revision:
            raise self._typed_error(
                "INVALID_REQUEST",
                "git/apply-hunk requires expectedRevision",
                -32602,
            )
        if (
            isinstance(hunk_index, bool)
            or not isinstance(hunk_index, int)
            or hunk_index < 0
        ):
            raise self._typed_error(
                "INVALID_REQUEST",
                "hunkIndex must be a non-negative integer",
                -32602,
            )
        if action not in ("accept", "reject"):
            raise self._typed_error(
                "INVALID_REQUEST", "action must be accept or reject", -32602
            )

        runtime = self._runtime()
        runtime._load()
        application = runtime._application
        from ._upstream.core.application.errors import (
            ApplicationError,
            ConflictError,
        )

        try:
            application.workspaces.resolve(thread_id, require_trusted=True)
            if application.turns.active_for_thread(thread_id) is not None:
                raise ConflictError(
                    "cannot apply a hunk while the thread Turn is active"
                )
        except ApplicationError as exc:
            raise RpcError(
                -32000,
                exc.user_message,
                {
                    "code": exc.code,
                    "retryable": exc.retryable,
                    "details": exc.details,
                },
            ) from exc

        diff_result = runtime.dispatch(
            "git/diff",
            {"threadId": thread_id, "path": path, "scope": "all"},
        )
        files = diff_result.get("files") if isinstance(diff_result, dict) else None
        if not isinstance(files, list) or len(files) != 1:
            raise self._typed_error(
                "FILE_CHANGED", "the selected change no longer exists"
            )
        file_diff = files[0]
        if file_diff.get("revision") != expected_revision:
            raise RpcError(
                -32000,
                "the selected change changed since it was reviewed",
                {
                    "code": "FILE_CHANGED",
                    "retryable": False,
                    "details": {
                        "expected": expected_revision,
                        "actual": file_diff.get("revision"),
                    },
                },
            )
        if file_diff.get("binary"):
            raise self._typed_error(
                "INVALID_REQUEST", "binary files cannot be patched by hunk"
            )
        if file_diff.get("status") in {"deleted", "conflicted"}:
            raise self._typed_error(
                "INVALID_REQUEST",
                f"cannot apply a hunk to a {file_diff.get('status')} file",
            )
        hunks = file_diff.get("hunks")
        if not isinstance(hunks, list) or hunk_index >= len(hunks):
            raise self._typed_error("INVALID_REQUEST", "unknown hunk index")

        read_result = runtime.dispatch(
            "file/read",
            {"threadId": thread_id, "path": path, "maxBytes": 131072},
        )
        current = read_result.get("file") if isinstance(read_result, dict) else None
        if not isinstance(current, dict):
            raise self._typed_error("INVALID_REQUEST", "file could not be read")
        if current.get("truncated"):
            raise self._typed_error(
                "INVALID_REQUEST",
                "file is too large to patch by hunk",
            )
        try:
            new_content, changed = apply_hunk(
                str(current.get("content", "")),
                hunks[hunk_index],
                str(action),
            )
        except ValueError as exc:
            raise self._typed_error("INVALID_REQUEST", str(exc)) from exc

        if not changed:
            return {
                "applied": True,
                "changed": False,
                "path": path,
                "file": current,
            }
        written = runtime.dispatch(
            "file/write",
            {
                "threadId": thread_id,
                "path": path,
                "content": new_content,
                "expectedSha256": current.get("sha256"),
            },
        )
        written_file = written.get("file") if isinstance(written, dict) else None
        if not isinstance(written_file, dict):
            raise self._typed_error("INVALID_REQUEST", "file write failed")
        return {
            "applied": True,
            "changed": True,
            "path": path,
            "file": written_file,
        }

    # -- local desktop handlers ------------------------------------------

    def _worktree_list(self, params: dict[str, Any]) -> dict[str, Any]:
        workspace: Any = params.get("workspacePath")
        if workspace is None:
            workspace = params.get("workspaceRoot")
        if workspace is None:
            workspace = params.get("root")
        if workspace is None:
            workspace = params.get("path")
        if workspace is None:
            thread_id = params.get("threadId")
            project_id = params.get("projectId")
            if thread_id is not None or project_id is not None:
                if not self._enable_upstream:
                    raise self._typed_error(
                        "INVALID_REQUEST",
                        "git/worktree/list requires workspacePath when upstream is disabled",
                        -32602,
                    )
                runtime = self._runtime()
                runtime._load()
                application = runtime._application
                from ._upstream.core.application.errors import ApplicationError

                try:
                    if thread_id is not None:
                        if not isinstance(thread_id, str) or not thread_id.strip():
                            raise self._typed_error(
                                "INVALID_REQUEST",
                                "threadId must be a non-empty string",
                                -32602,
                            )
                        workspace = str(
                            application.workspaces.resolve(thread_id).root
                        )
                    else:
                        if not isinstance(project_id, str) or not project_id.strip():
                            raise self._typed_error(
                                "INVALID_REQUEST",
                                "projectId must be a non-empty string",
                                -32602,
                            )
                        workspace = str(
                            application.projects.read(project_id).canonical_path
                        )
                except ApplicationError as exc:
                    raise RpcError(
                        -32000,
                        exc.user_message,
                        {
                            "code": exc.code,
                            "retryable": exc.retryable,
                            "details": exc.details,
                        },
                    ) from exc
            else:
                raise self._typed_error(
                    "INVALID_REQUEST",
                    "git/worktree/list requires workspacePath, threadId or projectId",
                    -32602,
                )
        if not isinstance(workspace, str) or not workspace.strip():
            raise self._typed_error(
                "INVALID_REQUEST",
                "workspacePath must be a non-empty string",
                -32602,
            )
        return worktree_list.worktree_list_result(
            workspace, base_branch=params.get("baseBranch")
        )

    def _telemetry_consent_get(self, _params: dict[str, Any]) -> dict[str, Any]:
        return telemetry_consent.get_telemetry_consent(root=self._state_dir)

    def _telemetry_consent_set(self, params: dict[str, Any]) -> dict[str, Any]:
        unknown = set(params) - {"enabled", "payloadVersion"}
        if unknown:
            raise self._typed_error(
                "INVALID_REQUEST",
                "unsupported telemetry/consent/set field(s): "
                + ", ".join(sorted(unknown)),
                -32602,
            )
        enabled = params.get("enabled")
        if not isinstance(enabled, bool):
            raise self._typed_error(
                "INVALID_REQUEST",
                "telemetry/consent/set requires a boolean enabled",
                -32602,
            )
        payload_version = params.get("payloadVersion")
        if payload_version is not None and (
            not isinstance(payload_version, str) or not payload_version.strip()
        ):
            raise self._typed_error(
                "INVALID_REQUEST",
                "payloadVersion must be a non-empty string",
                -32602,
            )
        try:
            return telemetry_consent.set_telemetry_consent(
                enabled,
                payload_version=payload_version,
                root=self._state_dir,
            )
        except RpcError as exc:
            if exc.data is None:
                exc.data = {"code": "INVALID_REQUEST", "retryable": False}
            raise
    # -- git panel handlers ---------------------------------------------

    @staticmethod
    def _require_thread(params: dict[str, Any], method: str) -> str:
        thread_id = params.get("threadId")
        if not isinstance(thread_id, str) or not thread_id.strip():
            raise RpcError(-32602, f"{method} requires threadId")
        return thread_id

    def _git_root(self, thread_id: str) -> str:
        """The repository root for a thread, or a typed Git-unavailable error."""
        status = self._runtime().dispatch("git/status", {"threadId": thread_id})
        root = status.get("status", {}).get("repositoryRoot")
        if not isinstance(root, str) or not root:
            raise self._typed_error("GIT_UNAVAILABLE", "Git repository unavailable")
        return root

    def _git_panel(self, params: dict[str, Any], method: str) -> dict[str, Any]:
        thread_id = self._require_thread(params, method)
        from ._upstream.core.application.errors import ApplicationError

        try:
            return self._git_panel_inner(method, thread_id, params)
        except git_panel.GitPanelError as exc:
            code = "INVALID_REQUEST" if method.endswith("/checkout") else "GIT_UNAVAILABLE"
            raise self._typed_error(code, str(exc)) from exc
        except ApplicationError as exc:
            raise RpcError(
                -32000,
                exc.user_message,
                {"code": exc.code, "retryable": exc.retryable, "details": exc.details},
            ) from exc

    def _git_panel_inner(
        self, method: str, thread_id: str, params: dict[str, Any]
    ) -> dict[str, Any]:
        if method == "git/branch/list":
            return {"branches": git_panel.list_branches(self._git_root(thread_id))}
        if method == "git/branch/checkout":
            branch = params.get("branch")
            if not isinstance(branch, str) or not branch.strip():
                raise self._typed_error(
                    "INVALID_REQUEST", "git/branch/checkout requires branch", -32602
                )
            self._require_trusted(thread_id)
            return git_panel.checkout_branch(self._git_root(thread_id), branch)
        if method == "git/pull-request/list":
            return git_panel.list_pull_requests(self._git_root(thread_id))
        if method == "git/pull-request/files":
            number = params.get("number")
            if isinstance(number, bool) or not isinstance(number, int) or number <= 0:
                raise self._typed_error(
                    "INVALID_REQUEST",
                    "git/pull-request/files requires a positive number",
                    -32602,
                )
            return git_panel.list_pull_request_files(
                self._git_root(thread_id), number
            )
        raise self._typed_error("INVALID_REQUEST", f"unknown git method {method}")

    def _require_trusted(self, thread_id: str) -> None:
        runtime = self._runtime()
        runtime._load()
        application = runtime._application
        application.workspaces.resolve(thread_id, require_trusted=True)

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
        if method == "editor/complete":
            if not self._enable_upstream:
                raise RpcError(
                    -32603,
                    "editor/complete requires the upstream runtime",
                    {
                        "code": "EDITOR_COMPLETION_UNAVAILABLE",
                        "retryable": False,
                        "correlationId": "editor-complete",
                    },
                )
            # Ensure DEEPCODE_HOME is set by the upstream runtime before the
            # completion service resolves config and credentials.
            self._runtime()
            from .editor_completion import complete_editor

            return complete_editor(params)
        if method == "savvy/status":
            return savvy.get_savvy_status()
        if method == "savvy/set-enabled":
            enabled = params.get("enabled")
            if not isinstance(enabled, bool):
                raise RpcError(
                    -32602, "savvy/set-enabled requires a boolean enabled"
                )
            return savvy.set_savvy_enabled(enabled)
        if method == "savvy/setup":
            return savvy.run_savvy_setup(params)
        if method == "savvy/task":
            return savvy_tasks.handle_savvy_task(params)
        if method == "marketplace/status":
            return self._marketplace_service().status(params)
        if method == "marketplace/wallet":
            return self._marketplace_service().wallet(params)
        if method == "marketplace/jobs":
            return self._marketplace_service().jobs(params)
        if method == "marketplace/job":
            return self._marketplace_service().job(params)
        if method == "marketplace/workers":
            return self._marketplace_service().workers(params)
        if method == "marketplace/receipts":
            return self._marketplace_service().receipts(params)
        if method == "marketplace/disputes":
            return self._marketplace_service().disputes(params)
        if method == "marketplace/reputation":
            return self._marketplace_service().reputation(params)
        if method == "marketplace/command":
            return self._marketplace_service().command(params)
        if method == "gate/check":
            return self._gate_check(params)
        if method == "workflow/start":
            snapshot = self._workflow(params)
            workflow = snapshot.get("workflow") if isinstance(snapshot, dict) else None
            if (
                isinstance(workflow, dict)
                and workflow.get("errorCode") == "kernel_unavailable"
            ):
                raise self._typed_error(
                    "kernel_unavailable",
                    workflow.get("errorMessage") or "kernel_unavailable",
                    -32005,
                )
            return snapshot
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
        if method == "git/apply-hunk":
            return self._apply_hunk(params)
        if method == "git/worktree/list":
            return self._worktree_list(params)
        if method == "telemetry/consent/get":
            return self._telemetry_consent_get(params)
        if method == "telemetry/consent/set":
            return self._telemetry_consent_set(params)
        if method == "git/branch/list":
            return self._git_panel(params, method)
        if method == "git/branch/checkout":
            return self._git_panel(params, method)
        if method == "git/pull-request/list":
            return self._git_panel(params, method)
        if method == "git/pull-request/files":
            return self._git_panel(params, method)
        # Desktop RPC parity: the 70 methods that used to delegate to the
        # pinned upstream app-server dispatcher are implemented locally in
        # app_server/rpc/ over the vendored core services.
        if method == "approval/respond":
            return self._runtime_rpc(method, params)
        if method == "automation/create":
            return self._runtime_rpc(method, params)
        if method == "automation/list":
            return self._runtime_rpc(method, params)
        if method == "automation/remove":
            return self._runtime_rpc(method, params)
        if method == "automation/run":
            return self._runtime_rpc(method, params)
        if method == "automation/runs":
            return self._runtime_rpc(method, params)
        if method == "automation/update":
            return self._runtime_rpc(method, params)
        if method == "diagnostics/read":
            return self._runtime_rpc(method, params)
        if method == "dictation/status":
            return self._runtime_rpc(method, params)
        if method == "dictation/transcribe":
            return self._runtime_rpc(method, params)
        if method == "directory/list":
            return self._runtime_rpc(method, params)
        if method == "event/replay":
            return self._runtime_rpc(method, params)
        if method == "file/list":
            return self._runtime_rpc(method, params)
        if method == "file/read":
            return self._runtime_rpc(method, params)
        if method == "file/write":
            return self._runtime_rpc(method, params)
        if method == "git/diff":
            return self._runtime_rpc(method, params)
        if method == "git/discard":
            return self._runtime_rpc(method, params)
        if method == "git/status":
            return self._runtime_rpc(method, params)
        if method == "hooks/list":
            return self._runtime_rpc(method, params)
        if method == "mcp/list":
            return self._runtime_rpc(method, params)
        if method == "mcp/presets":
            return self._runtime_rpc(method, params)
        if method == "mcp/probe":
            return self._runtime_rpc(method, params)
        if method == "mcp/remove":
            return self._runtime_rpc(method, params)
        if method == "mcp/set-enabled":
            return self._runtime_rpc(method, params)
        if method == "mcp/upsert":
            return self._runtime_rpc(method, params)
        if method == "model/list":
            return self._runtime_rpc(method, params)
        if method == "preset/current":
            return self._runtime_rpc(method, params)
        if method == "preset/list":
            return self._runtime_rpc(method, params)
        if method == "preset/select":
            return self._runtime_rpc(method, params)
        if method == "project/add":
            return self._runtime_rpc(method, params)
        if method == "project/list":
            return self._runtime_rpc(method, params)
        if method == "project/update":
            return self._runtime_rpc(method, params)
        if method == "provider/discover":
            return self._runtime_rpc(method, params)
        if method == "provider/list":
            return self._runtime_rpc(method, params)
        if method == "provider/logout":
            return self._runtime_rpc(method, params)
        if method == "provider/remove":
            return self._runtime_rpc(method, params)
        if method == "provider/test":
            return self._runtime_rpc(method, params)
        if method == "provider/upsert":
            return self._runtime_rpc(method, params)
        if method == "settings/read":
            return self._runtime_rpc(method, params)
        if method == "settings/update":
            return self._runtime_rpc(method, params)
        if method == "skill/read":
            return self._runtime_rpc(method, params)
        if method == "skills/delete":
            return self._runtime_rpc(method, params)
        if method == "skills/import":
            return self._runtime_rpc(method, params)
        if method == "skills/list":
            return self._runtime_rpc(method, params)
        if method == "skills/set-enabled":
            return self._runtime_rpc(method, params)
        if method == "terminal/close":
            return self._runtime_rpc(method, params)
        if method == "terminal/create":
            return self._runtime_rpc(method, params)
        if method == "terminal/list":
            return self._runtime_rpc(method, params)
        if method == "terminal/read":
            return self._runtime_rpc(method, params)
        if method == "terminal/resize":
            return self._runtime_rpc(method, params)
        if method == "terminal/write":
            return self._runtime_rpc(method, params)
        if method == "test/discover":
            return self._runtime_rpc(method, params)
        if method == "test/run":
            return self._runtime_rpc(method, params)
        if method == "thread/archive":
            return self._runtime_rpc(method, params)
        if method == "thread/delete":
            return self._runtime_rpc(method, params)
        if method == "thread/fork":
            return self._runtime_rpc(method, params)
        if method == "thread/list":
            return self._runtime_rpc(method, params)
        if method == "thread/model":
            return self._runtime_rpc(method, params)
        if method == "thread/rename":
            return self._runtime_rpc(method, params)
        if method == "thread/resume":
            return self._runtime_rpc(method, params)
        if method == "thread/start":
            return self._runtime_rpc(method, params)
        if method == "turn/enqueue":
            return self._runtime_rpc(method, params)
        if method == "turn/interrupt":
            return self._runtime_rpc(method, params)
        if method == "turn/read":
            return self._runtime_rpc(method, params)
        if method == "turn/retry":
            return self._runtime_rpc(method, params)
        if method == "turn/start":
            return self._runtime_rpc(method, params)
        if method == "turn/steer":
            return self._runtime_rpc(method, params)
        if method == "workflow/interrupt":
            return self._runtime_rpc(method, params)
        if method == "workflow/respond":
            return self._runtime_rpc(method, params)
        if method == "workflow/retry":
            return self._runtime_rpc(method, params)
        if isinstance(method, str) and (
            method in UPSTREAM_METHODS or method in UNSUPPORTED_METHODS
        ):
            raise RpcError(
                UNSUPPORTED_METHOD_CODE,
                f"UNSUPPORTED_METHOD: {method} — not implemented by the desktop app-server",
            )
        raise RpcError(-32601, f"method not found: {method}")

    def _runtime_rpc(self, method: str, params: Any) -> Any:
        """Run one locally implemented RPC method over the vendored core services."""
        if not self._enable_upstream:
            raise RpcError(
                UNSUPPORTED_METHOD_CODE,
                f"UNSUPPORTED_METHOD: {method} — not implemented by the desktop app-server",
            )
        if not isinstance(params, dict):
            raise RpcError(
                -32602,
                "params must be an object",
                {"code": "INVALID_REQUEST", "retryable": False},
            )
        runtime = self._runtime()
        runtime._load()
        connection = (
            runtime._peer.connection
            if runtime._peer is not None
            else runtime._connection
        )
        if connection is not None and not connection.initialized:
            raise RpcError(
                -32002,
                "initialize must be called first",
                {"code": "NOT_INITIALIZED", "retryable": False},
            )
        from .rpc import RpcHandlers

        handlers = RpcHandlers(
            runtime._application, client_surface=runtime.client_surface()
        )
        return handlers.dispatch(method, params)

    # -- stdio loop -------------------------------------------------------

    def serve(self, input: Any = None) -> None:
        if self._enable_upstream:
            self._serve_upstream(input)
            return
        stream = input or sys.stdin
        for status, payload in _iter_framed_lines(stream, MAX_FRAME_BYTES):
            if status in ("too_large", "utf8_error"):
                self._emit({"jsonrpc": "2.0", "id": None,
                            "error": {"code": -32700, "message": payload}})
                continue
            line = payload.strip()
            if not line:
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
        timeouts, and stable error data; Dirgha text framing, strict UTF-8
        validation, and the 4 MiB oversized-frame check are kept around it.
        """
        stream = input or sys.stdin
        runtime = self._runtime()

        def send(encoded: bytes) -> None:
            self._sink.write(encoded.decode("utf-8"))
            self._sink.flush()

        peer = None
        try:
            peer = runtime.connect(send, self._dispatch)
            for status, payload in _iter_framed_lines(stream, MAX_FRAME_BYTES):
                if peer.closed:
                    break
                if status in ("too_large", "utf8_error"):
                    self._emit({"jsonrpc": "2.0", "id": None,
                                "error": {"code": -32700, "message": payload}})
                    continue
                line = payload.strip()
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
    # The Linux AppImage launcher exports PYTHONHOME/PYTHONPATH/LD_LIBRARY_PATH
    # pointing into the mounted bundle; scrub them before any tool command can
    # inherit them (the frozen sidecar does not need them).
    from .env_scrub import scrub_launcher_env
    from .startup_locks import (
        clear_stale_locks,
        install_shutdown_signals,
        remove_pid_file,
        write_pid_file,
    )

    scrub_launcher_env()
    paths = resolve_state_paths()
    # A previous process that died without cleanup leaves lock files behind;
    # its PID record proves the owner is gone before they are removed.
    clear_stale_locks(paths.state_dir)
    pid_file = write_pid_file(paths.state_dir)
    install_shutdown_signals()
    server = AppServer(ArtifactStore(paths.artifact_dir), state_dir=paths.state_dir)
    try:
        server.serve()
    finally:
        server.close()
        remove_pid_file(pid_file)
    return 0
