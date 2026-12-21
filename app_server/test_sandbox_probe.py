"""Tests for the bubblewrap probe fallback in harness/sandbox.

A VM or locked-down container can have ``bwrap`` installed but still deny the
mount/pid namespaces the wrapper needs. ``_bwrap_usable`` probes that once and
caches the verdict in ``_BWRAP_PROBE_RESULT``, so ``sandbox_backend`` degrades
to ``"none"`` instead of every command failing at runtime. These tests mock
``shutil.which``/``subprocess.run`` and pin ``platform.system`` to ``"Linux"``;
they never invoke a real ``bwrap``.
"""

from __future__ import annotations

import subprocess
import unittest
from unittest import mock

from app_server._upstream.core.harness import sandbox


def _completed(returncode: int) -> subprocess.CompletedProcess:
    return subprocess.CompletedProcess(args=[], returncode=returncode)


class BwrapProbeTest(unittest.TestCase):
    def setUp(self) -> None:
        sandbox._BWRAP_PROBE_RESULT = None

    def tearDown(self) -> None:
        sandbox._BWRAP_PROBE_RESULT = None

    def test_missing_bwrap_binary_is_not_usable(self) -> None:
        with mock.patch.object(sandbox.shutil, "which", return_value=None) as which, \
                mock.patch.object(sandbox.subprocess, "run") as run:
            self.assertFalse(sandbox._bwrap_usable())
        which.assert_called_once_with("bwrap")
        # Nothing to probe: no subprocess at all.
        run.assert_not_called()
        self.assertIs(sandbox._BWRAP_PROBE_RESULT, False)

    def test_missing_bwrap_binary_backend_is_none_on_linux(self) -> None:
        with mock.patch.object(
            sandbox.platform, "system", return_value="Linux"
        ), mock.patch.object(sandbox.shutil, "which", return_value=None):
            self.assertEqual(sandbox.sandbox_backend(), "none")

    def test_failed_probe_is_false_and_cached(self) -> None:
        with mock.patch.object(
            sandbox.shutil, "which", return_value="/usr/bin/bwrap"
        ), mock.patch.object(
            sandbox.subprocess, "run", return_value=_completed(1)
        ) as run:
            self.assertFalse(sandbox._bwrap_usable())
            # The verdict is cached: a second call does not probe again.
            self.assertFalse(sandbox._bwrap_usable())
        run.assert_called_once()
        self.assertEqual(run.call_args.args[0][0], "/usr/bin/bwrap")
        self.assertIs(sandbox._BWRAP_PROBE_RESULT, False)

    def test_probe_oserror_is_false(self) -> None:
        with mock.patch.object(
            sandbox.shutil, "which", return_value="/usr/bin/bwrap"
        ), mock.patch.object(
            sandbox.subprocess, "run", side_effect=OSError("denied")
        ):
            self.assertFalse(sandbox._bwrap_usable())
        self.assertIs(sandbox._BWRAP_PROBE_RESULT, False)

    def test_successful_probe_is_true_and_cached(self) -> None:
        with mock.patch.object(
            sandbox.shutil, "which", return_value="/usr/bin/bwrap"
        ), mock.patch.object(
            sandbox.subprocess, "run", return_value=_completed(0)
        ) as run:
            self.assertTrue(sandbox._bwrap_usable())
            self.assertTrue(sandbox._bwrap_usable())
        run.assert_called_once()
        self.assertIs(sandbox._BWRAP_PROBE_RESULT, True)

    def test_successful_probe_backend_is_bwrap_on_linux(self) -> None:
        with mock.patch.object(
            sandbox.platform, "system", return_value="Linux"
        ), mock.patch.object(
            sandbox.shutil, "which", return_value="/usr/bin/bwrap"
        ), mock.patch.object(
            sandbox.subprocess, "run", return_value=_completed(0)
        ):
            self.assertEqual(sandbox.sandbox_backend(), "bwrap")

    def test_wrap_argv_command_degrades_when_probe_fails(self) -> None:
        inner_argv = ["/bin/echo", "hello"]
        policy = sandbox.SandboxPolicy(writable_roots=("/tmp/workspace",))
        with mock.patch.object(
            sandbox.platform, "system", return_value="Linux"
        ), mock.patch.object(
            sandbox.shutil, "which", return_value="/usr/bin/bwrap"
        ), mock.patch.object(
            sandbox.subprocess, "run", return_value=_completed(1)
        ):
            wrapped = sandbox.wrap_argv_command(inner_argv, policy)
        self.assertEqual(wrapped.backend, "none")
        self.assertEqual(wrapped.argv, inner_argv)
        # Degrade safely: a copy of the argv, never the caller's list.
        self.assertIsNot(wrapped.argv, inner_argv)


if __name__ == "__main__":
    unittest.main()
