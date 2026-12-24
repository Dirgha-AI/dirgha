"""Tests for sidecar resource packaging and the frozen runtime probe."""

from __future__ import annotations

import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parent
DESKTOP_ROOT = SCRIPTS.parent
REPOSITORY_ROOT = DESKTOP_ROOT.parent
BUILD_SCRIPT = SCRIPTS / "build-sidecar.py"
ENTRY_STUB = DESKTOP_ROOT / "build" / "sidecar" / "entry_stub.py"


def _load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


build = _load_module("build_sidecar", BUILD_SCRIPT)
entry = _load_module("sidecar_entry_stub", ENTRY_STUB)


class BundledDataTest(unittest.TestCase):
    def test_every_bundled_source_exists_in_a_clean_checkout(self) -> None:
        for source, destination in build.BUNDLED_DATA:
            with self.subTest(destination=destination):
                self.assertTrue(source.exists(), f"missing bundled source: {source}")

    def test_namespaced_upstream_resources_use_upstream_sources(self) -> None:
        sources = {destination: source for source, destination in build.BUNDLED_DATA}
        expected = {
            "app_server/_upstream/core/mcp": (
                build.UPSTREAM_ROOT / "core" / "mcp" / "presets.json"
            ),
            "app_server/_upstream/core/application/goal_prompts": (
                build.UPSTREAM_ROOT / "core" / "application" / "goal_prompts"
            ),
            "app_server/_upstream/core/skills/builtin": (
                build.UPSTREAM_ROOT / "core" / "skills" / "builtin"
            ),
            "app_server/_upstream/core/harness": (
                build.UPSTREAM_ROOT / "core" / "harness" / "windows_sandbox.py"
            ),
            "app_server/_upstream/core/harness/code_mode": (
                build.UPSTREAM_ROOT / "core" / "harness" / "code_mode" / "_runner.py"
            ),
        }
        for destination, source in expected.items():
            with self.subTest(destination=destination):
                self.assertEqual(sources[destination], source)

    def test_legacy_top_level_resources_are_preserved(self) -> None:
        destinations = {destination for _, destination in build.BUNDLED_DATA}
        self.assertTrue(
            {
                "app_server/web_assets",
                "core/application/goal_prompts",
                "core/mcp",
                "core/harness",
                "core/harness/code_mode",
                "tools/document_conversion",
            }.issubset(destinations)
        )

    def test_vendored_runtime_modules_are_hidden_imports(self) -> None:
        self.assertTrue(
            set(entry.VENDORED_MODULES).issubset(build.HIDDEN_IMPORTS)
        )

    def test_only_the_namespaced_mcp_catalog_contains_presets(self) -> None:
        namespaced = (
            build.UPSTREAM_ROOT / "core" / "mcp" / "presets.json"
        )
        legacy = build.REPOSITORY_ROOT / "core" / "mcp" / "presets.json"
        self.assertTrue(entry._valid_preset_bundle(namespaced))
        self.assertFalse(entry._valid_preset_bundle(legacy))


class EntryProbeTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self._write("core/mcp/presets.json", "{}\n")
        self._write("app_server/web_assets/index.html", "<html></html>\n")
        self._write(
            "app_server/_upstream/core/mcp/presets.json",
            json.dumps({"presets": [{"id": "example"}]}),
        )
        self._write(
            "app_server/_upstream/core/application/goal_prompts/continuation.md",
            "Continue the goal.\n",
        )
        self._write(
            "app_server/_upstream/core/skills/builtin/UPSTREAM_SOURCES.json",
            json.dumps({"schemaVersion": 1, "skills": {"skill-creator": {}}}),
        )
        self._write(
            "app_server/_upstream/core/skills/builtin/skill-creator/SKILL.md",
            "# Skill Creator\n",
        )
        for script in entry.UPSTREAM_HELPER_SCRIPTS:
            self._write(script, "# helper\n")
        patcher = mock.patch.object(
            sys, "_MEIPASS", str(self.root), create=True
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def _write(self, relative: str, contents: str) -> None:
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contents, encoding="utf-8")

    def _probe(self) -> tuple[int, dict]:
        stdout = io.StringIO()
        with redirect_stdout(stdout):
            code = entry._probe()
        return code, json.loads(stdout.getvalue())

    def test_complete_frozen_bundle_passes_and_reports_upstream_checks(self) -> None:
        with mock.patch.object(entry, "_has_spec", return_value=True), mock.patch.object(
            entry, "_importable", return_value=True
        ):
            code, result = self._probe()
        self.assertEqual(code, 0)
        self.assertTrue(result["ok"])
        self.assertEqual(result["modules"], ["tools.document_conversion"])
        for key in (
            "vendoredAppServer",
            "vendoredDispatcher",
            "vendoredMcpPresetsModule",
            "bundledUpstreamMcpPresets",
            "upstreamGoalPrompts",
            "builtinSkills",
            "upstreamHelperScripts",
        ):
            with self.subTest(check=key):
                self.assertIs(result[key], True)

    def test_missing_namespaced_mcp_presets_fail_the_probe(self) -> None:
        (
            self.root
            / "app_server"
            / "_upstream"
            / "core"
            / "mcp"
            / "presets.json"
        ).unlink()
        with mock.patch.object(entry, "_has_spec", return_value=True), mock.patch.object(
            entry, "_importable", return_value=True
        ):
            code, result = self._probe()
        self.assertEqual(code, 1)
        self.assertIs(result["bundledUpstreamMcpPresets"], False)
        self.assertIs(result["ok"], False)

    def test_invalid_namespaced_mcp_presets_fail_the_probe(self) -> None:
        self._write("app_server/_upstream/core/mcp/presets.json", "{}\n")
        with mock.patch.object(entry, "_has_spec", return_value=True), mock.patch.object(
            entry, "_importable", return_value=True
        ):
            code, result = self._probe()
        self.assertEqual(code, 1)
        self.assertIs(result["bundledUpstreamMcpPresets"], False)
        self.assertIs(result["ok"], False)

    def test_missing_vendored_dispatcher_fails_the_probe(self) -> None:
        with mock.patch.object(entry, "_has_spec", return_value=True), mock.patch.object(
            entry,
            "_importable",
            side_effect=lambda name: name
            != "app_server._upstream.app_server.dispatcher",
        ):
            code, result = self._probe()
        self.assertEqual(code, 1)
        self.assertIs(result["vendoredDispatcher"], False)
        self.assertIs(result["ok"], False)

    def test_missing_vendored_helper_script_fails_the_probe(self) -> None:
        (
            self.root
            / "app_server"
            / "_upstream"
            / "core"
            / "harness"
            / "windows_sandbox.py"
        ).unlink()
        with mock.patch.object(entry, "_has_spec", return_value=True), mock.patch.object(
            entry, "_importable", return_value=True
        ):
            code, result = self._probe()
        self.assertEqual(code, 1)
        self.assertIs(result["upstreamHelperScripts"], False)
        self.assertIs(result["ok"], False)

    def test_verify_runtime_flag_exits_with_the_probe_status(self) -> None:
        with mock.patch.object(
            sys, "argv", ["entry_stub.py", "--verify-runtime"]
        ), mock.patch.object(entry, "_probe", return_value=7) as probe:
            with self.assertRaises(SystemExit) as caught:
                entry.main()
        self.assertEqual(caught.exception.code, 7)
        probe.assert_called_once_with()


