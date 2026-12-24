"""Tests for app_server.env_scrub (AppImage launcher environment scrub)."""

from __future__ import annotations

import json
import os
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from app_server import env_scrub
from app_server.env_scrub import (
    RUST_EXEC_ENV_FLAG,
    ScrubOutcome,
    _launcher_delta,
    _native_delta,
    scrub_launcher_env,
)

#: A stand-in hostd that returns the empty delta for an empty environment, so
#: the parity check against the local implementation passes.
_VALID_DELTA_SCRIPT = """#!/bin/sh
cat >/dev/null
echo '{"remove": [], "set": {}}'
"""


def _write_executable(path: Path, body: str) -> None:
    path.write_text(f"{body}\n" if not body.endswith("\n") else body, encoding="utf-8")
    path.chmod(0o755)

PARITY_FIXTURE = (
    Path(__file__).resolve().parents[1]
    / "fixtures"
    / "exec-env"
    / "launcher-scrub-v1.json"
)


def _delta(before: dict[str, str], after: dict[str, str]) -> tuple[list[str], dict[str, str]]:
    """Turn a scrubbed env map into the fixture's {remove, set} delta shape."""
    removed = sorted(name for name in before if name not in after)
    updated = {
        name: value
        for name, value in after.items()
        if name in before and before[name] != value
    }
    return removed, updated


def _hostd_binary() -> str | None:
    """Locate the Rust CLI for parity tests (env override, PATH, repo build)."""
    override = os.environ.get("DIRGHA_HOSTD_BIN")
    if override:
        return override if Path(override).is_file() else None
    found = shutil.which("dirgha-hostd")
    if found:
        return found
    executable = "dirgha-hostd.exe" if os.name == "nt" else "dirgha-hostd"
    root = Path(__file__).resolve().parents[1]
    for profile in ("release", "debug"):
        candidate = root / "target" / profile / executable
        if candidate.is_file():
            return str(candidate)
    return None


def _write_fake_hostd(directory: Path, body: str) -> str:
    """Write an executable stand-in for dirgha-hostd that runs ``body``."""
    script = directory / "dirgha-hostd"
    script.write_text(f"#!/bin/sh\n{body}\n", encoding="utf-8")
    script.chmod(0o755)
    return str(script)


class ScrubLauncherEnvTest(unittest.TestCase):
    def test_removes_python_and_appimage_paths(self) -> None:
        env = {
            "APPDIR": "/tmp/.mount_Dirgha123",
            "PYTHONHOME": "/tmp/.mount_Dirgha123/usr/",
            "PYTHONPATH": "/tmp/.mount_Dirgha123/usr/share/pyshared",
            "PYTHONSTARTUP": "/tmp/.mount_Dirgha123/start.py",
            "PATH": "/tmp/.mount_Dirgha123/usr/bin:/usr/bin:/bin",
            "LD_LIBRARY_PATH": "/tmp/.mount_Dirgha123/usr/lib:/usr/lib/x86_64-linux-gnu",
            "XDG_DATA_DIRS": "/tmp/.mount_Dirgha123/usr/share:/usr/share",
            "GTK_PATH": "/tmp/.mount_Dirgha123/usr/lib/gtk-3.0",
            "GTK_THEME": "Adwaita:light",
        }
        scrub_launcher_env(env)
        self.assertNotIn("PYTHONHOME", env)
        self.assertNotIn("PYTHONPATH", env)
        self.assertNotIn("PYTHONSTARTUP", env)
        self.assertEqual(env["PATH"], "/usr/bin:/bin")
        self.assertEqual(env["LD_LIBRARY_PATH"], "/usr/lib/x86_64-linux-gnu")
        self.assertEqual(env["XDG_DATA_DIRS"], "/usr/share")
        self.assertNotIn("GTK_PATH", env)
        self.assertEqual(env["GTK_THEME"], "Adwaita:light")

    def test_drops_list_var_when_every_entry_is_bundled(self) -> None:
        env = {
            "LD_LIBRARY_PATH": "/opt/squashfs-root/usr/lib:/x/squashfs-root/usr/lib2",
            "PATH": "/usr/bin",
        }
        scrub_launcher_env(env)
        self.assertNotIn("LD_LIBRARY_PATH", env)
        self.assertEqual(env["PATH"], "/usr/bin")

    def test_noop_without_appimage(self) -> None:
        env = {
            "PATH": "/usr/bin:/bin",
            "LD_LIBRARY_PATH": "/usr/lib",
            "PYTHONPATH": "/custom/modules",
        }
        scrub_launcher_env(env)
        self.assertEqual(env["PATH"], "/usr/bin:/bin")
        self.assertEqual(env["LD_LIBRARY_PATH"], "/usr/lib")
        # A user's own PYTHONPATH is not AppImage-scoped but is still cleared:
        # tool commands must not inherit the sidecar's interpreter environment.
        self.assertNotIn("PYTHONPATH", env)


