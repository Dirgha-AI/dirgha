"""Client for the Dirgha kernel (`dirgha-native-host --mcp`).

The kernel is a separate line-delimited JSON-RPC 2.0 stdio process
(crates/native-host). `KernelClient` starts it, keeps one long-lived
connection, and answers `tools/call` requests; if the binary is not
available the caller falls back to the local brief renderer.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
from pathlib import Path
from typing import Any

_KERNEL_BINARY = "dirgha-native-host"


def _kernel_executable_name() -> str:
    """The kernel binary's filename on this platform."""
    return f"{_KERNEL_BINARY}.exe" if os.name == "nt" else _KERNEL_BINARY


def _bundled_kernel_path() -> Path | None:
    """The bundle-relative location written by ``desktop/scripts/build-sidecar.py``.

    The release binary is copied beside the frozen sidecar executable (the
    onedir root), which is the directory Tauri ships as the ``app-server/``
    resource. ``None`` outside a frozen bundle: unpackaged runs must not
    resolve a bundle path that does not exist.
    """
    if not getattr(sys, "frozen", False):
        return None
    return Path(sys.executable).resolve().parent / _kernel_executable_name()


def _resolve_kernel_binary() -> str | None:
    """Resolve the kernel binary: packaged copy, then PATH, then repo build."""
    bundled = _bundled_kernel_path()
    if bundled is not None and bundled.is_file():
        return str(bundled)
    on_path = shutil.which(_KERNEL_BINARY)
    if on_path:
        return on_path
    # The repo build output, relative to this package: app_server/ → repo root.
    candidate = (
        Path(__file__).resolve().parent.parent
        / "target"
        / "release"
        / _kernel_executable_name()
    )
    if candidate.is_file():
        return str(candidate)
    return None


def _default_install_root(resolved: str) -> str:
    """Install root for the kernel: repo root for repo builds, else binary dir."""
    binary_parent = Path(resolved).expanduser().resolve().parent
    repo_root = Path(__file__).resolve().parent.parent
    try:
        binary_parent.relative_to(repo_root / "target")
    except ValueError:
        return str(binary_parent)
    sidecar = repo_root / "plugins" / "robotics-physical-ai" / "mujoco_eval_sidecar.py"
    if sidecar.is_file():
        return str(repo_root)
    return str(binary_parent)


#: Directory, relative to the kernel workspace, that holds the native host's
#: persistent audit ledger (``audit-chain.jsonl``) and signing keys. The host
#: opens the ledger at start-up; a fresh install has no directory yet, so the
#: client creates it before spawning the kernel.
AUDIT_DIR_NAME = "data"


def _prepare_workspace(workspace: Path) -> Path:
    """Create the kernel workspace and its audit-ledger directory on first run."""
    workspace.mkdir(parents=True, exist_ok=True)
    audit_dir = workspace / AUDIT_DIR_NAME
    audit_dir.mkdir(parents=True, exist_ok=True)
    return audit_dir


class KernelUnavailable(RuntimeError):
    """The kernel process is missing, exited, or did not answer."""

    code = "kernel_unavailable"


class KernelToolError(RuntimeError):
    """The kernel answered a tool call with a JSON-RPC error."""

    code = "kernel_tool_error"

    def __init__(self, tool: str, message: str, error: Any = None) -> None:
        super().__init__(message)
        self.tool = tool
        self.error = error


def _decode_tool_result(tool: str, result: Any) -> Any:
    """Unwrap the MCP `content` envelope returned by `tools/call`."""
    if not isinstance(result, dict):
        return result
    if result.get("isError") is True:
        raise KernelToolError(tool, f"kernel tool {tool} failed")
    content = result.get("content")
    if isinstance(content, list):
        texts = [
            item.get("text")
            for item in content
            if isinstance(item, dict) and isinstance(item.get("text"), str)
        ]
        for text in texts:
            try:
                return json.loads(text)
            except json.JSONDecodeError:
                continue
        if texts:
            return {"text": texts[0]}
    return result


def run_gate_check(
    kernel: Any, arguments: dict[str, Any], tool: str = "lokahi_verify_action"
) -> Any:
    """Run a gate tool on any kernel client; raise when it is unavailable."""
    invoke = getattr(kernel, "invoke", None)
    if callable(invoke):
        return invoke(tool, arguments)
    result = kernel.call(tool, arguments)
    if result is None:
        raise KernelUnavailable("dirgha-native-host is not available")
    return result


