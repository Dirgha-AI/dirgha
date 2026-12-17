"""Real Windows ConPTY integration coverage for the vendored terminal service."""

from __future__ import annotations

import builtins
import ctypes
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from app_server._upstream.app_server.connection import ConnectionState
from app_server._upstream.app_server.dispatcher import Dispatcher
from app_server._upstream.app_server.protocol.models import Request
from app_server._upstream.core.application.errors import NotSupportedApplicationError
from app_server._upstream.core.application.event_service import EventBroker
from app_server._upstream.core.application.project_service import ProjectService
from app_server._upstream.core.application.terminal_service import TerminalService
from app_server._upstream.core.application.thread_service import ThreadService
from app_server._upstream.core.application.workspace_service import WorkspaceService
from app_server._upstream.core.domain.project import TrustState
from app_server._upstream.core.persistence.database import Database
from app_server._upstream.core.sessions import SessionStore

pytestmark = pytest.mark.skipif(
    os.name != "nt", reason="Windows ConPTY integration tests run only on Windows"
)


def _wait_until(predicate, *, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.05)
    raise AssertionError("condition did not become true before the timeout")


def _read_all(
    dispatcher: Dispatcher, thread_id: str, terminal_id: str
) -> tuple[str, dict[str, object]]:
    chunks: list[str] = []
    offset = 0
    page: dict[str, object] = {}
    for _ in range(64):
        page = dispatcher.dispatch(
            Request(
                "terminal/read",
                {
                    "threadId": thread_id,
                    "terminalId": terminal_id,
                    "offset": offset,
                    "limit": 4096,
                },
            )
        )
        chunks.append(str(page["data"]))
        if not page["hasMore"]:
            return "".join(chunks), page
        offset = int(page["nextOffset"])
    raise AssertionError("terminal output did not fit the bounded read loop")


def _process_alive(pid: int) -> bool:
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
        raise ctypes.WinError(error)
    try:
        return kernel32.WaitForSingleObject(handle, 0) == 0x102  # WAIT_TIMEOUT
    finally:
        kernel32.CloseHandle(handle)


def _force_kill(pid: int) -> None:
    if _process_alive(pid):
        subprocess.run(
            ["taskkill", "/PID", str(pid), "/T", "/F"],
            capture_output=True,
            check=False,
        )


