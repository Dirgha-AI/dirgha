#!/usr/bin/env python3
"""Stress the packaged desktop sidecar over its real JSON-RPC stdio transport.

This harness measures a shipped frozen binary (`deepcode-app-server`), not the
Python source tree. It drives three workloads against one subprocess:

1. concurrent read RPCs across a bounded worker pool
2. repeated POSIX terminal create / write / output / resize / close cycles
3. process-tree RSS sampling for the whole run

All latency figures are reported as p50 / p95 / p99 (nearest-rank) with the raw
samples retained in the JSON output so a reader can recompute them. The exit
code is non-zero on any JSON-RPC error, missing terminal marker or timeout.

Usage:
  python3 bench/desktop-sidecar-stress.py \
      --binary desktop/build/sidecar/dist/deepcode-app-server/deepcode-app-server \
      --out stress.json --tree .
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import platform
import queue
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

INITIALIZE_PARAMS = {
    "protocolVersion": "1.0",
    "clientInfo": {"name": "dirgha-sidecar-stress", "version": "1"},
}


def percentile(samples: list[float], p: float) -> float | None:
    if not samples:
        return None
    ordered = sorted(samples)
    rank = max(1, math.ceil((p / 100.0) * len(ordered)))
    return ordered[min(rank, len(ordered)) - 1]


def summarize(samples: list[float]) -> dict[str, Any]:
    ordered = sorted(samples)
    return {
        "count": len(ordered),
        "minMs": round(ordered[0], 3) if ordered else None,
        "p50Ms": round(percentile(ordered, 50), 3) if ordered else None,
        "p95Ms": round(percentile(ordered, 95), 3) if ordered else None,
        "p99Ms": round(percentile(ordered, 99), 3) if ordered else None,
        "maxMs": round(ordered[-1], 3) if ordered else None,
        "meanMs": round(sum(ordered) / len(ordered), 3) if ordered else None,
    }


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def git_info(tree: Path | None) -> dict[str, Any]:
    if tree is None:
        return {}
    info: dict[str, Any] = {"path": str(tree.resolve())}
    try:
        head = subprocess.run(
            ["git", "-C", str(tree), "rev-parse", "HEAD"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout.strip()
        status = subprocess.run(
            ["git", "-C", str(tree), "status", "--porcelain"],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        info.update(
            {
                "head": head,
                "dirtyFiles": len([line for line in status.splitlines() if line.strip()]),
            }
        )
    except (OSError, subprocess.CalledProcessError):
        info["head"] = None
    return info


def read_proc_rss_kb() -> dict[int, tuple[int, int]]:
    """Return pid -> (ppid, rssKb) for Linux /proc; empty elsewhere."""
    table: dict[int, tuple[int, int]] = {}
    proc = Path("/proc")
    if not proc.is_dir():
        return table
    for entry in proc.iterdir():
        if not entry.name.isdigit():
            continue
        try:
            status = (entry / "status").read_text(encoding="utf-8", errors="ignore")
        except OSError:
            continue
        ppid = -1
        rss = 0
        for line in status.splitlines():
            if line.startswith("PPid:"):
                ppid = int(line.split()[1])
            elif line.startswith("VmRSS:"):
                rss = int(line.split()[1])
        table[int(entry.name)] = (ppid, rss)
    return table


def process_tree_rss_kb(root_pid: int) -> tuple[int, int]:
    """Return (mainRssKb, treeRssKb) for root_pid and its descendants."""
    table = read_proc_rss_kb()
    if root_pid not in table:
        return 0, 0
    main_rss = table[root_pid][1]
    children: dict[int, list[int]] = {}
    for pid, (ppid, _rss) in table.items():
        children.setdefault(ppid, []).append(pid)
    total = 0
    stack = [root_pid]
    seen: set[int] = set()
    while stack:
        pid = stack.pop()
        if pid in seen:
            continue
        seen.add(pid)
        total += table.get(pid, (-1, 0))[1]
        stack.extend(children.get(pid, ()))
    return main_rss, total


class RssSampler(threading.Thread):
    def __init__(self, pid: int, interval_s: float, enabled: bool = True) -> None:
        super().__init__(daemon=True)
        self.pid = pid
        self.interval_s = interval_s
        self.enabled = enabled
        self.stop_event = threading.Event()
        self.peak_main_kb = 0
        self.peak_tree_kb = 0
        self.samples = 0

    def run(self) -> None:
        if not self.enabled:
            return
        while not self.stop_event.is_set():
            main_kb, tree_kb = process_tree_rss_kb(self.pid)
            if main_kb:
                self.samples += 1
                self.peak_main_kb = max(self.peak_main_kb, main_kb)
                self.peak_tree_kb = max(self.peak_tree_kb, tree_kb)
            self.stop_event.wait(self.interval_s)

    def stop(self) -> None:
        self.stop_event.set()
        self.join(timeout=2)

    def snapshot(self) -> dict[str, Any]:
        main_kb, tree_kb = process_tree_rss_kb(self.pid)
        self.peak_main_kb = max(self.peak_main_kb, main_kb)
        self.peak_tree_kb = max(self.peak_tree_kb, tree_kb)
        return {
            "supported": Path("/proc").is_dir(),
            "samples": self.samples,
            "peakMainKb": self.peak_main_kb,
            "peakTreeKb": self.peak_tree_kb,
            "finalMainKb": main_kb,
            "finalTreeKb": tree_kb,
        }


class RpcError(RuntimeError):
    pass


class RpcClient:
    """Thread-safe JSON-RPC line client bound to one sidecar process."""

    def __init__(self, binary: Path, env: dict[str, str], stderr_path: Path) -> None:
        self.stderr_handle = stderr_path.open("wb")
        self.process = subprocess.Popen(
            [str(binary)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=self.stderr_handle,
            env=env,
            bufsize=0,
        )
        assert self.process.stdin is not None and self.process.stdout is not None
        self._write_lock = threading.Lock()
        self._pending_lock = threading.Lock()
        self._pending: dict[int, tuple[threading.Event, list[Any]]] = {}
        self._next_id = 0
        self._closed = False
        self.notifications: list[dict[str, Any]] = []
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _read_loop(self) -> None:
        assert self.process.stdout is not None
        for raw in iter(self.process.stdout.readline, b""):
            line = raw.decode("utf-8", errors="replace").strip()
            if not line:
                continue
            try:
                message = json.loads(line)
            except json.JSONDecodeError:
                continue
            message_id = message.get("id")
            if message_id is None:
                if len(self.notifications) < 2000:
                    self.notifications.append(
                        {"method": message.get("method"), "paramsKeys": sorted((message.get("params") or {}).keys())}
                    )
                continue
            with self._pending_lock:
                entry = self._pending.pop(message_id, None)
            if entry is not None:
                entry[1].append(message)
                entry[0].set()
        # Wake every waiter if the process exits.
        with self._pending_lock:
            waiters = list(self._pending.values())
            self._pending.clear()
        for event, holder in waiters:
            holder.append({"error": {"message": "sidecar stdout closed"}})
            event.set()

    def call(self, method: str, params: dict[str, Any] | None = None, timeout: float = 30.0) -> tuple[Any, float]:
        event = threading.Event()
        holder: list[Any] = []
        with self._pending_lock:
            if self._closed:
                raise RpcError("client closed")
            self._next_id += 1
            request_id = self._next_id
            self._pending[request_id] = (event, holder)
        payload = {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or {}}
        line = (json.dumps(payload, ensure_ascii=False) + "\n").encode("utf-8")
        started = time.perf_counter()
        try:
            with self._write_lock:
                assert self.process.stdin is not None
                self.process.stdin.write(line)
                self.process.stdin.flush()
        except OSError as exc:
            with self._pending_lock:
                self._pending.pop(request_id, None)
            raise RpcError(f"write failed for {method}: {exc}") from exc
        if not event.wait(timeout):
            with self._pending_lock:
                self._pending.pop(request_id, None)
            raise RpcError(f"timeout after {timeout}s waiting for {method}")
        elapsed_ms = (time.perf_counter() - started) * 1000.0
        if not holder:
            raise RpcError(f"no response for {method}")
        message = holder[0]
        if "error" in message:
            raise RpcError(f"{method} failed: {json.dumps(message['error'])[:400]}")
        return message.get("result"), elapsed_ms

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self.call("shutdown", {}, timeout=5.0)
        except Exception:
            pass
        try:
            assert self.process.stdin is not None
            self.process.stdin.close()
        except OSError:
            pass
        try:
            self.process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            self.process.terminate()
            try:
                self.process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        self._reader.join(timeout=2)
        self.stderr_handle.close()

    def stderr_tail(self, limit: int = 4000) -> str:
        try:
            self.stderr_handle.flush()
        except ValueError:
            return ""
        path = Path(self.stderr_handle.name)
        if not path.exists():
            return ""
        data = path.read_bytes()
        return data[-limit:].decode("utf-8", errors="replace")


def run_read_workload(
    client: RpcClient,
    project_id: str,
    requests: int,
    concurrency: int,
) -> dict[str, Any]:
    calls = [
        ("project/list", {}),
        ("mcp/presets", {}),
        ("settings/read", {}),
        ("provider/list", {}),
        ("diagnostics/read", {}),
        ("dictation/status", {}),
        ("skills/list", {"projectId": project_id}),
        ("hooks/list", {"projectId": project_id}),
        ("mcp/list", {}),
        ("thread/list", {}),
    ]
    task_queue: queue.Queue[int] = queue.Queue()
    for index in range(requests):
        task_queue.put(index)
    samples: list[float] = []
    errors: list[str] = []
    lock = threading.Lock()
    per_method: dict[str, list[float]] = {}

    def worker() -> None:
        while True:
            try:
                index = task_queue.get_nowait()
            except queue.Empty:
                return
            method, params = calls[index % len(calls)]
            try:
                _result, elapsed = client.call(method, params, timeout=60.0)
                with lock:
                    samples.append(elapsed)
                    per_method.setdefault(method, []).append(elapsed)
            except Exception as exc:  # noqa: BLE001 - recorded as a failure
                with lock:
                    errors.append(f"{method}: {exc}")
            finally:
                task_queue.task_done()

    started = time.perf_counter()
    threads = [threading.Thread(target=worker, daemon=True) for _ in range(concurrency)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    elapsed_s = time.perf_counter() - started
    return {
        "requests": requests,
        "concurrency": concurrency,
        "errors": errors,
        "latency": summarize(samples),
        "throughputPerSec": round(len(samples) / elapsed_s, 2) if elapsed_s else None,
        "wallSeconds": round(elapsed_s, 3),
        "perMethod": {method: summarize(values) for method, values in sorted(per_method.items())},
        "samplesMs": [round(value, 3) for value in samples],
    }


def run_terminal_churn(
    client: RpcClient,
    thread_ids: list[str],
    cycles_per_worker: int,
    timeout_s: float = 15.0,
) -> dict[str, Any]:
    create_ms: list[float] = []
    write_ms: list[float] = []
    resize_ms: list[float] = []
    close_ms: list[float] = []
    marker_ms: list[float] = []
    read_calls = 0
    errors: list[str] = []
    lock = threading.Lock()
    terminals_completed = 0

    def record(bucket: list[float], value: float) -> None:
        with lock:
            bucket.append(value)

    def worker(worker_index: int, thread_id: str) -> None:
        nonlocal read_calls, terminals_completed
        for cycle in range(cycles_per_worker):
            terminal_id: str | None = None
            try:
                result, elapsed = client.call("terminal/create", {"threadId": thread_id}, timeout=30.0)
                record(create_ms, elapsed)
                terminal_id = result["terminal"]["terminalId"]
                nonce = f"{worker_index}-{cycle}-{int(time.time() * 1000) % 100000}"
                marker = f"MARK-{nonce}"
                # Construct the marker at runtime so the literal string is not
                # present in the echoed input line.
                command = f"printf '%s%s-%s\\n' M ARK {nonce}\n"
                _result, elapsed = client.call(
                    "terminal/write",
                    {"threadId": thread_id, "terminalId": terminal_id, "data": command},
                    timeout=30.0,
                )
                record(write_ms, elapsed)
                marker_started = time.perf_counter()
                offset = 0
                collected = ""
                deadline = marker_started + timeout_s
                while time.perf_counter() < deadline:
                    result, _elapsed = client.call(
                        "terminal/read",
                        {"threadId": thread_id, "terminalId": terminal_id, "offset": offset},
                        timeout=30.0,
                    )
                    with lock:
                        read_calls += 1
                    chunk = result.get("data", "")
                    collected += chunk
                    offset = result.get("nextOffset", offset)
                    if marker in collected:
                        record(marker_ms, (time.perf_counter() - marker_started) * 1000.0)
                        break
                    if result.get("exited") and not chunk:
                        break
                    time.sleep(0.01)
                else:
                    raise RpcError(f"marker timeout for {terminal_id}; tail={collected[-200:]!r}")
                if marker not in collected:
                    raise RpcError(f"marker missing for {terminal_id}; tail={collected[-200:]!r}")
                _result, elapsed = client.call(
                    "terminal/resize",
                    {"threadId": thread_id, "terminalId": terminal_id, "columns": 100, "rows": 30},
                    timeout=30.0,
                )
                record(resize_ms, elapsed)
                _result, elapsed = client.call(
                    "terminal/close",
                    {"threadId": thread_id, "terminalId": terminal_id},
                    timeout=30.0,
                )
                record(close_ms, elapsed)
                terminal_id = None
                with lock:
                    terminals_completed += 1
            except Exception as exc:  # noqa: BLE001 - recorded as a failure
                with lock:
                    errors.append(f"worker {worker_index} cycle {cycle}: {exc}")
                if terminal_id is not None:
                    try:
                        client.call(
                            "terminal/close",
                            {"threadId": thread_id, "terminalId": terminal_id},
                            timeout=10.0,
                        )
                    except Exception:
                        pass

    started = time.perf_counter()
    threads = [
        threading.Thread(target=worker, args=(index, thread_id), daemon=True)
        for index, thread_id in enumerate(thread_ids)
    ]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    elapsed_s = time.perf_counter() - started
    return {
        "workers": len(thread_ids),
        "cyclesPerWorker": cycles_per_worker,
        "terminalsCompleted": terminals_completed,
        "terminalsExpected": len(thread_ids) * cycles_per_worker,
        "errors": errors,
        "wallSeconds": round(elapsed_s, 3),
        "create": summarize(create_ms),
        "write": summarize(write_ms),
        "markerOutput": summarize(marker_ms),
        "resize": summarize(resize_ms),
        "close": summarize(close_ms),
        "readCalls": read_calls,
        "samples": {
            "createMs": [round(value, 3) for value in create_ms],
            "writeMs": [round(value, 3) for value in write_ms],
            "markerMs": [round(value, 3) for value in marker_ms],
            "resizeMs": [round(value, 3) for value in resize_ms],
            "closeMs": [round(value, 3) for value in close_ms],
        },
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--binary", required=True, help="Path to the packaged deepcode-app-server executable")
    parser.add_argument("--out", help="Write JSON results to this path (also printed to stdout)")
    parser.add_argument("--tree", help="Repository root for commit / dirty metadata")
    parser.add_argument("--requests", type=int, default=400, help="Total concurrent read RPCs")
    parser.add_argument("--concurrency", type=int, default=16, help="Concurrent worker threads for read RPCs")
    parser.add_argument("--terminal-workers", type=int, default=4, help="Threads driving terminal churn")
    parser.add_argument("--terminal-cycles", type=int, default=10, help="Terminal cycles per worker")
    parser.add_argument("--rss-interval-ms", type=int, default=50)
    parser.add_argument("--keep-state", action="store_true", help="Keep the temporary state directory")
    args = parser.parse_args()

    binary = Path(args.binary).resolve()
    if not binary.is_file():
        print(f"sidecar binary not found: {binary}", file=sys.stderr)
        return 2
    if os.name == "nt":
        print("terminal churn requires POSIX PTY support; run on Linux/macOS", file=sys.stderr)
        return 2

    state_root = Path(tempfile.mkdtemp(prefix="dirgha-sidecar-stress-"))
    project_dir = state_root / "project"
    project_dir.mkdir()
    (project_dir / "README.md").write_text("fixture\n", encoding="utf-8")
    (project_dir / "package.json").write_text(
        json.dumps({"name": "stress-fixture", "private": True}), encoding="utf-8"
    )
    home_dir = state_root / "home"
    home_dir.mkdir()
    artifacts_dir = state_root / "artifacts"
    artifacts_dir.mkdir()
    stderr_path = state_root / "sidecar.stderr.log"

    env = os.environ.copy()
    env.update(
        {
            "DEEPCODE_HOME": str(home_dir),
            "DEEPCODE_SESSIONS_DIR": str(home_dir / "sessions"),
            "DIRGHA_ARTIFACT_DIR": str(artifacts_dir),
        }
    )

    started_utc = datetime.now(timezone.utc).isoformat()
    client = RpcClient(binary, env, stderr_path)
    sampler = RssSampler(client.process.pid, args.rss_interval_ms / 1000.0)
    sampler.start()

    result: dict[str, Any] = {
        "harness": "bench/desktop-sidecar-stress.py",
        "startedUtc": started_utc,
        "binary": {
            "path": str(binary),
            "bytes": binary.stat().st_size,
            "sha256": sha256_file(binary),
        },
        "tree": git_info(Path(args.tree) if args.tree else None),
        "host": {
            "hostname": socket.gethostname(),
            "platform": platform.platform(),
            "machine": platform.machine(),
            "cpuCount": os.cpu_count(),
            "python": platform.python_version(),
        },
        "args": {
            "requests": args.requests,
            "concurrency": args.concurrency,
            "terminalWorkers": args.terminal_workers,
            "terminalCycles": args.terminal_cycles,
            "rssIntervalMs": args.rss_interval_ms,
        },
        "status": "failed",
        "errors": [],
    }

    try:
        init_result, init_ms = client.call("initialize", INITIALIZE_PARAMS, timeout=60.0)
        result["initialize"] = {"ms": round(init_ms, 3), "protocolVersion": init_result.get("protocolVersion")}

        added, _elapsed = client.call(
            "project/add",
            {"path": str(project_dir), "displayName": "Stress Fixture", "trustState": "trusted"},
            timeout=30.0,
        )
        project_id = added["project"]["id"]

        thread_ids: list[str] = []
        for index in range(args.terminal_workers):
            started_thread, _elapsed = client.call(
                "thread/start",
                {
                    "projectId": project_id,
                    "title": f"stress worker {index}",
                    "workspacePath": str(project_dir),
                },
                timeout=30.0,
            )
            thread_ids.append(started_thread["thread"]["id"])

        result["reads"] = run_read_workload(client, project_id, args.requests, args.concurrency)
        result["terminals"] = run_terminal_churn(client, thread_ids, args.terminal_cycles)

        _listed, _elapsed = client.call("thread/list", {}, timeout=30.0)
        result["sidecarRss"] = sampler.snapshot()
        result["notificationsObserved"] = len(client.notifications)
        errors = list(result["reads"]["errors"]) + list(result["terminals"]["errors"])
        result["errors"] = errors
        if (
            result["reads"]["latency"]["count"] == args.requests
            and result["terminals"]["terminalsCompleted"] == args.terminal_workers * args.terminal_cycles
            and not errors
        ):
            result["status"] = "passed"
    except Exception as exc:  # noqa: BLE001 - captured in the report
        result["errors"].append(f"fatal: {exc}")
    finally:
        try:
            result["sidecarRss"] = sampler.snapshot()
        except Exception:
            pass
        sampler.stop()
        client.close()
        result["sidecarStderrTail"] = client.stderr_tail()
        if not result.get("sidecarRss"):
            result["sidecarRss"] = sampler.snapshot()
        result["completedUtc"] = datetime.now(timezone.utc).isoformat()
        if args.keep_state:
            result["stateDir"] = str(state_root)
        else:
            shutil.rmtree(state_root, ignore_errors=True)

    serialized = json.dumps(result, indent=2)
    if args.out:
        Path(args.out).write_text(serialized + "\n", encoding="utf-8")
    print(serialized)
    summary = {
        "status": result["status"],
        "readsP50Ms": (result.get("reads") or {}).get("latency", {}).get("p50Ms"),
        "readsP95Ms": (result.get("reads") or {}).get("latency", {}).get("p95Ms"),
        "readsP99Ms": (result.get("reads") or {}).get("latency", {}).get("p99Ms"),
        "terminalsCompleted": (result.get("terminals") or {}).get("terminalsCompleted"),
        "markerP95Ms": (result.get("terminals") or {}).get("markerOutput", {}).get("p95Ms"),
        "rssPeakMainKb": (result.get("sidecarRss") or {}).get("peakMainKb"),
        "rssPeakTreeKb": (result.get("sidecarRss") or {}).get("peakTreeKb"),
        "errors": result.get("errors"),
    }
    print("SUMMARY " + json.dumps(summary), file=sys.stderr)
    return 0 if result["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
