"""Tests for validate-release-environment.py (fail-closed signing gate)."""

from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parent
VALIDATOR = SCRIPTS / "validate-release-environment.py"


def _load_module():
    spec = importlib.util.spec_from_file_location(
        "validate_release_environment", VALIDATOR
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


validator = _load_module()


def _full_env(platform: str) -> dict[str, str]:
    return {name: "present" for name in validator.required_for(platform)}


class RequiredForTest(unittest.TestCase):
    def test_common_credentials_are_required_on_every_platform(self) -> None:
        for platform in ("macos", "windows", "linux"):
            with self.subTest(platform=platform):
                required = validator.required_for(platform)
                for name in validator.COMMON:
                    self.assertIn(name, required)

    def test_platform_specific_credentials(self) -> None:
        self.assertEqual(
            set(validator.required_for("macos")),
            {
                "TAURI_SIGNING_PRIVATE_KEY",
                "TAURI_UPDATER_PUBLIC_KEY",
                "APPLE_CERTIFICATE",
                "APPLE_CERTIFICATE_PASSWORD",
                "APPLE_ID",
                "APPLE_PASSWORD",
                "APPLE_TEAM_ID",
            },
        )
        self.assertEqual(
            set(validator.required_for("windows")),
            {
                "TAURI_SIGNING_PRIVATE_KEY",
                "TAURI_UPDATER_PUBLIC_KEY",
                "WINDOWS_CERTIFICATE",
                "WINDOWS_CERTIFICATE_PASSWORD",
            },
        )
        self.assertEqual(
            set(validator.required_for("linux")),
            {
                "TAURI_SIGNING_PRIVATE_KEY",
                "TAURI_UPDATER_PUBLIC_KEY",
                "LINUX_GPG_PRIVATE_KEY",
                "LINUX_GPG_KEY_ID",
                "APPIMAGETOOL_SIGN_PASSPHRASE",
            },
        )

    def test_unknown_platform_is_rejected(self) -> None:
        with self.assertRaises(ValueError):
            validator.required_for("solaris")


class MissingCredentialsTest(unittest.TestCase):
    def test_empty_environment_reports_every_required_name(self) -> None:
        for platform in ("macos", "windows", "linux"):
            with self.subTest(platform=platform):
                self.assertEqual(
                    set(validator.missing_credentials(platform, {})),
                    set(validator.required_for(platform)),
                )

    def test_complete_environment_reports_nothing_missing(self) -> None:
        for platform in ("macos", "windows", "linux"):
            with self.subTest(platform=platform):
                self.assertEqual(
                    validator.missing_credentials(platform, _full_env(platform)), []
                )

    def test_blank_and_whitespace_values_count_as_missing(self) -> None:
        env = _full_env("windows")
        env["WINDOWS_CERTIFICATE"] = "   "
        self.assertEqual(
            validator.missing_credentials("windows", env), ["WINDOWS_CERTIFICATE"]
        )

    def test_only_platform_specific_gaps_are_reported(self) -> None:
        env = _full_env("linux")
        del env["APPIMAGETOOL_SIGN_PASSPHRASE"]
        self.assertEqual(
            validator.missing_credentials("linux", env),
            ["APPIMAGETOOL_SIGN_PASSPHRASE"],
        )


class MainTest(unittest.TestCase):
    def test_main_returns_zero_when_credentials_present(self) -> None:
        env = _full_env("macos")
        with mock.patch.object(os, "environ", env), mock.patch.object(
            sys, "argv", ["validate-release-environment.py", "--platform", "macos"]
        ):
            self.assertEqual(validator.main(), 0)

    def test_main_raises_and_names_missing_credentials(self) -> None:
        with mock.patch.object(os, "environ", {}), mock.patch.object(
            sys, "argv", ["validate-release-environment.py", "--platform", "windows"]
        ):
            with self.assertRaises(RuntimeError) as caught:
                validator.main()
        message = str(caught.exception)
        self.assertIn("windows release credentials are incomplete", message)
        self.assertIn("WINDOWS_CERTIFICATE", message)


class CliTest(unittest.TestCase):
    """End-to-end exit-code checks through the real CLI."""

    def _run_cli(self, platform: str, env: dict[str, str]) -> subprocess.CompletedProcess:
        return subprocess.run(
            [sys.executable, str(VALIDATOR), "--platform", platform],
            env={"PATH": os.environ.get("PATH", "")} | env,
            capture_output=True,
            text=True,
            timeout=60,
        )

    def test_cli_exits_zero_with_complete_credentials(self) -> None:
        for platform in ("macos", "windows", "linux"):
            with self.subTest(platform=platform):
                completed = self._run_cli(platform, _full_env(platform))
                self.assertEqual(completed.returncode, 0, completed.stderr)

    def test_cli_exits_nonzero_without_credentials(self) -> None:
        completed = self._run_cli("macos", {})
        self.assertNotEqual(completed.returncode, 0)
        self.assertIn("APPLE_CERTIFICATE", completed.stderr)

    def test_cli_rejects_unknown_platform(self) -> None:
        completed = self._run_cli("solaris", _full_env("linux"))
        self.assertNotEqual(completed.returncode, 0)

    def test_cli_rejects_missing_platform_argument(self) -> None:
        completed = subprocess.run(
            [sys.executable, str(VALIDATOR)],
            env={"PATH": os.environ.get("PATH", "")},
            capture_output=True,
            text=True,
            timeout=60,
        )
        self.assertNotEqual(completed.returncode, 0)


if __name__ == "__main__":
    unittest.main()
