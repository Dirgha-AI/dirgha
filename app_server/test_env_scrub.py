"""Tests for app_server.env_scrub (AppImage launcher environment scrub)."""

from __future__ import annotations

import os
import unittest

from app_server.env_scrub import scrub_launcher_env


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


if __name__ == "__main__":
    unittest.main()
