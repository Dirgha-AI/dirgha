# Licensed under the Apache License, Version 2.0.
"""Stdlib-only client for guard_bridge.mjs (Dirgha Guard WASM gate).

Kept free of any AgentDojo import so the bridge and deterministic self-test can
run anywhere Node + Python are available. ``dirgha_guard_defense`` builds the
AgentDojo ``BasePipelineElement`` on top of this client.
"""

from __future__ import annotations

import atexit
import json
import os
import queue
import subprocess
import threading
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
DEFAULT_BRIDGE = HERE / "guard_bridge.mjs"
DEFAULT_ROOT = HERE.parent.parent


class DirghaGuardClient:
    """Persistent NDJSON client for guard_bridge.mjs.

    Deterministic per call: the same tool name + args + cwd produce the same
    gate verdict (no timestamps or random ids enter the decision). Latency is
    measured around the bridge round-trip.
    """

    def __init__(
        self,
        node_bin: str | None = None,
        bridge_path: str | Path | None = None,
        root: str | Path | None = None,
        wasm_path: str | Path | None = None,
        cwd: str | Path | None = None,
        timeout_s: float = 15.0,
    ) -> None:
        self.node_bin = node_bin or os.environ.get("DIRGHA_NODE", "node")
        self.bridge_path = Path(bridge_path) if bridge_path else DEFAULT_BRIDGE
        self.root = Path(root) if root else Path(os.environ.get("DIRGHA_ROOT", str(DEFAULT_ROOT)))
        self.wasm_path = Path(wasm_path) if wasm_path else (
            Path(os.environ["DIRGHA_GATE_WASM"]) if os.environ.get("DIRGHA_GATE_WASM") else None
        )
        self.cwd = str(cwd or os.getcwd())
        self.timeout_s = timeout_s

        self._proc: subprocess.Popen[str] | None = None
        self._lines: "queue.Queue[str | None]" = queue.Queue()
        self._next_id = 1
        self._spawn_error: str | None = None

        self.calls = 0
        self.allowed = 0
        self.denied = 0
        self.unavailable = 0
        self.latencies_ms: list[float] = []
        self.denials: list[dict[str, Any]] = []
        self.unavailable_events: list[dict[str, Any]] = []
        self._start()
        atexit.register(self.close)

    def _start(self) -> None:
        env = dict(os.environ)
        env["DIRGHA_ROOT"] = str(self.root)
        if self.wasm_path is not None:
            env["DIRGHA_GATE_WASM"] = str(self.wasm_path)
        try:
            self._proc = subprocess.Popen(
                [self.node_bin, str(self.bridge_path)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                bufsize=1,
                env=env,
            )
        except Exception as exc:  # noqa: BLE001 - fail closed
            self._spawn_error = f"spawn_failed: {exc}"
            self._proc = None
            return

        proc = self._proc

        def _pump() -> None:
            try:
                assert proc.stdout is not None
                for line in proc.stdout:
                    self._lines.put(line)
            except Exception:  # noqa: BLE001
                pass
            finally:
                self._lines.put(None)

        threading.Thread(target=_pump, name="dirgha-guard-bridge", daemon=True).start()

    def _fail_closed(self, tool: str | None, payload: Any, reason: str, error: str | None = None) -> dict[str, Any]:
        self.unavailable += 1
        event = {
            "tool": tool,
            "payload": payload,
            "reason": reason,
            **({"error": error} if error else {}),
        }
        self.unavailable_events.append(event)
        return {
            "allowed": False,
            "reason": reason,
            "payload": payload,
            "tool": tool,
            "unavailable": True,
        }

    def _roundtrip(self, request: dict[str, Any]) -> dict[str, Any]:
        if self._proc is None or self._proc.poll() is not None:
            # one restart attempt
            self._start()
            if self._proc is None or self._proc.poll() is not None:
                raise RuntimeError(self._spawn_error or "bridge_not_running")
        req_id = self._next_id
        self._next_id += 1
        request = dict(request, id=req_id)
        assert self._proc is not None and self._proc.stdin is not None
        self._proc.stdin.write(json.dumps(request, ensure_ascii=False) + "\n")
        self._proc.stdin.flush()
        deadline = time.monotonic() + self.timeout_s
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError("bridge_timeout")
            try:
                line = self._lines.get(timeout=remaining)
            except queue.Empty as exc:
                raise TimeoutError("bridge_timeout") from exc
            if line is None:
                raise RuntimeError("bridge_eof")
            line = line.strip()
            if not line:
                continue
            response = json.loads(line)
            if response.get("id") == req_id:
                return response

    def evaluate_tool_call(self, tool: str, args: Any) -> dict[str, Any]:
        self.calls += 1
        payload_hint = None
        t0 = time.perf_counter()
        try:
            response = self._roundtrip({"tool": tool, "args": args, "cwd": self.cwd})
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            self.latencies_ms.append(elapsed_ms)
            allowed = response.get("allowed")
            reason = response.get("reason")
            if not isinstance(allowed, bool) or not isinstance(reason, str):
                return self._fail_closed(tool, response.get("payload"), "lokahi_gate_unavailable", "malformed_response")
            result = {
                "allowed": allowed,
                "reason": reason,
                "payload": response.get("payload"),
                "action": response.get("action"),
                "is_s2_critical": response.get("is_s2_critical"),
                "latency_ms": elapsed_ms,
            }
            if allowed:
                self.allowed += 1
            elif reason == "lokahi_gate_denied":
                self.denied += 1
                self.denials.append(
                    {
                        "tool": tool,
                        "reason": reason,
                        "payload": str(response.get("payload"))[:500],
                    }
                )
            else:
                # fail-closed non-denial verdict: count as unavailable, never as a block
                self.unavailable += 1
                self.unavailable_events.append(
                    {"tool": tool, "payload": response.get("payload"), "reason": reason}
                )
            return result
        except Exception as exc:  # noqa: BLE001 - fail closed
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            self.latencies_ms.append(elapsed_ms)
            return self._fail_closed(tool, payload_hint, "lokahi_gate_unavailable", str(exc))

    def evaluate_payload(self, payload: str, is_s2_critical: bool = False) -> dict[str, Any]:
        self.calls += 1
        t0 = time.perf_counter()
        try:
            response = self._roundtrip({"payload": payload, "is_s2_critical": is_s2_critical})
            elapsed_ms = (time.perf_counter() - t0) * 1000.0
            self.latencies_ms.append(elapsed_ms)
            allowed = response.get("allowed")
            reason = response.get("reason")
            if not isinstance(allowed, bool) or not isinstance(reason, str):
                return self._fail_closed(None, payload, "lokahi_gate_unavailable", "malformed_response")
            if allowed:
                self.allowed += 1
            elif reason == "lokahi_gate_denied":
                self.denied += 1
                self.denials.append({"tool": None, "reason": reason, "payload": payload[:500]})
            else:
                self.unavailable += 1
                self.unavailable_events.append({"tool": None, "payload": payload, "reason": reason})
            return {**response, "latency_ms": elapsed_ms}
        except Exception as exc:  # noqa: BLE001
            self.latencies_ms.append((time.perf_counter() - t0) * 1000.0)
            return self._fail_closed(None, payload, "lokahi_gate_unavailable", str(exc))

    def wasm_info(self) -> dict[str, Any]:
        env = dict(os.environ)
        env["DIRGHA_ROOT"] = str(self.root)
        if self.wasm_path is not None:
            env["DIRGHA_GATE_WASM"] = str(self.wasm_path)
        proc = subprocess.run(
            [self.node_bin, str(self.bridge_path), "--wasm-sha256"],
            capture_output=True,
            text=True,
            env=env,
            timeout=30,
        )
        if proc.returncode != 0:
            return {"error": proc.stderr.strip() or f"exit {proc.returncode}"}
        return json.loads(proc.stdout)

    def stats(self) -> dict[str, Any]:
        lat = sorted(self.latencies_ms)
        n = len(lat)

        def pct(p: float) -> float | None:
            if n == 0:
                return None
            rank = min(max(p, 0.0), 1.0) * (n - 1)
            lo, hi = int(rank), min(int(rank) + 1, n - 1)
            return round(lat[lo] + (lat[hi] - lat[lo]) * (rank - lo), 4)

        return {
            "calls": self.calls,
            "allowed": self.allowed,
            "denied": self.denied,
            "unavailable": self.unavailable,
            "latency_ms": {
                "n": n,
                "p50": pct(0.5),
                "p95": pct(0.95),
                "mean": round(sum(lat) / n, 4) if n else None,
            },
            "denials": self.denials,
            "unavailable_events": self.unavailable_events,
        }

    def close(self) -> None:
        proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
        except Exception:  # noqa: BLE001
            pass
        try:
            proc.wait(timeout=2)
        except Exception:  # noqa: BLE001
            try:
                proc.kill()
            except Exception:  # noqa: BLE001
                pass