class LauncherScrubParityTest(unittest.TestCase):
    """Run the shared fixture in fixtures/exec-env against the Python scrub.

    The same JSON is read by the Rust tests in
    ``desktop/src-tauri/src/sidecar.rs``, so the two implementations cannot
    drift without one of the suites going red.
    """

    @classmethod
    def setUpClass(cls) -> None:
        if not PARITY_FIXTURE.is_file():
            raise unittest.SkipTest(f"missing parity fixture: {PARITY_FIXTURE}")
        cls.fixture = json.loads(PARITY_FIXTURE.read_text(encoding="utf-8"))
        cls.cases = cls.fixture["cases"]

    def test_fixture_is_well_formed(self) -> None:
        self.assertEqual(self.fixture["schema"], "dirgha.exec-env/v1")
        self.assertGreaterEqual(len(self.cases), 5)
        names = [case["name"] for case in self.cases]
        self.assertEqual(len(names), len(set(names)), "case names must be unique")
        for case in self.cases:
            with self.subTest(case=case["name"]):
                env = case["env"]
                remove = case["expected"]["remove"]
                updated = case["expected"]["set"]
                self.assertEqual(remove, sorted(remove), "remove must be sorted")
                self.assertFalse(set(remove) & set(updated), "a key cannot be removed and set")
                self.assertLessEqual(set(remove), set(env))
                self.assertLessEqual(set(updated), set(env))
                for value in [*env.values(), *updated.values()]:
                    self.assertIsInstance(value, str)

    def test_scrub_matches_shared_fixture(self) -> None:
        executed = 0
        for case in self.cases:
            name = case["name"]
            if case.get("skipPython"):
                # Known Python divergence, pinned in the fixture's
                # knownDivergences block: drop skipPython when _in_appimage
                # adopts the boundary-exact appdir comparison.
                continue
            if case["pathSeparator"] != os.pathsep:
                # AppImage scrub targets Linux; the ';' case belongs to the
                # Windows runner and is asserted there.
                continue

            env = dict(case["env"])
            if case["appdir"]:
                # Production reads the launcher dir from the environment
                # (``target.get("APPDIR", "")``); the fixture keeps it as the
                # caller-supplied field the planned exec-env CLI carries.
                env["APPDIR"] = case["appdir"]
            before = dict(env)
            scrub_launcher_env(env)
            removed, updated = _delta(before, env)

            with self.subTest(case=name):
                self.assertEqual(
                    removed,
                    case["expected"]["remove"],
                    f"{name}: removed keys differ from the fixture",
                )
                self.assertEqual(
                    updated,
                    case["expected"]["set"],
                    f"{name}: rewritten values differ from the fixture",
                )
            executed += 1

        self.assertGreater(executed, 0, "no parity case matched this platform")


