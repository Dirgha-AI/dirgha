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
                build.os.environ, {"DEEPCODE_SIDECAR_PYTHON": str(candidate)}
            ), mock.patch.object(build, "_invalid_builder_reason", return_value=None):
                self.assertEqual(build.builder_python(), candidate.absolute())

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


if __name__ == "__main__":
    unittest.main()
