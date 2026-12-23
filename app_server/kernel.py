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


class KernelClient:
    def __init__(self, binary: str | None = None, timeout: float = 30.0) -> None:
        resolved = binary or _resolve_kernel_binary()
        self._timeout = timeout
        self._proc: subprocess.Popen[str] | None = None
        self._lock = threading.Lock()
        self._next_id = 0
        self.available = False
        if resolved:
            try:
                self._proc = subprocess.Popen(
                    [resolved, "--mcp"],
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    text=True,
                )
                self.available = True
            except OSError:
                self._proc = None

    def call(self, tool: str, arguments: dict[str, Any]) -> dict[str, Any] | None:
        """One `tools/call`; None when the kernel is unavailable or errors."""
        if not self._proc or not self._proc.stdin or not self._proc.stdout:
            return None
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
            except (OSError, ValueError):
                self.available = False
                return None
            if not line:
                self.available = False
                return None
            try:
                response = json.loads(line)
            except json.JSONDecodeError:
                return None
            if "error" in response:
                return None
            return response.get("result")

    def close(self) -> None:
        if self._proc:
            try:
                self._proc.terminate()
            except OSError:
                pass
            self._proc = None
            self.available = False
