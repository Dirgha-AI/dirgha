"""Tests for app_server.startup_locks (stale-lock cleanup and SIGTERM)."""

from __future__ import annotations

import json
import os
import signal
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from app_server import startup_locks
from app_server.startup_locks import (
    PID_FILE_NAME,
    clear_stale_locks,
    install_shutdown_signals,
    pid_alive,
    read_pid_file,
    remove_pid_file,
    write_pid_file,
)


class StartupLocksTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.state_dir = Path(self._tmp.name)

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _lock(self, name: str) -> Path:
        path = self.state_dir / name
        path.write_text("", encoding="utf-8")
        return path

    def test_removes_locks_left_by_a_dead_process(self) -> None:
        migration = self._lock("deepcode.sqlite3.migration.lock")
        application = self._lock("deepcode.sqlite3.application.lock")
        pid_file = self.state_dir / PID_FILE_NAME
        pid_file.write_text(json.dumps({"pid": 999_999_999}), encoding="utf-8")

        removed = clear_stale_locks(self.state_dir)

        self.assertEqual(sorted(removed), sorted([migration, application]))
        self.assertFalse(migration.exists())
        self.assertFalse(application.exists())
        self.assertFalse(pid_file.exists())

    def test_leaves_locks_alone_while_the_owner_is_alive(self) -> None:
        lock = self._lock("deepcode.sqlite3.migration.lock")
        write_pid_file(self.state_dir)

        self.assertEqual(clear_stale_locks(self.state_dir), [])
        self.assertTrue(lock.exists())
        self.assertEqual(read_pid_file(self.state_dir / PID_FILE_NAME), os.getpid())

    def test_leaves_locks_alone_without_a_pid_record(self) -> None:
        lock = self._lock("deepcode.sqlite3.migration.lock")

        self.assertEqual(clear_stale_locks(self.state_dir), [])
        self.assertTrue(lock.exists())

    def test_leaves_unrelated_lock_files_alone(self) -> None:
        unrelated = self._lock("management.lock")
        pid_file = self.state_dir / PID_FILE_NAME
        pid_file.write_text(json.dumps({"pid": 999_999_999}), encoding="utf-8")

        self.assertEqual(clear_stale_locks(self.state_dir), [])
        self.assertTrue(unrelated.exists())
        self.assertFalse(pid_file.exists())

    def test_remove_pid_file_only_removes_its_own_record(self) -> None:
        path = write_pid_file(self.state_dir)
        remove_pid_file(path)
        self.assertFalse(path.exists())

        foreign = self.state_dir / PID_FILE_NAME
        foreign.write_text(json.dumps({"pid": 999_999_999}), encoding="utf-8")
        remove_pid_file(foreign)
        self.assertTrue(foreign.exists())

    def test_pid_alive_rejects_non_positive_pids(self) -> None:
        self.assertFalse(pid_alive(0))
        self.assertFalse(pid_alive(-1))
        self.assertTrue(pid_alive(os.getpid()))

    def test_pid_alive_uses_windows_probe_on_nt(self) -> None:
        with mock.patch.object(startup_locks.os, "name", "nt"), mock.patch.object(
            startup_locks, "_pid_alive_windows", return_value=True
        ) as windows_probe:
            self.assertTrue(pid_alive(4321))
        windows_probe.assert_called_once_with(4321)

    def test_sigterm_raises_system_exit_so_finally_blocks_run(self) -> None:
        previous_term = signal.getsignal(signal.SIGTERM)
        previous_int = signal.getsignal(signal.SIGINT)
        try:
            install_shutdown_signals()
            with self.assertRaises(SystemExit) as caught:
                os.kill(os.getpid(), signal.SIGTERM)
            self.assertEqual(caught.exception.code, 128 + signal.SIGTERM)
        finally:
            signal.signal(signal.SIGTERM, previous_term)
            signal.signal(signal.SIGINT, previous_int)


if __name__ == "__main__":
    unittest.main()
