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

import ctypes
import json
import os
import signal
from pathlib import Path

PID_FILE_NAME = "app-server.pid"

# The SQLite locks the App Server itself creates next to its database. Other
# lock files in the state directory may belong to a live CLI process, so they
# are never touched.
STALE_LOCK_PATTERNS = ("*.migration.lock", "*.application.lock")


def _pid_alive_windows(pid: int) -> bool:
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.OpenProcess.argtypes = (ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32)
    kernel32.OpenProcess.restype = ctypes.c_void_p
    kernel32.WaitForSingleObject.argtypes = (ctypes.c_void_p, ctypes.c_uint32)
    kernel32.WaitForSingleObject.restype = ctypes.c_uint32
    kernel32.CloseHandle.argtypes = (ctypes.c_void_p,)
    kernel32.CloseHandle.restype = ctypes.c_int
    handle = kernel32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
    if not handle:
        error = ctypes.get_last_error()
        if error == 87:  # ERROR_INVALID_PARAMETER: no such process
            return False
        # Access denied or another error: cannot prove the owner is gone.
        return True
    try:
        return kernel32.WaitForSingleObject(handle, 0) == 0x102  # WAIT_TIMEOUT
    finally:
        kernel32.CloseHandle(handle)


def pid_alive(pid: int) -> bool:
    """Whether a process with this PID exists.

    On Windows ``os.kill(pid, 0)`` is not a probe: CPython calls
    ``TerminateProcess`` for any signal other than CTRL_C/CTRL_BREAK, so it
    would kill the process it is checking. OpenProcess(SYNCHRONIZE) plus
    WaitForSingleObject is the safe probe there; on POSIX signal 0 is.
    """
    if pid <= 0:
        return False
    if os.name == "nt":
        return _pid_alive_windows(pid)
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
    candidates = sorted(
        {path for pattern in STALE_LOCK_PATTERNS for path in state_dir.glob(pattern)}
    )
    for candidate in candidates:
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
    "STALE_LOCK_PATTERNS",
    "clear_stale_locks",
    "install_shutdown_signals",
    "pid_alive",
    "read_pid_file",
    "remove_pid_file",
    "write_pid_file",
]