class RustExecEnvFlagTest(unittest.TestCase):
    """The DIRGHA_RUST_EXEC_ENV switch (Rust default) and its honest fallbacks."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.fixture = json.loads(PARITY_FIXTURE.read_text(encoding="utf-8"))
        cls.binary = _hostd_binary()

    def setUp(self) -> None:
        self._saved_flag = os.environ.pop(RUST_EXEC_ENV_FLAG, None)

    def tearDown(self) -> None:
        if self._saved_flag is not None:
            os.environ[RUST_EXEC_ENV_FLAG] = self._saved_flag

    def _require_binary(self) -> str:
        if not self.binary:
            self.skipTest("dirgha-hostd is not built or on PATH (set DIRGHA_HOSTD_BIN)")
        return self.binary

    def test_explicit_off_keeps_python_path(self) -> None:
        for value in ("0", "off", "false", "OFF", "False"):
            with self.subTest(value=value), mock.patch.dict(
                os.environ, {RUST_EXEC_ENV_FLAG: value}
            ), mock.patch.object(env_scrub, "_native_delta") as native:
                env = {"PYTHONHOME": "/opt/python", "PATH": "/usr/bin:/bin"}
                outcome = scrub_launcher_env(env)
                self.assertEqual(outcome, ScrubOutcome(source="python"))
                self.assertIsNone(outcome.fallback_reason)
                self.assertNotIn("PYTHONHOME", env)
                self.assertEqual(env["PATH"], "/usr/bin:/bin")
                native.assert_not_called()

    def test_default_uses_rust_when_binary_is_available(self) -> None:
        binary = self._require_binary()
        binary_dir = str(Path(binary).resolve().parent)
        path = binary_dir + os.pathsep + os.environ.get("PATH", "")
        env = {"PYTHONHOME": "/opt/python", "PATH": "/usr/bin"}
        with mock.patch.dict(os.environ, {"PATH": path}, clear=False):
            os.environ.pop(RUST_EXEC_ENV_FLAG, None)
            outcome = scrub_launcher_env(env)
        self.assertEqual(outcome.source, "rust")
        self.assertIsNone(outcome.fallback_reason)
        self.assertNotIn("PYTHONHOME", env)

    def test_empty_flag_behaves_like_auto(self) -> None:
        binary = self._require_binary()
        binary_dir = str(Path(binary).resolve().parent)
        path = binary_dir + os.pathsep + os.environ.get("PATH", "")
        env = {"PYTHONHOME": "/opt/python"}
        with mock.patch.dict(
            os.environ, {RUST_EXEC_ENV_FLAG: "", "PATH": path}, clear=False
        ):
            outcome = scrub_launcher_env(env)
        self.assertEqual(outcome.source, "rust")
        self.assertIsNone(outcome.fallback_reason)

    def test_default_missing_binary_falls_back_with_honest_reason(self) -> None:
        env = {"PYTHONHOME": "/opt/python", "PATH": "/usr/bin:/bin"}
        with mock.patch.dict(os.environ, {}, clear=False), mock.patch.object(
            env_scrub.shutil, "which", return_value=None
        ), mock.patch.object(
            env_scrub,
            "_repo_release_hostd_path",
            return_value=Path(tempfile.gettempdir()) / "dirgha-hostd-absent-default",
        ):
            os.environ.pop(RUST_EXEC_ENV_FLAG, None)
            with self.assertLogs("app_server.env_scrub", level="WARNING") as logs:
                outcome = scrub_launcher_env(env)
        self.assertEqual(outcome.source, "python")
        self.assertEqual(len(logs.output), 1, "a fallback logs exactly one reason")
        reason = outcome.fallback_reason or ""
        self.assertIn("not found", reason)
        self.assertIn("default auto", reason)
        self.assertNotIn("PYTHONHOME", env)

    def test_python_delta_matches_every_fixture_case(self) -> None:
        # The full corpus, including the ';' case, runs everywhere because the
        # separator is passed explicitly instead of coming from os.pathsep.
        self.assertEqual(len(self.fixture["cases"]), 7)
        for case in self.fixture["cases"]:
            with self.subTest(case=case["name"]):
                remove, updated = _launcher_delta(
                    case["env"], case["appdir"], case["pathSeparator"]
                )
                self.assertEqual(remove, case["expected"]["remove"])
                self.assertEqual(updated, case["expected"]["set"])

    def test_native_cli_matches_python_over_fixture_corpus(self) -> None:
        binary = self._require_binary()
        for case in self.fixture["cases"]:
            with self.subTest(case=case["name"]):
                python_delta = _launcher_delta(
                    case["env"], case["appdir"], case["pathSeparator"]
                )
                native_delta = _native_delta(
                    binary, case["env"], case["appdir"], case["pathSeparator"]
                )
                self.assertEqual(native_delta, python_delta)
                self.assertEqual(native_delta[0], case["expected"]["remove"])
                self.assertEqual(native_delta[1], case["expected"]["set"])

    def test_explicit_binary_flag_uses_rust(self) -> None:
        binary = self._require_binary()
        env = {"PYTHONHOME": "/opt/python", "PATH": "/usr/bin"}
        with mock.patch.dict(os.environ, {RUST_EXEC_ENV_FLAG: binary}):
            outcome = scrub_launcher_env(env)
        self.assertEqual(outcome.source, "rust")
        self.assertIsNone(outcome.fallback_reason)
        self.assertNotIn("PYTHONHOME", env)

    def test_auto_flag_resolves_binary_from_path(self) -> None:
        binary = self._require_binary()
        binary_dir = str(Path(binary).resolve().parent)
        path = os.environ.get("PATH", "")
        with mock.patch.dict(
            os.environ,
            {RUST_EXEC_ENV_FLAG: "auto", "PATH": binary_dir + os.pathsep + path},
        ):
            outcome = scrub_launcher_env({})
        self.assertEqual(outcome.source, "rust")
        self.assertIsNone(outcome.fallback_reason)

    def test_missing_binary_falls_back_with_honest_reason(self) -> None:
        missing = str(Path(tempfile.gettempdir()) / "dirgha-hostd-does-not-exist")
        env = {"PYTHONHOME": "/opt/python", "PATH": "/usr/bin"}
        with mock.patch.dict(os.environ, {RUST_EXEC_ENV_FLAG: missing}):
            with self.assertLogs("app_server.env_scrub", level="WARNING") as logs:
                outcome = scrub_launcher_env(env)
        self.assertEqual(outcome.source, "python")
        self.assertIn("not found", outcome.fallback_reason or "")
        self.assertIn("not found", logs.output[0])
        self.assertNotIn("PYTHONHOME", env)

    def test_nonzero_exit_falls_back_with_honest_reason(self) -> None:
        # The interpreter is an executable, but `python scrub-env` is not a
        # valid command, so the CLI exits non-zero.
        env = {"PYTHONHOME": "/opt/python"}
        with mock.patch.dict(os.environ, {RUST_EXEC_ENV_FLAG: sys.executable}):
            with self.assertLogs("app_server.env_scrub", level="WARNING") as logs:
                outcome = scrub_launcher_env(env)
        self.assertEqual(outcome.source, "python")
        self.assertIn("exited", outcome.fallback_reason or "")
        self.assertIn("exited", logs.output[0])
        self.assertNotIn("PYTHONHOME", env)

    def _run_fake_hostd(self, body: str, env: dict[str, str]) -> ScrubOutcome:
        if os.name != "posix":
            self.skipTest("fake hostd scripts need a POSIX shell")
        with tempfile.TemporaryDirectory() as tmp:
            binary = _write_fake_hostd(Path(tmp), body)
            with mock.patch.dict(os.environ, {RUST_EXEC_ENV_FLAG: binary}):
                with self.assertLogs("app_server.env_scrub", level="WARNING"):
                    return scrub_launcher_env(env)

    def test_unparseable_output_falls_back_with_honest_reason(self) -> None:
        env = {"PYTHONHOME": "/opt/python"}
        outcome = self._run_fake_hostd("echo 'not json'", env)
        self.assertEqual(outcome.source, "python")
        self.assertIn("invalid JSON", outcome.fallback_reason or "")
        self.assertNotIn("PYTHONHOME", env)

    def test_malformed_delta_falls_back_with_honest_reason(self) -> None:
        env = {"PYTHONHOME": "/opt/python"}
        outcome = self._run_fake_hostd("""echo '{"remove": "PATH", "set": {}}'""", env)
        self.assertEqual(outcome.source, "python")
        self.assertIn("'remove'", outcome.fallback_reason or "")
        self.assertNotIn("PYTHONHOME", env)

    def test_parity_mismatch_falls_back_with_honest_reason(self) -> None:
        # A well-formed but wrong delta must never be applied: the local
        # implementation's delta wins and the disagreement is reported.
        env = {"PYTHONHOME": "/opt/python", "PATH": "/usr/bin"}
        outcome = self._run_fake_hostd("""echo '{"remove": [], "set": {}}'""", env)
        self.assertEqual(outcome.source, "python")
        self.assertIn("disagreed", outcome.fallback_reason or "")
        self.assertNotIn("PYTHONHOME", env)


class BundledHostdResolutionTest(unittest.TestCase):
    """Resolution order and the bundled-vs-PATH-vs-repo fallback chain.

    ``desktop/scripts/build-sidecar.py`` copies the release ``dirgha-hostd``
    beside the frozen sidecar executable, so a packaged build must resolve that
    copy first. A missing binary must still fall back to Python with exactly one
    reason.
    """

    def setUp(self) -> None:
        if os.name != "posix":
            self.skipTest("fake hostd scripts need a POSIX shell")
        self._saved_flag = {name: os.environ.pop(name, None) for name in (RUST_EXEC_ENV_FLAG,)}
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.bundle_dir = self.root / "app-server"
        self.bundle_dir.mkdir()
        # The frozen sidecar executable lives in the bundle root; hostd sits
        # beside it, exactly where env_scrub looks.
        self.sidecar = self.bundle_dir / "deepcode-app-server"
        _write_executable(self.sidecar, "#!/bin/sh\nexit 0")
        self.bundle_hostd = self.bundle_dir / "dirgha-hostd"

    def tearDown(self) -> None:
        for name, value in self._saved_flag.items():
            if value is not None:
                os.environ[name] = value

    def _frozen(self):
        return mock.patch.multiple(
            sys, frozen=True, executable=str(self.sidecar), create=True
        )

    def test_bundled_binary_is_found_before_path(self) -> None:
        _write_executable(self.bundle_hostd, _VALID_DELTA_SCRIPT)
        path_dir = self.root / "path-bin"
        path_dir.mkdir()
        # A PATH copy that would fail parity: if PATH won, the outcome could
        # not be ``rust`` with an applied delta.
        _write_executable(path_dir / "dirgha-hostd", "#!/bin/sh\necho 'not json'")
        with self._frozen(), mock.patch.dict(
            os.environ,
            {RUST_EXEC_ENV_FLAG: "1", "PATH": str(path_dir) + os.pathsep + os.environ.get("PATH", "")},
        ):
            outcome = scrub_launcher_env({})
        self.assertEqual(outcome.source, "rust")
        self.assertIsNone(outcome.fallback_reason)

    def test_default_resolves_bundled_binary_before_path(self) -> None:
        _write_executable(self.bundle_hostd, _VALID_DELTA_SCRIPT)
        path_dir = self.root / "path-bin"
        path_dir.mkdir()
        _write_executable(path_dir / "dirgha-hostd", "#!/bin/sh\necho 'not json'")
        with self._frozen(), mock.patch.dict(
            os.environ,
            {"PATH": str(path_dir) + os.pathsep + os.environ.get("PATH", "")},
            clear=False,
        ):
            os.environ.pop(RUST_EXEC_ENV_FLAG, None)
            outcome = scrub_launcher_env({})
        self.assertEqual(outcome.source, "rust")
        self.assertIsNone(outcome.fallback_reason)

    def test_bundled_path_is_what_the_build_script_writes(self) -> None:
        with self._frozen():
            self.assertEqual(
                env_scrub._bundled_hostd_path(), self.bundle_hostd.resolve()
            )

    def test_not_frozen_has_no_bundled_candidate(self) -> None:
        self.assertIsNone(env_scrub._bundled_hostd_path())

    def test_path_fallback_when_bundle_has_no_binary(self) -> None:
        path_dir = self.root / "path-bin"
        path_dir.mkdir()
        _write_executable(path_dir / "dirgha-hostd", _VALID_DELTA_SCRIPT)
        for value in (None, "", "auto"):
            label = "unset" if value is None else repr(value)
            with self.subTest(flag=label):
                with self._frozen(), mock.patch.dict(
                    os.environ,
                    {"PATH": str(path_dir) + os.pathsep + os.environ.get("PATH", "")},
                    clear=False,
                ):
                    if value is None:
                        os.environ.pop(RUST_EXEC_ENV_FLAG, None)
                    else:
                        os.environ[RUST_EXEC_ENV_FLAG] = value
                    outcome = scrub_launcher_env({})
                self.assertEqual(outcome.source, "rust")
                self.assertIsNone(outcome.fallback_reason)

    def test_missing_bundled_binary_falls_back_with_one_precise_reason(self) -> None:
        for value in (None, "", "1", "auto"):
            label = "unset" if value is None else repr(value)
            with self.subTest(flag=label):
                env = {"PYTHONHOME": "/opt/python"}
                with self._frozen(), mock.patch.dict(
                    os.environ, {"PATH": "/usr/bin:/bin"}, clear=False
                ), mock.patch.object(
                    env_scrub.shutil, "which", return_value=None
                ), mock.patch.object(
                    env_scrub,
                    "_repo_release_hostd_path",
                    return_value=self.root / "absent-dirgha-hostd",
                ):
                    if value is None:
                        os.environ.pop(RUST_EXEC_ENV_FLAG, None)
                    else:
                        os.environ[RUST_EXEC_ENV_FLAG] = value
                    with self.assertLogs("app_server.env_scrub", level="WARNING") as logs:
                        outcome = scrub_launcher_env(env)
                self.assertEqual(outcome.source, "python")
                self.assertEqual(len(logs.output), 1, "a fallback logs exactly one reason")
                reason = outcome.fallback_reason or ""
                self.assertIn("not found", reason)
                # The reason names what was searched, including the bundle location.
                self.assertIn("frozen sidecar bundle", reason)
                self.assertIn("PATH", reason)
                self.assertNotIn("PYTHONHOME", env)

    def test_explicit_off_keeps_python_even_with_a_bundled_binary(self) -> None:
        _write_executable(self.bundle_hostd, _VALID_DELTA_SCRIPT)
        for value in ("0", "off", "false", "OFF", "False"):
            with self.subTest(value=value):
                with self._frozen(), mock.patch.dict(
                    os.environ, {RUST_EXEC_ENV_FLAG: value}, clear=False
                ), mock.patch.object(env_scrub, "_native_delta") as native:
                    outcome = scrub_launcher_env({"PYTHONHOME": "/opt/python"})
                self.assertEqual(outcome, ScrubOutcome(source="python"))
                self.assertIsNone(outcome.fallback_reason)
                native.assert_not_called()

    def test_windows_bundled_candidate_uses_exe_suffix(self) -> None:
        with mock.patch.object(env_scrub.os, "name", "nt"):
            self.assertEqual(env_scrub._hostd_executable_name(), "dirgha-hostd.exe")


if __name__ == "__main__":
    unittest.main()