class BuildVerifierTest(unittest.TestCase):
    def test_sidecar_binary_name_covers_all_windows_targets(self) -> None:
        self.assertEqual(
            build.sidecar_binary_name("x86_64-pc-windows-gnu"),
            "deepcode-app-server.exe",
        )
        self.assertEqual(
            build.sidecar_binary_name("x86_64-pc-windows-msvc"),
            "deepcode-app-server.exe",
        )
        self.assertEqual(
            build.sidecar_binary_name("x86_64-unknown-linux-gnu"),
            "deepcode-app-server",
        )

    def test_verify_bundle_uses_stdio_smoke_without_service_cli(self) -> None:
        probe = {
            "ok": True,
            "skillCreator": True,
            "bundledMcpPresets": True,
            "helperScripts": True,
            "webAssets": True,
            "modules": ["tools.document_conversion"],
            "vendoredAppServer": True,
            "vendoredDispatcher": True,
            "vendoredMcpPresetsModule": True,
            "bundledUpstreamMcpPresets": True,
            "upstreamGoalPrompts": True,
            "builtinSkills": True,
            "upstreamHelperScripts": True,
        }
        process = mock.Mock()
        process.returncode = 0
        process.poll.return_value = 0
        process.communicate.return_value = (
            '{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"1.0"}}\n'
            '{"jsonrpc":"2.0","id":2,"result":{"accepted":true}}\n',
            "",
        )
        completed = subprocess.CompletedProcess(
            args=["deepcode-app-server", "--verify-runtime"],
            returncode=0,
            stdout=json.dumps(probe),
            stderr="",
        )
        with mock.patch.object(build.subprocess, "run", return_value=completed), mock.patch.object(
            build.subprocess, "Popen", return_value=process
        ) as popen:
            build._verify_bundle(Path("deepcode-app-server"))
        self.assertEqual(popen.call_args.args[0], ["deepcode-app-server"])
        self.assertIn("DIRGHA_ARTIFACT_DIR", popen.call_args.kwargs["env"])

    def test_builder_python_preserves_venv_symlink_path(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            candidate = Path(temporary) / "venv" / "bin" / "python"
            candidate.parent.mkdir(parents=True)
            if os.name != "nt":
                candidate.symlink_to(sys.executable)
            else:
                candidate.write_text("", encoding="utf-8")
            with mock.patch.dict(
                build.os.environ, {"DIRGHA_SIDECAR_PYTHON": str(candidate)}
            ), mock.patch.object(build, "_invalid_builder_reason", return_value=None):
                self.assertEqual(build.builder_python(), candidate.absolute())

    def test_harness_env_reads_current_names_only(self) -> None:
        self.assertEqual(
            build.read_harness_env(
                "DIRGHA_SIDECAR_PYTHON", {"DIRGHA_SIDECAR_PYTHON": " /venv/py "}
            ),
            "/venv/py",
        )
        self.assertIsNone(
            build.read_harness_env(
                "DIRGHA_SIDECAR_PYTHON", {"DEEPCODE_SIDECAR_PYTHON": "/venv/py"}
            )
        )
        with self.assertRaises(KeyError):
            build.read_harness_env("DEEPCODE_SIDECAR_PYTHON", {})

    def test_build_rejects_a_probe_without_vendored_checks(self) -> None:
        result = {
            "ok": True,
            "skillCreator": True,
            "bundledMcpPresets": True,
            "helperScripts": True,
            "webAssets": True,
            "modules": ["tools.document_conversion"],
        }
        completed = subprocess.CompletedProcess(
            args=["deepcode-app-server", "--verify-runtime"],
            returncode=0,
            stdout=json.dumps(result),
            stderr="",
        )
        with mock.patch.object(build.subprocess, "run", return_value=completed):
            with self.assertRaises(RuntimeError):
                build._verify_bundle(Path("deepcode-app-server"))


class HostdBundlingTest(unittest.TestCase):
    """The Rust `dirgha-hostd` copied into the frozen sidecar bundle (auto by default)."""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.destination = self.root / "app-server" / "dirgha-hostd"
        # Keep the real environment out of these tests and pin the destination
        # so no run can touch desktop/build/sidecar.
        self._saved = {
            name: os.environ.pop(name, None)
            for name in (build.BUNDLE_HOSTD_ENV, build.HOSTD_PREBUILT_ENV)
        }
        self.addCleanup(self._restore_env)
        # Keep the real resolver for the placement assertion.
        self._real_hostd_bundle_path = build.hostd_bundle_path
        patcher = mock.patch.object(
            build, "hostd_bundle_path", return_value=self.destination
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def _restore_env(self) -> None:
        for name, value in self._saved.items():
            if value is not None:
                os.environ[name] = value

    def _prebuilt(self, size: int = build.HOSTD_MIN_BYTES + 1) -> Path:
        binary = self.root / "prebuilt" / "dirgha-hostd"
        binary.parent.mkdir(parents=True, exist_ok=True)
        binary.write_bytes(b"\x7fELF" + b"\0" * (size - 4))
        binary.chmod(0o755)
        return binary

    def test_binary_name_covers_windows_targets(self) -> None:
        self.assertEqual(build.hostd_binary_name("x86_64-pc-windows-msvc"), "dirgha-hostd.exe")
        self.assertEqual(build.hostd_binary_name("x86_64-unknown-linux-gnu"), "dirgha-hostd")

    def test_bundle_path_is_beside_the_sidecar_executable(self) -> None:
        # The location env_scrub resolves in a frozen bundle: APP_SERVER_ROOT is
        # the onedir root that holds the sidecar executable.
        self.assertEqual(
            build.APP_SERVER_ROOT / "dirgha-hostd",
            self._real_hostd_bundle_path("x86_64-unknown-linux-gnu"),
        )
        self.assertEqual(
            build.APP_SERVER_ROOT / "dirgha-hostd.exe",
            self._real_hostd_bundle_path("x86_64-pc-windows-msvc"),
        )

    def test_mode_defaults_auto_and_rejects_nonsense(self) -> None:
        self.assertEqual(build.bundle_hostd_mode(), "auto")
        for value, expected in (
            ("0", "off"),
            ("false", "off"),
            ("off", "off"),
            ("", "auto"),
            ("auto", "auto"),
            ("1", "required"),
            ("required", "required"),
            ("true", "required"),
        ):
            with self.subTest(value=value), mock.patch.dict(
                os.environ, {build.BUNDLE_HOSTD_ENV: value}
            ):
                self.assertEqual(build.bundle_hostd_mode(), expected)
        with mock.patch.dict(os.environ, {build.BUNDLE_HOSTD_ENV: "maybe"}):
            with self.assertRaises(RuntimeError):
                build.bundle_hostd_mode()

    def test_off_bundles_nothing_and_does_not_build(self) -> None:
        for value in ("off", "0", "false"):
            with self.subTest(value=value), mock.patch.dict(
                os.environ, {build.BUNDLE_HOSTD_ENV: value}
            ), redirect_stdout(io.StringIO()) as out:
                with mock.patch.object(build, "build_hostd", side_effect=AssertionError):
                    with mock.patch.object(build, "verify_hostd", side_effect=AssertionError):
                        self.assertIsNone(build.bundle_hostd("x86_64-unknown-linux-gnu"))
            self.assertIn("not bundled", out.getvalue())
            self.assertFalse(self.destination.exists())

    def test_required_without_cargo_fails_the_build(self) -> None:
        with mock.patch.dict(os.environ, {build.BUNDLE_HOSTD_ENV: "1"}), mock.patch.object(
            build.shutil, "which", return_value=None
        ):
            with self.assertRaises(RuntimeError) as caught:
                build.bundle_hostd("x86_64-unknown-linux-gnu")
        self.assertIn("cargo is not on PATH", str(caught.exception))

    def test_auto_without_cargo_continues_with_an_explicit_reason(self) -> None:
        with mock.patch.dict(os.environ, {build.BUNDLE_HOSTD_ENV: "auto"}), mock.patch.object(
            build.shutil, "which", return_value=None
        ), redirect_stdout(io.StringIO()) as out:
            self.assertIsNone(build.bundle_hostd("x86_64-unknown-linux-gnu"))
        self.assertIn("cargo is not on PATH", out.getvalue())
        self.assertFalse(self.destination.exists())

    def test_default_without_cargo_continues_with_an_explicit_reason(self) -> None:
        # setUp removed DIRGHA_BUNDLE_HOSTD: the default mode is auto.
        with mock.patch.object(build.shutil, "which", return_value=None), redirect_stdout(
            io.StringIO()
        ) as out:
            self.assertIsNone(build.bundle_hostd("x86_64-unknown-linux-gnu"))
        self.assertIn("cargo is not on PATH", out.getvalue())
        self.assertFalse(self.destination.exists())

    def test_missing_prebuilt_path_fails_closed(self) -> None:
        with mock.patch.dict(
            os.environ, {build.HOSTD_PREBUILT_ENV: str(self.root / "absent")}
        ):
            with self.assertRaises(RuntimeError) as caught:
                build.bundle_hostd("x86_64-unknown-linux-gnu")
        self.assertIn("does not exist", str(caught.exception))

    def test_prebuilt_binary_is_verified_then_copied(self) -> None:
        binary = self._prebuilt()
        with mock.patch.dict(
            os.environ, {build.HOSTD_PREBUILT_ENV: str(binary)}
        ), mock.patch.object(build, "verify_hostd") as verify:
            bundled = build.bundle_hostd("x86_64-unknown-linux-gnu")
        self.assertEqual(bundled, self.destination)
        self.assertTrue(self.destination.is_file())
        verify.assert_called_once_with(binary)
        if os.name != "nt":
            self.assertTrue(os.access(self.destination, os.X_OK))

    def test_truncated_prebuilt_binary_is_rejected(self) -> None:
        binary = self._prebuilt(size=1024)
        with mock.patch.dict(
            os.environ, {build.HOSTD_PREBUILT_ENV: str(binary)}
        ), mock.patch.object(build, "verify_hostd"):
            with self.assertRaises(RuntimeError) as caught:
                build.bundle_hostd("x86_64-unknown-linux-gnu")
        self.assertIn("below the", str(caught.exception))
        self.assertFalse(self.destination.exists())

    def test_verify_hostd_rejects_a_nonzero_exit(self) -> None:
        completed = subprocess.CompletedProcess(
            args=["dirgha-hostd", "scrub-env"], returncode=3, stdout="", stderr="boom"
        )
        with mock.patch.object(build.subprocess, "run", return_value=completed):
            with self.assertRaises(RuntimeError) as caught:
                build.verify_hostd(Path("dirgha-hostd"))
        self.assertIn("exited 3", str(caught.exception))

    def test_verify_hostd_rejects_a_wrong_delta(self) -> None:
        completed = subprocess.CompletedProcess(
            args=["dirgha-hostd", "scrub-env"],
            returncode=0,
            stdout=json.dumps({"remove": ["PATH"], "set": {}}),
            stderr="",
        )
        with mock.patch.object(build.subprocess, "run", return_value=completed):
            with self.assertRaises(RuntimeError):
                build.verify_hostd(Path("dirgha-hostd"))

    def test_verify_hostd_accepts_an_empty_delta(self) -> None:
        completed = subprocess.CompletedProcess(
            args=["dirgha-hostd", "scrub-env"],
            returncode=0,
            stdout=json.dumps({"remove": [], "set": {}}),
            stderr="",
        )
        with mock.patch.object(build.subprocess, "run", return_value=completed):
            build.verify_hostd(Path("dirgha-hostd"))


class HostdBundleEndToEndTest(unittest.TestCase):
    """Offline end-to-end proof of the frozen-bundle `dirgha-hostd` copy.

    No cargo and no network: a real, executable stand-in for `dirgha-hostd`
    (a script that answers `scrub-env` with the Python twin's delta) is copied
    through the real `bundle_hostd` exactly as a prebuilt release artifact would
    be. The only patched symbol is `APP_SERVER_ROOT`, so the placement assertion
    runs the real `hostd_bundle_path`. Then `app_server/env_scrub.py` resolves
    the bundled copy in a simulated frozen bundle and returns its scrubbed
    result, which proves the build-side write and the runtime-side read agree.

    `main()` itself is not run here: the PyInstaller step needs the full
    sidecar build. Placement, the `scrub-env` smoke check and failure modes are
    proven against real subprocesses.
    """

    TARGET = "x86_64-unknown-linux-gnu"

    #: `scrub-env` answered by the Python parity twin, so the delta the build's
    #: smoke check compares against is exactly what a correct Rust CLI returns.
    VALID_TAIL = """
request = json.loads(raw)
delta = _launcher_delta(
    request.get("env") or {},
    request.get("appdir") or "",
    request.get("pathSeparator") or ":",
)
print(json.dumps({"remove": delta[0], "set": delta[1]}))
"""

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        # A minimal fake sidecar input: the onedir root with the sidecar
        # executable already in place, as `main()` leaves it before bundling.
        self.bundle = self.root / "dist" / "deepcode-app-server"
        self.bundle.mkdir(parents=True)
        self.sidecar = self.bundle / "deepcode-app-server"
        self._write(self.sidecar, "#!/bin/sh\nexit 0")
        self.destination = self.bundle / "dirgha-hostd"
        self.marker = self.root / "hostd-invocations.log"
        self._saved = {
            name: os.environ.pop(name, None)
            for name in (build.BUNDLE_HOSTD_ENV, build.HOSTD_PREBUILT_ENV)
        }
        self.addCleanup(self._restore_env)
        patcher = mock.patch.object(build, "APP_SERVER_ROOT", self.bundle)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.scrub = self._load_env_scrub()

    def _restore_env(self) -> None:
        for name, value in self._saved.items():
            if value is not None:
                os.environ[name] = value

    @staticmethod
    def _write(path: Path, body: str) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(body if body.endswith("\n") else f"{body}\n", encoding="utf-8")
        path.chmod(0o755)

    @staticmethod
    def _load_env_scrub():
        """Import `app_server/env_scrub.py` by path, registered for dataclasses."""
        name = "env_scrub_hostd_bundle_e2e"
        spec = importlib.util.spec_from_file_location(
            name, REPOSITORY_ROOT / "app_server" / "env_scrub.py"
        )
        module = importlib.util.module_from_spec(spec)
        sys.modules[name] = module
        try:
            spec.loader.exec_module(module)
        except BaseException:
            sys.modules.pop(name, None)
            raise
        return module

    def _hostd(self, tail: str, size: int = build.HOSTD_MIN_BYTES + 4096) -> Path:
        """Write an executable `dirgha-hostd` stand-in of at least ``size`` bytes.

        Every invocation appends its subcommand to a marker file, so a test can
        prove the real binary ran instead of a mocked `verify_hostd`. The size
        floor mirrors a real release artifact; the body is padded with comments.
        """
        lines = [
            f"#!{sys.executable}",
            "import json, sys",
            f"sys.path.insert(0, {str(REPOSITORY_ROOT)!r})",
            "from app_server.env_scrub import _launcher_delta",
            f"MARKER = {str(self.marker)!r}",
            "with open(MARKER, 'a', encoding='utf-8') as log:",
            "    log.write(' '.join(sys.argv[1:]) + chr(10))",
            "raw = sys.stdin.read()",
            *tail.strip("\n").splitlines(),
        ]
        body = "\n".join(lines) + "\n"
        while len(body.encode("utf-8")) < size:
            body += "#" * 95 + "\n"
        binary = self.root / "prebuilt" / "dirgha-hostd"
        self._write(binary, body)
        return binary

    def _invocations(self) -> list[str]:
        return self.marker.read_text(encoding="utf-8").split() if self.marker.exists() else []

    def test_prebuilt_artifact_lands_beside_the_sidecar_executable(self) -> None:
        binary = self._hostd(self.VALID_TAIL)
        self.assertGreaterEqual(binary.stat().st_size, build.HOSTD_MIN_BYTES)
        os.environ[build.HOSTD_PREBUILT_ENV] = str(binary)
        stdout = io.StringIO()
        with redirect_stdout(stdout):
            bundled = build.bundle_hostd(self.TARGET)
        self.assertEqual(bundled, self.destination)
        # The real (unpatched) path function still points at the onedir root.
        self.assertEqual(bundled, build.hostd_bundle_path(self.TARGET))
        self.assertEqual(bundled.read_bytes(), binary.read_bytes())
        self.assertEqual(bundled.stat().st_mode & 0o777, 0o755)
        self.assertIn("[hostd] bundled DIRGHA_HOSTD_BIN=", stdout.getvalue())
        # Proof the frozen-bundle smoke check executed the artifact for real.
        self.assertIn("scrub-env", self._invocations())

    def test_windows_target_uses_the_exe_suffix(self) -> None:
        self.assertEqual(
            build.hostd_bundle_path("x86_64-pc-windows-msvc"),
            self.bundle / "dirgha-hostd.exe",
        )

    def test_env_scrub_resolves_the_bundled_copy_first(self) -> None:
        os.environ[build.HOSTD_PREBUILT_ENV] = str(self._hostd(self.VALID_TAIL))
        with redirect_stdout(io.StringIO()):
            bundled = build.bundle_hostd(self.TARGET)
        self.assertTrue(bundled.is_file())

        # A PATH copy that always fails: if `PATH` won, the outcome could not be
        # `rust` without a fallback reason.
        poison = self.root / "path-bin"
        self._write(poison / "dirgha-hostd", "#!/bin/sh\necho poisoned >&2\nexit 3")

        initial = {
            "APPDIR": "/tmp/.mount_dirghaXYZ",
            "PATH": "/usr/bin:/bin",
            "PYTHONHOME": "/opt/python",
            "KEEP": "1",
        }
        # What the local Python implementation produces for the same input: the
        # Rust path may only be reported as `rust` when the deltas agree.
        expected = dict(initial)
        remove, updated = self.scrub._launcher_delta(
            expected, expected["APPDIR"], os.pathsep
        )
        self.scrub._apply_delta(expected, remove, updated)
        self.assertTrue(remove, "fixture must exercise a non-trivial delta")

        env = dict(initial)
        with mock.patch.multiple(
            sys, frozen=True, executable=str(self.sidecar), create=True
        ), mock.patch.dict(
            os.environ,
            {
                self.scrub.RUST_EXEC_ENV_FLAG: "1",
                "PATH": str(poison) + os.pathsep + os.environ.get("PATH", ""),
            },
        ):
            self.assertEqual(
                self.scrub._resolve_hostd("1"), str(self.destination.resolve())
            )
            outcome = self.scrub.scrub_launcher_env(env)

        self.assertEqual(outcome.source, "rust")
        self.assertIsNone(outcome.fallback_reason)
        self.assertEqual(env, expected)
        self.assertNotIn("PYTHONHOME", env)
        # One invocation for the build-time smoke check, one for the launch.
        self.assertGreaterEqual(self._invocations().count("scrub-env"), 2)

    def test_env_scrub_default_flag_uses_the_bundled_copy(self) -> None:
        os.environ[build.HOSTD_PREBUILT_ENV] = str(self._hostd(self.VALID_TAIL))
        with redirect_stdout(io.StringIO()):
            bundled = build.bundle_hostd(self.TARGET)
        self.assertTrue(bundled.is_file())

        poison = self.root / "path-bin"
        self._write(poison / "dirgha-hostd", "#!/bin/sh\necho poisoned >&2\nexit 3")

        initial = {
            "APPDIR": "/tmp/.mount_dirghaXYZ",
            "PATH": "/usr/bin:/bin",
            "PYTHONHOME": "/opt/python",
            "KEEP": "1",
        }
        expected = dict(initial)
        remove, updated = self.scrub._launcher_delta(
            expected, expected["APPDIR"], os.pathsep
        )
        self.scrub._apply_delta(expected, remove, updated)

        env = dict(initial)
        with mock.patch.multiple(
            sys, frozen=True, executable=str(self.sidecar), create=True
        ), mock.patch.dict(
            os.environ,
            {"PATH": str(poison) + os.pathsep + os.environ.get("PATH", "")},
            clear=False,
        ):
            os.environ.pop(self.scrub.RUST_EXEC_ENV_FLAG, None)
            outcome = self.scrub.scrub_launcher_env(env)

        self.assertEqual(outcome.source, "rust")
        self.assertIsNone(outcome.fallback_reason)
        self.assertEqual(env, expected)
        self.assertNotIn("PYTHONHOME", env)

    def test_required_without_cargo_fails_closed(self) -> None:
        os.environ[build.BUNDLE_HOSTD_ENV] = "required"
        with mock.patch.object(build.shutil, "which", return_value=None):
            with self.assertRaises(RuntimeError) as caught:
                build.bundle_hostd(self.TARGET)
        self.assertIn("cargo is not on PATH", str(caught.exception))
        self.assertFalse(self.destination.exists())

    def test_auto_without_cargo_continues_with_an_explicit_reason(self) -> None:
        os.environ[build.BUNDLE_HOSTD_ENV] = "auto"
        stdout = io.StringIO()
        with mock.patch.object(
            build.shutil, "which", return_value=None
        ), redirect_stdout(stdout):
            self.assertIsNone(build.bundle_hostd(self.TARGET))
        self.assertIn("[hostd] not bundled:", stdout.getvalue())
        self.assertIn("cargo is not on PATH", stdout.getvalue())
        self.assertFalse(self.destination.exists())

    def test_default_without_cargo_continues_with_an_explicit_reason(self) -> None:
        # setUp removed DIRGHA_BUNDLE_HOSTD: the default mode is auto.
        stdout = io.StringIO()
        with mock.patch.object(
            build.shutil, "which", return_value=None
        ), redirect_stdout(stdout):
            self.assertIsNone(build.bundle_hostd(self.TARGET))
        self.assertIn("[hostd] not bundled:", stdout.getvalue())
        self.assertIn("cargo is not on PATH", stdout.getvalue())
        self.assertFalse(self.destination.exists())

    def test_tiny_prebuilt_artifact_is_rejected_before_copying(self) -> None:
        binary = self.root / "prebuilt" / "dirgha-hostd"
        self._write(binary, "#!/bin/sh\nexit 0")
        self.assertLess(binary.stat().st_size, build.HOSTD_MIN_BYTES)
        os.environ[build.HOSTD_PREBUILT_ENV] = str(binary)
        with self.assertRaises(RuntimeError) as caught:
            build.bundle_hostd(self.TARGET)
        self.assertIn(f"{build.HOSTD_MIN_BYTES}-byte floor", str(caught.exception))
        self.assertFalse(self.destination.exists())
        # Rejected on size alone, before the artifact is ever executed.
        self.assertEqual(self._invocations(), [])

    def test_nonzero_scrub_env_exit_fails_closed(self) -> None:
        binary = self._hostd("sys.stderr.write('boom: no state')\nsys.exit(3)")
        os.environ[build.HOSTD_PREBUILT_ENV] = str(binary)
        with self.assertRaises(RuntimeError) as caught:
            build.bundle_hostd(self.TARGET)
        self.assertIn("scrub-env exited 3", str(caught.exception))
        self.assertIn("boom: no state", str(caught.exception))
        self.assertFalse(self.destination.exists())

    def test_unparseable_scrub_env_output_fails_closed(self) -> None:
        os.environ[build.HOSTD_PREBUILT_ENV] = str(self._hostd("print('not json')"))
        with self.assertRaises(RuntimeError) as caught:
            build.bundle_hostd(self.TARGET)
        self.assertIn("wrote invalid JSON", str(caught.exception))
        self.assertFalse(self.destination.exists())

    def test_nonempty_delta_for_an_empty_env_fails_closed(self) -> None:
        tail = 'print(json.dumps({"remove": ["PATH"], "set": {}}))'
        os.environ[build.HOSTD_PREBUILT_ENV] = str(self._hostd(tail))
        with self.assertRaises(RuntimeError) as caught:
            build.bundle_hostd(self.TARGET)
        self.assertIn("empty delta", str(caught.exception))
        self.assertFalse(self.destination.exists())

    def test_non_executable_prebuilt_artifact_fails_with_a_reason(self) -> None:
        binary = self._hostd(self.VALID_TAIL)
        binary.chmod(0o644)
        os.environ[build.HOSTD_PREBUILT_ENV] = str(binary)
        with self.assertRaises(RuntimeError) as caught:
            build.bundle_hostd(self.TARGET)
        self.assertIn("cannot run", str(caught.exception))
        self.assertIn(str(binary), str(caught.exception))
        self.assertFalse(self.destination.exists())


class NativeHostBundlingTest(unittest.TestCase):
    """The Rust `dirgha-native-host` kernel copied into the frozen sidecar bundle."""

    TARGET = "x86_64-unknown-linux-gnu"

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.destination = self.root / "app-server" / "dirgha-native-host"
        self._saved = {
            name: os.environ.pop(name, None)
            for name in (build.BUNDLE_NATIVE_HOST_ENV, build.NATIVE_HOST_PREBUILT_ENV)
        }
        self.addCleanup(self._restore_env)
        self._real_native_host_bundle_path = build.native_host_bundle_path
        patcher = mock.patch.object(
            build, "native_host_bundle_path", return_value=self.destination
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def _restore_env(self) -> None:
        for name, value in self._saved.items():
            if value is not None:
                os.environ[name] = value

    def _prebuilt(self, size: int = build.NATIVE_HOST_MIN_BYTES + 1) -> Path:
        binary = self.root / "prebuilt" / "dirgha-native-host"
        binary.parent.mkdir(parents=True, exist_ok=True)
        binary.write_bytes(b"\x7fELF" + b"\0" * (size - 4))
        binary.chmod(0o755)
        return binary

    def test_binary_name_covers_windows_targets(self) -> None:
        self.assertEqual(
            build.native_host_binary_name("x86_64-pc-windows-msvc"),
            "dirgha-native-host.exe",
        )
        self.assertEqual(
            build.native_host_binary_name("x86_64-unknown-linux-gnu"),
            "dirgha-native-host",
        )

    def test_bundle_path_is_beside_the_sidecar_executable(self) -> None:
        self.assertEqual(
            build.APP_SERVER_ROOT / "dirgha-native-host",
            self._real_native_host_bundle_path("x86_64-unknown-linux-gnu"),
        )
        self.assertEqual(
            build.APP_SERVER_ROOT / "dirgha-native-host.exe",
            self._real_native_host_bundle_path("x86_64-pc-windows-msvc"),
        )

    def test_mode_defaults_auto_and_rejects_nonsense(self) -> None:
        self.assertEqual(build.bundle_native_host_mode(), "auto")
        for value, expected in (
            ("", "auto"),
            ("auto", "auto"),
            ("0", "off"),
            ("false", "off"),
            ("1", "required"),
            ("true", "required"),
        ):
            with self.subTest(value=value), mock.patch.dict(
                os.environ, {build.BUNDLE_NATIVE_HOST_ENV: value}
            ):
                self.assertEqual(build.bundle_native_host_mode(), expected)
        with mock.patch.dict(os.environ, {build.BUNDLE_NATIVE_HOST_ENV: "maybe"}):
            with self.assertRaises(RuntimeError):
                build.bundle_native_host_mode()

    def test_off_bundles_nothing_and_does_not_build(self) -> None:
        with mock.patch.dict(os.environ, {build.BUNDLE_NATIVE_HOST_ENV: "off"}):
            with mock.patch.object(build, "build_native_host", side_effect=AssertionError):
                with mock.patch.object(build, "verify_native_host", side_effect=AssertionError):
                    self.assertIsNone(build.bundle_native_host(self.TARGET))
        self.assertFalse(self.destination.exists())

    def test_required_without_cargo_fails_the_build(self) -> None:
        with mock.patch.dict(
            os.environ, {build.BUNDLE_NATIVE_HOST_ENV: "1"}
        ), mock.patch.object(build.shutil, "which", return_value=None):
            with self.assertRaises(RuntimeError) as caught:
                build.bundle_native_host(self.TARGET)
        self.assertIn("cargo is not on PATH", str(caught.exception))

    def test_auto_without_cargo_continues_with_an_explicit_reason(self) -> None:
        with mock.patch.object(build.shutil, "which", return_value=None), redirect_stdout(
            io.StringIO()
        ) as out:
            self.assertIsNone(build.bundle_native_host(self.TARGET))
        self.assertIn("cargo is not on PATH", out.getvalue())
        self.assertFalse(self.destination.exists())

    def test_missing_prebuilt_path_fails_closed(self) -> None:
        with mock.patch.dict(
            os.environ, {build.NATIVE_HOST_PREBUILT_ENV: str(self.root / "absent")}
        ):
            with self.assertRaises(RuntimeError) as caught:
                build.bundle_native_host(self.TARGET)
        self.assertIn("does not exist", str(caught.exception))

    def test_prebuilt_binary_is_verified_then_copied(self) -> None:
        binary = self._prebuilt()
        with mock.patch.dict(
            os.environ, {build.NATIVE_HOST_PREBUILT_ENV: str(binary)}
        ), mock.patch.object(build, "verify_native_host") as verify:
            bundled = build.bundle_native_host(self.TARGET)
        self.assertEqual(bundled, self.destination)
        self.assertTrue(self.destination.is_file())
        verify.assert_called_once_with(binary)
        if os.name != "nt":
            self.assertTrue(os.access(self.destination, os.X_OK))

    def test_truncated_prebuilt_binary_is_rejected(self) -> None:
        binary = self._prebuilt(size=1024)
        with mock.patch.dict(
            os.environ, {build.NATIVE_HOST_PREBUILT_ENV: str(binary)}
        ), mock.patch.object(build, "verify_native_host"):
            with self.assertRaises(RuntimeError) as caught:
                build.bundle_native_host(self.TARGET)
        self.assertIn("below the", str(caught.exception))
        self.assertFalse(self.destination.exists())

    def test_verify_native_host_accepts_initialize(self) -> None:
        completed = subprocess.CompletedProcess(
            args=["dirgha-native-host", "--mcp"],
            returncode=0,
            stdout=json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": {"serverInfo": {"name": "dirgha-native-host"}},
                }
            )
            + "\n",
            stderr="",
        )
        with mock.patch.object(build.subprocess, "run", return_value=completed):
            build.verify_native_host(Path("dirgha-native-host"))

    def test_verify_native_host_rejects_a_nonzero_exit(self) -> None:
        completed = subprocess.CompletedProcess(
            args=["dirgha-native-host", "--mcp"], returncode=3, stdout="", stderr="boom"
        )
        with mock.patch.object(build.subprocess, "run", return_value=completed):
            with self.assertRaises(RuntimeError) as caught:
                build.verify_native_host(Path("dirgha-native-host"))
        self.assertIn("exited 3", str(caught.exception))

    def test_verify_native_host_rejects_invalid_json(self) -> None:
        completed = subprocess.CompletedProcess(
            args=["dirgha-native-host", "--mcp"],
            returncode=0,
            stdout="not-json\n",
            stderr="",
        )
        with mock.patch.object(build.subprocess, "run", return_value=completed):
            with self.assertRaises(RuntimeError):
                build.verify_native_host(Path("dirgha-native-host"))

    def test_verify_native_host_rejects_another_server(self) -> None:
        completed = subprocess.CompletedProcess(
            args=["dirgha-native-host", "--mcp"],
            returncode=0,
            stdout=json.dumps(
                {
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": {"serverInfo": {"name": "something-else"}},
                }
            ),
            stderr="",
        )
        with mock.patch.object(build.subprocess, "run", return_value=completed):
            with self.assertRaises(RuntimeError):
                build.verify_native_host(Path("dirgha-native-host"))


class NativeHostBundleEndToEndTest(unittest.TestCase):
    """Offline end-to-end proof of the frozen-bundle `dirgha-native-host` copy."""

    TARGET = "x86_64-unknown-linux-gnu"

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.destination = self.root / "app-server" / "dirgha-native-host"
        self._saved = {
            name: os.environ.pop(name, None)
            for name in (build.BUNDLE_NATIVE_HOST_ENV, build.NATIVE_HOST_PREBUILT_ENV)
        }
        self.addCleanup(self._restore_env)
        patcher = mock.patch.object(
            build, "native_host_bundle_path", return_value=self.destination
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def _restore_env(self) -> None:
        for name, value in self._saved.items():
            if value is not None:
                os.environ[name] = value

    def _standin(self, body: str) -> Path:
        binary = self.root / "prebuilt" / "dirgha-native-host"
        binary.parent.mkdir(parents=True, exist_ok=True)
        binary.write_text(
            f"#!{sys.executable}\n{body}\n" + "#" * build.NATIVE_HOST_MIN_BYTES
        )
        binary.chmod(0o755)
        return binary

    def test_valid_standin_is_smoked_and_placed_beside_the_sidecar(self) -> None:
        binary = self._standin(
            "import json, sys\n"
            "sys.stdin.readline()\n"
            "print(json.dumps({'jsonrpc': '2.0', 'id': 1, "
            "'result': {'serverInfo': {'name': 'dirgha-native-host'}}}))\n"
        )
        os.environ[build.NATIVE_HOST_PREBUILT_ENV] = str(binary)
        bundled = build.bundle_native_host(self.TARGET)
        self.assertEqual(bundled, self.destination)
        self.assertTrue(self.destination.is_file())
        if os.name != "nt":
            self.assertTrue(os.access(self.destination, os.X_OK))

    def test_a_standin_that_does_not_answer_initialize_is_rejected(self) -> None:
        binary = self._standin("print('nope')")
        os.environ[build.NATIVE_HOST_PREBUILT_ENV] = str(binary)
        with self.assertRaises(RuntimeError):
            build.bundle_native_host(self.TARGET)
        self.assertFalse(self.destination.exists())


class CliBundlingTest(unittest.TestCase):
    """The `dirgha` CLI copied into the frozen sidecar bundle (D-05)."""

    TARGET = "x86_64-unknown-linux-gnu"

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.destination = self.root / "app-server" / "dirgha"
        self._saved = {
            name: os.environ.pop(name, None)
            for name in (
                build.BUNDLE_CLI_ENV,
                build.CLI_PREBUILT_ENV,
                build.CLI_SOURCE_ENV,
                build.CLI_NODE_ENV,
            )
        }
        self.addCleanup(self._restore_env)
        # Keep the real resolver for the placement assertion.
        self._real_cli_bundle_path = build.cli_bundle_path
        patcher = mock.patch.object(
            build, "cli_bundle_path", return_value=self.destination
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def _restore_env(self) -> None:
        for name, value in self._saved.items():
            if value is not None:
                os.environ[name] = value

    def _prebuilt(self, size: int = build.CLI_MIN_BYTES + 1) -> Path:
        binary = self.root / "prebuilt" / "dirgha"
        binary.parent.mkdir(parents=True, exist_ok=True)
        binary.write_bytes(b"\x7fELF" + b"\0" * (size - 4))
        binary.chmod(0o755)
        return binary

    def _version_run(self, stdout: str, returncode: int = 0, stderr: str = ""):
        return subprocess.CompletedProcess(
            args=["dirgha", "--version"],
            returncode=returncode,
            stdout=stdout,
            stderr=stderr,
        )

    def test_binary_name_covers_windows_targets(self) -> None:
        self.assertEqual(
            build.cli_binary_name("x86_64-pc-windows-msvc"), "dirgha.exe"
        )
        self.assertEqual(
            build.cli_binary_name("x86_64-unknown-linux-gnu"), "dirgha"
        )
        self.assertEqual(
            build.cli_binary_name("aarch64-apple-darwin"), "dirgha"
        )

    def test_bundle_path_is_beside_the_sidecar_executable(self) -> None:
        # The onedir root is what Tauri ships as `app-server/`, and the Tauri
        # shell resolves the CLI from that same resource directory.
        self.assertEqual(
            build.APP_SERVER_ROOT / "dirgha",
            self._real_cli_bundle_path("x86_64-unknown-linux-gnu"),
        )
        self.assertEqual(
            build.APP_SERVER_ROOT / "dirgha.exe",
            self._real_cli_bundle_path("x86_64-pc-windows-msvc"),
        )

    def test_node_launcher_name_is_a_cmd_shim_on_windows(self) -> None:
        # The Node CLI bundle needs a launcher the OS can execute directly: a
        # shell script on POSIX, a command-script shim on Windows (Node 24 has
        # no single-file SEA builder, so `dirgha.exe` is the prebuilt path).
        self.assertEqual(
            build.cli_launcher_name("x86_64-pc-windows-msvc"), "dirgha.cmd"
        )
        self.assertEqual(
            build.cli_launcher_name("x86_64-unknown-linux-gnu"), "dirgha"
        )
        self.assertEqual(build.cli_launcher_name("aarch64-apple-darwin"), "dirgha")
        self.assertEqual(
            build.cli_launcher_path("x86_64-unknown-linux-gnu"),
            build.APP_SERVER_ROOT / "dirgha",
        )
        self.assertEqual(
            build.cli_launcher_path("x86_64-pc-windows-msvc"),
            build.APP_SERVER_ROOT / "dirgha.cmd",
        )
        self.assertEqual(
            build.cli_node_bundle_path(), build.APP_SERVER_ROOT / "dirgha-cli"
        )

    def test_mode_defaults_auto_and_rejects_nonsense(self) -> None:
        self.assertEqual(build.bundle_cli_mode(), "auto")
        for value, expected in (
            ("", "auto"),
            ("auto", "auto"),
            ("0", "off"),
            ("false", "off"),
            ("off", "off"),
            ("1", "required"),
            ("true", "required"),
            ("required", "required"),
        ):
            with self.subTest(value=value), mock.patch.dict(
                os.environ, {build.BUNDLE_CLI_ENV: value}
            ):
                self.assertEqual(build.bundle_cli_mode(), expected)
        with mock.patch.dict(os.environ, {build.BUNDLE_CLI_ENV: "maybe"}):
            with self.assertRaises(RuntimeError) as caught:
                build.bundle_cli_mode()
        self.assertIn(build.CLI_PREBUILT_ENV, str(caught.exception))

    def test_off_bundles_nothing_and_does_not_build(self) -> None:
        with mock.patch.dict(os.environ, {build.BUNDLE_CLI_ENV: "off"}):
            with mock.patch.object(build, "node_cli_source", side_effect=AssertionError):
                with mock.patch.object(build, "verify_cli", side_effect=AssertionError):
                    self.assertIsNone(build.bundle_cli(self.TARGET))
        self.assertFalse(self.destination.exists())

    def test_auto_without_a_built_node_cli_continues_with_an_explicit_reason(self) -> None:
        # The published CLI is the Node package `@dirgha/code`, so a checkout
        # whose `dist/cli/main.js` is not built has nothing to bundle; `auto`
        # must say so instead of failing or claiming a bundle it did not make.
        with mock.patch.object(
            build, "node_cli_source", return_value=None
        ), redirect_stdout(io.StringIO()) as out:
            self.assertIsNone(build.bundle_cli(self.TARGET))
        self.assertIn("not bundled", out.getvalue())
        self.assertIn(build.CLI_SOURCE_ENV, out.getvalue())
        self.assertIn(build.CLI_PREBUILT_ENV, out.getvalue())
        self.assertFalse(self.destination.exists())

    def test_required_without_a_built_node_cli_fails_the_build(self) -> None:
        with mock.patch.dict(
            os.environ, {build.BUNDLE_CLI_ENV: "1"}
        ), mock.patch.object(build, "node_cli_source", return_value=None):
            with self.assertRaises(RuntimeError) as caught:
                build.bundle_cli(self.TARGET)
        message = str(caught.exception)
        self.assertIn(str(build.CLI_DIST_ENTRY), message)
        self.assertIn(build.CLI_SOURCE_ENV, message)
        self.assertIn(build.CLI_PREBUILT_ENV, message)
        self.assertFalse(self.destination.exists())

    def test_required_without_node_runtime_fails_the_build(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            source = Path(temporary)
            (source / build.CLI_BIN_ENTRY).parent.mkdir(parents=True)
            (source / build.CLI_BIN_ENTRY).write_text("// cli\n", encoding="utf-8")
            (source / build.CLI_DIST_ENTRY).parent.mkdir(parents=True)
            (source / build.CLI_DIST_ENTRY).write_text("// main\n", encoding="utf-8")
            with mock.patch.dict(
                os.environ, {build.BUNDLE_CLI_ENV: "1"}
            ), mock.patch.object(
                build, "node_cli_source", return_value=source
            ), mock.patch.object(build.shutil, "which", return_value=None):
                with self.assertRaises(RuntimeError) as caught:
                    build.bundle_cli(self.TARGET)
        self.assertIn("node is not on PATH", str(caught.exception))
        self.assertFalse(self.destination.exists())

    def test_missing_prebuilt_path_fails_closed(self) -> None:
        with mock.patch.dict(
            os.environ, {build.CLI_PREBUILT_ENV: str(self.root / "absent")}
        ):
            with self.assertRaises(RuntimeError) as caught:
                build.bundle_cli(self.TARGET)
        self.assertIn("does not exist", str(caught.exception))

    def test_prebuilt_binary_is_verified_then_copied(self) -> None:
        binary = self._prebuilt()
        with mock.patch.dict(
            os.environ, {build.CLI_PREBUILT_ENV: str(binary)}
        ), mock.patch.object(
            build, "verify_cli", return_value="2.2.8"
        ) as verify, redirect_stdout(io.StringIO()):
            bundled = build.bundle_cli(self.TARGET)
        self.assertEqual(bundled, self.destination)
        self.assertTrue(self.destination.is_file())
        verify.assert_called_once_with(binary)
        if os.name != "nt":
            self.assertTrue(os.access(self.destination, os.X_OK))

    def test_truncated_prebuilt_binary_is_rejected(self) -> None:
        binary = self._prebuilt(size=1024)
        with mock.patch.dict(
            os.environ, {build.CLI_PREBUILT_ENV: str(binary)}
        ), mock.patch.object(build, "verify_cli"):
            with self.assertRaises(RuntimeError) as caught:
                build.bundle_cli(self.TARGET)
        self.assertIn("below the", str(caught.exception))
        self.assertFalse(self.destination.exists())

    def test_verify_cli_accepts_the_version_line(self) -> None:
        with mock.patch.object(
            build.subprocess, "run", return_value=self._version_run("@dirgha/code 2.2.8\n")
        ):
            self.assertEqual(build.verify_cli(Path("dirgha")), "2.2.8")

    def test_verify_cli_checks_a_pinned_version(self) -> None:
        with mock.patch.object(
            build.subprocess, "run", return_value=self._version_run("@dirgha/code 2.2.1\n")
        ):
            with self.assertRaises(RuntimeError) as caught:
                build.verify_cli(Path("dirgha"), expected_version="2.2.8")
        self.assertIn("expected 2.2.8", str(caught.exception))

    def test_verify_cli_rejects_a_nonzero_exit(self) -> None:
        with mock.patch.object(
            build.subprocess,
            "run",
            return_value=self._version_run("", returncode=3, stderr="boom"),
        ):
            with self.assertRaises(RuntimeError) as caught:
                build.verify_cli(Path("dirgha"))
        self.assertIn("exited 3", str(caught.exception))

    def test_verify_cli_rejects_another_program(self) -> None:
        with mock.patch.object(
            build.subprocess, "run", return_value=self._version_run("node v24.22.3\n")
        ):
            with self.assertRaises(RuntimeError) as caught:
                build.verify_cli(Path("dirgha"))
        self.assertIn(build.CLI_VERSION_MARKER, str(caught.exception))

    def test_verify_cli_reports_an_unrunnable_artifact(self) -> None:
        with mock.patch.object(
            build.subprocess, "run", side_effect=OSError("wrong architecture")
        ):
            with self.assertRaises(RuntimeError) as caught:
                build.verify_cli(Path("dirgha"))
        self.assertIn("cannot run", str(caught.exception))


class NodeCliBundlingTest(unittest.TestCase):
    """The Node `@dirgha/code` CLI bundled with a Node runtime (D-14)."""

    TARGET = "x86_64-unknown-linux-gnu"
    WINDOWS_TARGET = "x86_64-pc-windows-msvc"

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.app_server = self.root / "app-server"
        self.node_bundle = self.app_server / build.CLI_NODE_DIR
        self._saved = {
            name: os.environ.pop(name, None)
            for name in (
                build.BUNDLE_CLI_ENV,
                build.CLI_PREBUILT_ENV,
                build.CLI_SOURCE_ENV,
                build.CLI_NODE_ENV,
            )
        }
        self.addCleanup(self._restore_env)
        # The bundle root is patched so no run can touch desktop/build/sidecar.
        patcher = mock.patch.object(build, "APP_SERVER_ROOT", self.app_server)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _restore_env(self) -> None:
        for name, value in self._saved.items():
            if value is not None:
                os.environ[name] = value

    def _source(self) -> Path:
        source = self.root / "cli-package"
        (source / "bin").mkdir(parents=True)
        (source / "dist" / "cli").mkdir(parents=True)
        nested = source / "node_modules" / "ink" / "node_modules" / "ansi"
        nested.mkdir(parents=True)
        dev = source / "node_modules" / "vitest"
        dev.mkdir(parents=True)
        (source / "package.json").write_text(
            json.dumps(
                {
                    "name": "@dirgha/code",
                    "version": "2.2.8",
                    "dependencies": {"ink": "^7.0.0"},
                }
            ),
            encoding="utf-8",
        )
        (source / build.CLI_BIN_ENTRY).write_text("// bin\n", encoding="utf-8")
        (source / build.CLI_DIST_ENTRY).write_text("// main\n", encoding="utf-8")
        (source / "node_modules" / "ink" / "package.json").write_text(
            json.dumps({"name": "ink", "dependencies": {"ansi": "^1.0.0"}}),
            encoding="utf-8",
        )
        (nested / "package.json").write_text(
            json.dumps({"name": "ansi"}), encoding="utf-8"
        )
        (dev / "package.json").write_text(
            json.dumps({"name": "vitest"}), encoding="utf-8"
        )
        return source

    def _runtime(self, script: str | None = None) -> Path:
        runtime = self.root / "runtime" / "node"
        runtime.parent.mkdir(parents=True, exist_ok=True)
        body = script or f"#!{sys.executable}\nprint('@dirgha/code 2.2.8')\n"
        # Pad past the runtime floor so truncation detection is not what fails.
        runtime.write_text(body + "#" * build.CLI_NODE_MIN_BYTES, encoding="utf-8")
        if os.name != "nt":
            runtime.chmod(0o755)
        return runtime

    def _bundle(self, target: str, runtime: Path | None = None) -> Path:
        os.environ[build.CLI_SOURCE_ENV] = str(self._source())
        os.environ[build.CLI_NODE_ENV] = str(runtime or self._runtime())
        with mock.patch.object(
            build, "verify_cli", return_value="2.2.8"
        ) as verify, redirect_stdout(io.StringIO()):
            bundled = build.bundle_cli(target)
        verify.assert_called_once_with(build.cli_launcher_path(target))
        return bundled

    def test_bundles_bin_dist_runtime_deps_and_node_beside_the_sidecar(self) -> None:
        bundled = self._bundle(self.TARGET)
        launcher = self.app_server / "dirgha"
        self.assertEqual(bundled, launcher)
        self.assertTrue(launcher.is_file())
        self.assertTrue((self.node_bundle / "package.json").is_file())
        self.assertTrue((self.node_bundle / build.CLI_BIN_ENTRY).is_file())
        self.assertTrue((self.node_bundle / build.CLI_DIST_ENTRY).is_file())
        self.assertTrue((self.node_bundle / "node_modules" / "ink" / "package.json").is_file())
        self.assertTrue(
            (
                self.node_bundle
                / "node_modules"
                / "ink"
                / "node_modules"
                / "ansi"
                / "package.json"
            ).is_file()
        )
        self.assertFalse((self.node_bundle / "node_modules" / "vitest").exists())
        self.assertTrue((self.node_bundle / "node").is_file())
        if os.name != "nt":
            self.assertTrue(os.access(launcher, os.X_OK))
        body = launcher.read_text(encoding="utf-8")
        self.assertIn(f"{build.CLI_NODE_DIR}/node", body)
        self.assertIn(f"{build.CLI_NODE_DIR}/{build.CLI_BIN_ENTRY.as_posix()}", body)
        self.assertIn('"$@"', body)

    def test_windows_target_gets_a_cmd_shim_and_node_exe(self) -> None:
        bundled = self._bundle(self.WINDOWS_TARGET)
        launcher = self.app_server / "dirgha.cmd"
        self.assertEqual(bundled, launcher)
        self.assertTrue(launcher.is_file())
        self.assertFalse((self.app_server / "dirgha.exe").exists())
        self.assertTrue((self.node_bundle / "node.exe").is_file())
        body = launcher.read_text(encoding="utf-8")
        self.assertIn(f"{build.CLI_NODE_DIR}\\node.exe", body)
        self.assertIn("bin\\dirgha.mjs", body)
        self.assertIn("%*", body)

    def test_runtime_dependencies_follow_the_nested_closure_only(self) -> None:
        packages = build.node_cli_runtime_packages(self._source())
        names = {package.name for package in packages}
        # The nested `ansi` package is reached through `ink`, not through the
        # manifest; the dev-only `vitest` is never bundled.
        self.assertEqual(names, {"ink", "ansi"})

    def test_missing_runtime_dependency_fails_closed(self) -> None:
        source = self._source()
        (source / "node_modules" / "ink" / "package.json").write_text(
            json.dumps({"name": "ink", "dependencies": {"ansi": "^1.0.0", "gap": "^1"}}),
            encoding="utf-8",
        )
        os.environ[build.BUNDLE_CLI_ENV] = "1"
        os.environ[build.CLI_SOURCE_ENV] = str(source)
        os.environ[build.CLI_NODE_ENV] = str(self._runtime())
        with self.assertRaises(RuntimeError) as caught:
            build.bundle_cli(self.TARGET)
        self.assertIn("gap", str(caught.exception))
        self.assertFalse((self.app_server / "dirgha").exists())

    def test_explicit_cli_dir_without_a_build_fails_closed(self) -> None:
        os.environ[build.CLI_SOURCE_ENV] = str(self.root / "unbuilt")
        with mock.patch.dict(os.environ, {build.BUNDLE_CLI_ENV: "1"}):
            with self.assertRaises(RuntimeError) as caught:
                build.bundle_cli(self.TARGET)
        self.assertIn(str(build.CLI_BIN_ENTRY), str(caught.exception))
        with mock.patch.dict(os.environ, {build.BUNDLE_CLI_ENV: "auto"}), redirect_stdout(
            io.StringIO()
        ) as out:
            self.assertIsNone(build.bundle_cli(self.TARGET))
        self.assertIn("not bundled", out.getvalue())

    def test_explicit_node_bin_that_is_missing_fails_closed(self) -> None:
        os.environ[build.CLI_SOURCE_ENV] = str(self._source())
        os.environ[build.CLI_NODE_ENV] = str(self.root / "absent-node")
        with mock.patch.dict(os.environ, {build.BUNDLE_CLI_ENV: "1"}):
            with self.assertRaises(RuntimeError) as caught:
                build.bundle_cli(self.TARGET)
        self.assertIn(f"{build.CLI_NODE_ENV} does not exist", str(caught.exception))

    def test_truncated_node_runtime_is_rejected(self) -> None:
        runtime = self.root / "runtime" / "tiny"
        runtime.parent.mkdir(parents=True)
        runtime.write_bytes(b"\0" * 16)
        os.environ[build.CLI_SOURCE_ENV] = str(self._source())
        os.environ[build.CLI_NODE_ENV] = str(runtime)
        with mock.patch.object(build, "verify_cli") as verify:
            with self.assertRaises(RuntimeError) as caught:
                build.bundle_cli(self.TARGET)
        self.assertIn("below the", str(caught.exception))
        verify.assert_not_called()
        self.assertFalse((self.app_server / "dirgha").exists())


class NodeCliCleanInstallTest(unittest.TestCase):
    """A clean install: the launcher beside the app-server resolves and runs."""

    TARGET = "x86_64-unknown-linux-gnu"

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.install = self.root / "install"
        self.executable = self.install / "Dirgha"
        self.executable.parent.mkdir(parents=True)
        self.executable.write_text("", encoding="utf-8")
        self.app_server = self.executable.parent / "app-server"
        self._saved = {
            name: os.environ.pop(name, None)
            for name in (
                build.BUNDLE_CLI_ENV,
                build.CLI_PREBUILT_ENV,
                build.CLI_SOURCE_ENV,
                build.CLI_NODE_ENV,
            )
        }
        self.addCleanup(self._restore_env)
        patcher = mock.patch.object(build, "APP_SERVER_ROOT", self.app_server)
        patcher.start()
        self.addCleanup(patcher.stop)

    def _restore_env(self) -> None:
        for name, value in self._saved.items():
            if value is not None:
                os.environ[name] = value

    def _source(self) -> Path:
        source = self.root / "cli-package"
        (source / "dist" / "cli").mkdir(parents=True)
        (source / "package.json").write_text(
            json.dumps({"name": "@dirgha/code", "version": "2.2.8"}),
            encoding="utf-8",
        )
        (source / build.CLI_BIN_ENTRY).parent.mkdir(parents=True)
        (source / build.CLI_BIN_ENTRY).write_text("// bin\n", encoding="utf-8")
        (source / build.CLI_DIST_ENTRY).write_text("// main\n", encoding="utf-8")
        return source

    def _fake_node(self, marker: str = "@dirgha/code 2.2.8") -> Path:
        # Stands in for the bundled Node runtime: it gets the entry script as
        # its first argument, exactly like `node <entry> --version`.
        runtime = self.root / "runtime" / "node"
        runtime.parent.mkdir(parents=True, exist_ok=True)
        body = (
            f"#!{sys.executable}\n"
            "import sys\n"
            "if '--version' not in sys.argv[1:]:\n"
            "    sys.exit(2)\n"
            f"print({marker!r})\n"
        )
        runtime.write_text(body + "#" * build.CLI_NODE_MIN_BYTES, encoding="utf-8")
        runtime.chmod(0o755)
        return runtime

    def test_launcher_is_found_at_the_packaged_location_and_smokes(self) -> None:
        os.environ[build.CLI_SOURCE_ENV] = str(self._source())
        os.environ[build.CLI_NODE_ENV] = str(self._fake_node())
        os.environ[build.BUNDLE_CLI_ENV] = "1"
        with redirect_stdout(io.StringIO()):
            bundled = build.bundle_cli(self.TARGET)
        # The Tauri resolver looks in `<exe dir>/app-server/dirgha`; that is
        # exactly where the bundle puts the launcher.
        resolved = self.executable.parent / "app-server" / "dirgha"
        self.assertEqual(bundled, resolved)
        self.assertTrue(resolved.is_file())
        self.assertEqual(build.verify_cli(resolved), "2.2.8")

    def test_a_launcher_that_does_not_identify_the_cli_is_rejected_and_removed(self) -> None:
        os.environ[build.CLI_SOURCE_ENV] = str(self._source())
        os.environ[build.CLI_NODE_ENV] = str(self._fake_node("something else 1.0"))
        os.environ[build.BUNDLE_CLI_ENV] = "1"
        with self.assertRaises(RuntimeError) as caught:
            build.bundle_cli(self.TARGET)
        self.assertIn(build.CLI_VERSION_MARKER, str(caught.exception))
        self.assertFalse((self.app_server / "dirgha").exists())
        self.assertFalse((self.app_server / build.CLI_NODE_DIR).exists())


class CliBundleEndToEndTest(unittest.TestCase):
    """Offline end-to-end proof of the frozen-bundle `dirgha` CLI copy."""

    TARGET = "x86_64-unknown-linux-gnu"

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.destination = self.root / "app-server" / "dirgha"
        self._saved = {
            name: os.environ.pop(name, None)
            for name in (build.BUNDLE_CLI_ENV, build.CLI_PREBUILT_ENV)
        }
        self.addCleanup(self._restore_env)
        patcher = mock.patch.object(
            build, "cli_bundle_path", return_value=self.destination
        )
        patcher.start()
        self.addCleanup(patcher.stop)

    def _restore_env(self) -> None:
        for name, value in self._saved.items():
            if value is not None:
                os.environ[name] = value

    def _standin(self, body: str) -> Path:
        binary = self.root / "prebuilt" / "dirgha"
        binary.parent.mkdir(parents=True, exist_ok=True)
        binary.write_text(
            f"#!{sys.executable}\n{body}\n" + "#" * build.CLI_MIN_BYTES
        )
        binary.chmod(0o755)
        return binary

    def test_valid_standin_is_smoked_and_placed_beside_the_sidecar(self) -> None:
        binary = self._standin("print('@dirgha/code 2.2.8')")
        os.environ[build.CLI_PREBUILT_ENV] = str(binary)
        with redirect_stdout(io.StringIO()):
            bundled = build.bundle_cli(self.TARGET)
        self.assertEqual(bundled, self.destination)
        self.assertTrue(self.destination.is_file())
        if os.name != "nt":
            self.assertTrue(os.access(self.destination, os.X_OK))

    def test_a_standin_that_does_not_identify_the_cli_is_rejected(self) -> None:
        binary = self._standin("print('something else')")
        os.environ[build.CLI_PREBUILT_ENV] = str(binary)
        with self.assertRaises(RuntimeError):
            build.bundle_cli(self.TARGET)
        self.assertFalse(self.destination.exists())

    def test_a_standin_that_fails_the_smoke_is_rejected(self) -> None:
        binary = self._standin("import sys\nsys.exit(4)")
        os.environ[build.CLI_PREBUILT_ENV] = str(binary)
        with self.assertRaises(RuntimeError):
            build.bundle_cli(self.TARGET)
        self.assertFalse(self.destination.exists())


if __name__ == "__main__":
    unittest.main()