@pytest.fixture
def terminal_app(tmp_path: Path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    sessions = SessionStore(tmp_path / "sessions")
    database = Database(tmp_path / "state.sqlite3")
    database.initialize()
    broker = EventBroker()
    projects = ProjectService(database)
    threads = ThreadService(database, broker, sessions)
    workspaces = WorkspaceService(database)
    terminals = TerminalService(workspaces, sessions)
    application = SimpleNamespace(
        projects=projects,
        threads=threads,
        workspaces=workspaces,
        terminals=terminals,
        session_store=sessions,
        broker=broker,
    )
    try:
        project = projects.add(
            str(workspace), display_name="ConPTY test", trust_state=TrustState.TRUSTED
        )
        thread = threads.start(
            project.id,
            title="Windows ConPTY integration",
            inherit_default_preset=False,
        )
        yield application, thread, workspace
    finally:
        terminals.close_all()
        sessions.close()
        database.close()


def _dispatcher(application: SimpleNamespace) -> Dispatcher:
    connection = ConnectionState(application.broker)
    connection.initialize("windows-terminal-test")
    return Dispatcher(application, connection)


@pytest.mark.parametrize(
    ("shell_name", "echo_command", "thread_command"),
    [
        pytest.param(
            "cmd.exe",
            "echo CONPTY-ECHO-OK",
            "echo %DEEPCODE_THREAD_ID%",
            id="cmd",
        ),
        pytest.param(
            "powershell.exe",
            "Write-Output 'CONPTY-ECHO-OK'",
            "Write-Output $env:DEEPCODE_THREAD_ID",
            id="powershell",
        ),
    ],
)
def test_windows_terminal_rpc_echo_resize_exit_and_list(
    terminal_app, monkeypatch, shell_name, echo_command, thread_command
):
    shell = shutil.which(shell_name)
    if shell is None:
        pytest.skip(f"{shell_name} is not installed")
    monkeypatch.setenv("SHELL", shell)
    application, thread, workspace = terminal_app
    dispatcher = _dispatcher(application)
    events: list[tuple[str, dict[str, object]]] = []
    token = application.terminals.subscribe(
        lambda method, payload: events.append((method, payload))
    )
    try:
        created = dispatcher.dispatch(
            Request(
                "terminal/create",
                {"threadId": thread.id, "columns": 111, "rows": 37},
            )
        )
        assert set(created) == {"terminal"}
        info = created["terminal"]
        assert set(info) == {
            "terminalId",
            "threadId",
            "pid",
            "columns",
            "rows",
            "workspacePath",
        }
        terminal_id = info["terminalId"]
        assert info["threadId"] == thread.id
        assert info["columns"] == 111
        assert info["rows"] == 37
        assert Path(str(info["workspacePath"])) == workspace.resolve()
        session = application.terminals._sessions[terminal_id]
        assert session.process.get_size() == (37, 111)

        deletion_lease = application.session_store.acquire_deletion_lease(thread.id)
        assert deletion_lease is None

        assert dispatcher.dispatch(
            Request(
                "terminal/write",
                {
                    "threadId": thread.id,
                    "terminalId": terminal_id,
                    "data": echo_command + "\r",
                },
            )
        )["written"] > 0
        assert dispatcher.dispatch(
            Request(
                "terminal/write",
                {
                    "threadId": thread.id,
                    "terminalId": terminal_id,
                    "data": thread_command + "\r",
                },
            )
        )["written"] > 0

        def output_received() -> bool:
            output, _ = _read_all(dispatcher, thread.id, terminal_id)
            return "CONPTY-ECHO-OK" in output and thread.id in output

        _wait_until(output_received)
        resized = dispatcher.dispatch(
            Request(
                "terminal/resize",
                {
                    "threadId": thread.id,
                    "terminalId": terminal_id,
                    "columns": 132,
                    "rows": 44,
                },
            )
        )
        assert resized["terminal"]["columns"] == 132
        assert resized["terminal"]["rows"] == 44
        assert session.process.get_size() == (44, 132)

        assert dispatcher.dispatch(
            Request(
                "terminal/write",
                {"threadId": thread.id, "terminalId": terminal_id, "data": "exit\r"},
            )
        )["written"] > 0
        _wait_until(
            lambda: any(
                method == "terminal.exit"
                and payload["terminalId"] == terminal_id
                and payload["threadId"] == thread.id
                and payload["exitCode"] == 0
                for method, payload in events
            )
        )
        output, page = _read_all(dispatcher, thread.id, terminal_id)
        assert "CONPTY-ECHO-OK" in output
        assert thread.id in output
        assert page["exited"] is True
        assert page["exitCode"] == 0
        listed = dispatcher.dispatch(
            Request("terminal/list", {"threadId": thread.id})
        )
        assert listed == {
            "terminals": [
                {
                    "terminal": resized["terminal"],
                    "exited": True,
                    "exitCode": 0,
                }
            ]
        }
        assert any(method == "terminal.output" for method, _ in events)
        assert session.process.process.fileobj.fileno() == -1
        _wait_until(lambda: not _process_alive(int(info["pid"])))
        deletion_lease = application.session_store.acquire_deletion_lease(thread.id)
        assert deletion_lease is not None
        deletion_lease.close()
    finally:
        application.terminals.unsubscribe(token)


def test_windows_terminal_utf8_round_trip(terminal_app, monkeypatch):
    monkeypatch.setenv("SHELL", shutil.which("cmd.exe"))
    application, thread, _workspace = terminal_app
    dispatcher = _dispatcher(application)
    info = dispatcher.dispatch(
        Request("terminal/create", {"threadId": thread.id})
    )["terminal"]
    terminal_id = info["terminalId"]
    marker = "CONPTY-UTF8-café-λ-✓"
    command = subprocess.list2cmdline(
        [sys.executable, "-c", f"print({marker!r}, flush=True)"]
    )
    application.terminals.write(thread.id, terminal_id, command + "\r")
    _wait_until(lambda: marker in _read_all(dispatcher, thread.id, terminal_id)[0])
    application.terminals.write(thread.id, terminal_id, "exit\r")
    _wait_until(
        lambda: application.terminals.list(thread.id)[0]["exited"] is True
    )
    output, page = _read_all(dispatcher, thread.id, terminal_id)
    assert marker in output
    assert page["exitCode"] == 0


def test_windows_terminal_output_stays_bounded(terminal_app, monkeypatch):
    monkeypatch.setenv("SHELL", shutil.which("cmd.exe"))
    application, thread, _workspace = terminal_app
    application.terminals.output_capacity = 4096
    dispatcher = _dispatcher(application)
    info = dispatcher.dispatch(
        Request("terminal/create", {"threadId": thread.id})
    )["terminal"]
    terminal_id = info["terminalId"]
    command = subprocess.list2cmdline(
        [sys.executable, "-c", "print('x' * 8192, flush=True)"]
    )
    application.terminals.write(thread.id, terminal_id, command + "\r")
    application.terminals.write(thread.id, terminal_id, "exit\r")
    _wait_until(
        lambda: application.terminals.list(thread.id)[0]["exited"] is True
    )
    output, page = _read_all(dispatcher, thread.id, terminal_id)
    assert len(output.encode("utf-8")) <= 4096
    assert int(page["availableFrom"]) > 0
    assert page["truncated"] is True
    assert int(page["headOffset"]) > int(page["availableFrom"])


def test_windows_terminal_close_kills_shell_and_child(terminal_app, monkeypatch):
    monkeypatch.setenv("SHELL", shutil.which("cmd.exe"))
    application, thread, workspace = terminal_app
    dispatcher = _dispatcher(application)
    info = dispatcher.dispatch(
        Request("terminal/create", {"threadId": thread.id})
    )["terminal"]
    terminal_id = info["terminalId"]
    shell_pid = int(info["pid"])
    pid_file = workspace / "child.pid"
    child_code = (
        "import os, pathlib, time; "
        "pathlib.Path('child.pid').write_text(str(os.getpid()), encoding='utf-8'); "
        "time.sleep(60)"
    )
    command = subprocess.list2cmdline([sys.executable, "-c", child_code])
    child_pid: int | None = None
    try:
        application.terminals.write(thread.id, terminal_id, command + "\r")
        _wait_until(pid_file.is_file)
        child_pid = int(pid_file.read_text(encoding="utf-8"))
        assert _process_alive(child_pid)
        assert dispatcher.dispatch(
            Request(
                "terminal/close",
                {"threadId": thread.id, "terminalId": terminal_id},
            )
        ) == {"accepted": True}
        _wait_until(lambda: not _process_alive(shell_pid))
        _wait_until(lambda: not _process_alive(child_pid))
        _wait_until(
            lambda: application.terminals.list(thread.id)[0]["exited"] is True
        )
        deletion_lease = application.session_store.acquire_deletion_lease(thread.id)
        assert deletion_lease is not None
        deletion_lease.close()
    finally:
        if child_pid is not None:
            _force_kill(child_pid)
        _force_kill(shell_pid)


def test_windows_terminal_fails_closed_without_pywinpty(terminal_app, monkeypatch):
    application, thread, _workspace = terminal_app
    real_import = builtins.__import__

    def without_winpty(name, *args, **kwargs):
        if name == "winpty" or name.startswith("winpty."):
            raise ImportError("pywinpty disabled for fail-closed test")
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(builtins, "__import__", without_winpty)
    with pytest.raises(NotSupportedApplicationError, match="pywinpty"):
        application.terminals.create(thread.id)
    assert application.terminals.active_count == 0
    deletion_lease = application.session_store.acquire_deletion_lease(thread.id)
    assert deletion_lease is not None
    deletion_lease.close()
