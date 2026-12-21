"""Tests for app_server.env_scrub (AppImage launcher environment scrub)."""

from __future__ import annotations

import json
import os
import unittest
from pathlib import Path

from app_server.env_scrub import scrub_launcher_env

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


if __name__ == "__main__":
    unittest.main()