class KernelClient:
    def __init__(
        self,
        binary: str | None = None,
        timeout: float = 30.0,
        *,
        workspace: str | Path | None = None,
    ) -> None:
        resolved = binary or _resolve_kernel_binary()
        self._timeout = timeout
        self._proc: subprocess.Popen[str] | None = None
        self._lock = threading.Lock()
        self._next_id = 0
        self.available = False
        self._workspace = Path(workspace).expanduser().resolve() if workspace else None
        if resolved:
            try:
                if self._workspace is not None:
                    _prepare_workspace(self._workspace)
                env = os.environ.copy()
                if not env.get("DIRGHA_INSTALL_ROOT"):
                    env["DIRGHA_INSTALL_ROOT"] = _default_install_root(resolved)
                if not env.get("HOME") and not env.get("USERPROFILE"):
                    home = (
                        self._workspace / "home"
                        if self._workspace is not None
                        else Path.cwd() / ".dirgha-home"
                    )
                    home.mkdir(parents=True, exist_ok=True)
                    env["HOME"] = str(home)
                    env["USERPROFILE"] = str(home)
                popen_kwargs: dict[str, Any] = {
                    "stdin": subprocess.PIPE,
                    "stdout": subprocess.PIPE,
                    "text": True,
                    "env": env,
                }
                if self._workspace is not None:
                    popen_kwargs["cwd"] = str(self._workspace)
                self._proc = subprocess.Popen([resolved, "--mcp"], **popen_kwargs)
                self.available = True
            except OSError:
                self._proc = None

    def request(self, tool: str, arguments: dict[str, Any]) -> Any:
        """One strict `tools/call`; raises instead of returning a silent None."""
        if not self._proc or not self._proc.stdin or not self._proc.stdout:
            self.available = False
            raise KernelUnavailable("dirgha-native-host is not available")
        with self._lock:
            self._next_id += 1
            request = {
                "jsonrpc": "2.0",
                "id": self._next_id,
                "method": "tools/call",
                "params": {"name": tool, "arguments": arguments},
            }
            try:
                self._proc.stdin.write(json.dumps(request) + "\n")
                self._proc.stdin.flush()
                line = self._proc.stdout.readline()
            except (OSError, ValueError) as error:
                self.available = False
                raise KernelUnavailable(f"dirgha-native-host failed: {error}") from error
            if not line:
                self.available = False
                raise KernelUnavailable("dirgha-native-host exited before answering")
            try:
                response = json.loads(line)
            except json.JSONDecodeError as error:
                raise KernelToolError(tool, f"invalid kernel response: {error}") from error
            if not isinstance(response, dict):
                raise KernelToolError(tool, "invalid kernel response")
            if "error" in response:
                error = response["error"]
                message = (
                    error.get("message")
                    if isinstance(error, dict) and isinstance(error.get("message"), str)
                    else str(error)
                )
                raise KernelToolError(tool, message, error)
            return response.get("result")

    def invoke(self, tool: str, arguments: dict[str, Any]) -> Any:
        """Run one tool and return its decoded JSON payload."""
        return _decode_tool_result(tool, self.request(tool, arguments))

    def call(self, tool: str, arguments: dict[str, Any]) -> dict[str, Any] | None:
        """One `tools/call`; None when the kernel is unavailable or errors."""
        try:
            return self.request(tool, arguments)
        except (KernelUnavailable, KernelToolError):
            return None

    def gate_check(
        self, arguments: dict[str, Any], tool: str = "lokahi_verify_action"
    ) -> Any:
        """Run the local kernel gate; raises KernelUnavailable when unreachable."""
        return self.invoke(tool, arguments)

    def close(self) -> None:
        proc = self._proc
        self._proc = None
        self.available = False
        if proc is None:
            return
        for stream in (proc.stdin, proc.stdout):
            if stream is not None:
                try:
                    stream.close()
                except OSError:
                    pass
        try:
            proc.terminate()
        except OSError:
            pass
        try:
            proc.wait(timeout=2)
        except Exception:  # noqa: BLE001 - best-effort child cleanup
            try:
                proc.kill()
                proc.wait(timeout=2)
            except Exception:  # noqa: BLE001 - best-effort child cleanup
                pass
