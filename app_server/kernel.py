"""Client for the Dirgha kernel (`dirgha-native-host --mcp`).

The kernel is a separate line-delimited JSON-RPC 2.0 stdio process
(crates/native-host). `KernelClient` starts it, keeps one long-lived
connection, and answers `tools/call` requests; if the binary is not
available the caller falls back to the local brief renderer.
"""

from __future__ import annotations

import json
import shutil
import subprocess
import threading
from pathlib import Path
from typing import Any


class KernelClient:
    def __init__(self, binary: str | None = None, timeout: float = 30.0) -> None:
        resolved = binary or shutil.which("dirgha-native-host")
        if not resolved:
            # The repo build output, relative to this package: app_server/ → repo root.
            candidate = Path(__file__).resolve().parent.parent / "target" / "release" / "dirgha-native-host"
            if candidate.is_file():
                resolved = str(candidate)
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
