"""PID-liveness cleanup for the App Server's state-directory locks.

An unclean exit (SIGKILL, power loss) can leave advisory lock files and a
stale PID record behind. Advisory locks are released by the kernel when the
process dies, so a leftover lock file does not block a new process — but the
PID record lets the next start prove the owner is gone and remove the stale
files, so diagnostics and state backups do not carry them forever.

The App Server writes its PID on start and removes it on a clean exit.
SIGTERM and SIGINT are turned into ``SystemExit`` so the ``finally`` block in
``server.main`` runs and releases every lock it holds.
"""

from __future__ import annotations

import json
import os
import signal
from pathlib import Path

PID_FILE_NAME = "app-server.pid"


def pid_alive(pid: int) -> bool:
    """Whether a process with this PID exists (signal 0 probe)."""
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return True


def read_pid_file(path: Path) -> int | None:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    pid = payload.get("pid") if isinstance(payload, dict) else None
    return pid if isinstance(pid, int) and pid > 0 else None


def clear_stale_locks(state_dir: Path) -> list[Path]:
    """Remove lock files left by a dead App Server process.

    Only runs when a PID record exists and its process is gone: without that
    proof a lock file may belong to a live process and is left alone.
    """
    state_dir = Path(state_dir)
    pid_file = state_dir / PID_FILE_NAME
    pid = read_pid_file(pid_file)
    if pid is None or pid_alive(pid):
        return []
    removed: list[Path] = []
    for candidate in sorted(state_dir.glob("*.lock")):
        try:
            candidate.unlink()
            removed.append(candidate)
        except OSError:
            pass
    try:
        pid_file.unlink()
    except OSError:
        pass
    return removed


def write_pid_file(state_dir: Path) -> Path:
    state_dir = Path(state_dir)
    state_dir.mkdir(parents=True, exist_ok=True)
    path = state_dir / PID_FILE_NAME
    path.write_text(json.dumps({"pid": os.getpid()}), encoding="utf-8")
    return path


def remove_pid_file(path: Path) -> None:
    """Remove the PID record only when it still names this process."""
    try:
        if read_pid_file(path) == os.getpid():
            path.unlink()
    except OSError:
        pass


def install_shutdown_signals() -> None:
    """Turn SIGTERM/SIGINT into SystemExit so finally blocks release locks."""

    def _exit(signum: int, _frame: object) -> None:
        raise SystemExit(128 + signum)

    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            signal.signal(sig, _exit)
        except (ValueError, OSError):
            # Not the main thread or unsupported platform: leave defaults.
            pass


__all__ = [
    "PID_FILE_NAME",
    "clear_stale_locks",
    "install_shutdown_signals",
    "pid_alive",
    "read_pid_file",
    "remove_pid_file",
    "write_pid_file",
]
