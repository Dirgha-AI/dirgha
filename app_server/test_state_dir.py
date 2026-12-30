"""Tests for app_server.state_dir (per-user App Server state resolution)."""

from __future__ import annotations

import io
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from app_server import server as server_module
from app_server.state_dir import (
    APP_IDENTIFIER,
    ARTIFACT_DIR_ENV,
    STATE_DIR_ENV,
    resolve_state_paths,
    user_data_dir,
)
from app_server.store import ArtifactStore


class _FakeServer:
    instances: list["_FakeServer"] = []

    def __init__(self, store, *, state_dir=None, **kwargs):
        self.store = store
        self.state_dir = state_dir
        self.served = False
        self.closed = False
        _FakeServer.instances.append(self)

    def serve(self):
        self.served = True

    def close(self):
        self.closed = True


class ResolveStatePathsTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name).resolve()
        self.home = self.root / "home"
        self.home.mkdir()
        self.cwd = self.root / "work"
        self.cwd.mkdir()

    def resolve(self, env=None, cwd=None, platform="linux"):
        return resolve_state_paths(
            env={} if env is None else env,
            cwd=self.cwd if cwd is None else cwd,
            home=self.home,
            platform=platform,
        )

    def checkout(self, name="checkout", *, state=True):
        root = self.root / name
        (root / "app_server").mkdir(parents=True)
        (root / "app_server" / "__main__.py").write_text("", encoding="utf-8")
        if state:
            (root / ".dirgha").mkdir()
        return root

    def test_default_is_per_user_xdg_data_dir(self):
        paths = self.resolve()
        expected = self.home / ".local" / "share" / APP_IDENTIFIER / "state"
        self.assertEqual(paths.state_dir, expected)
        self.assertEqual(paths.artifact_dir, expected / "artifacts")
        self.assertEqual(paths.source, "user-data")

    def test_xdg_data_home_override(self):
        xdg = self.root / "xdg"
        paths = self.resolve(env={"XDG_DATA_HOME": str(xdg)})
        self.assertEqual(paths.state_dir, xdg / APP_IDENTIFIER / "state")

    def test_relative_xdg_data_home_is_ignored(self):
        paths = self.resolve(env={"XDG_DATA_HOME": "relative/data"})
        self.assertEqual(
            paths.state_dir, self.home / ".local" / "share" / APP_IDENTIFIER / "state"
        )

    def test_macos_uses_application_support(self):
        paths = self.resolve(platform="darwin")
        self.assertEqual(
            paths.state_dir,
            self.home / "Library" / "Application Support" / APP_IDENTIFIER / "state",
        )

    def test_windows_uses_appdata(self):
        appdata = self.root / "roaming"
        paths = self.resolve(env={"APPDATA": str(appdata)}, platform="win32")
        self.assertEqual(paths.state_dir, appdata / APP_IDENTIFIER / "state")

    def test_windows_falls_back_to_home_appdata(self):
        paths = self.resolve(platform="win32")
        self.assertEqual(
            paths.state_dir,
            self.home / "AppData" / "Roaming" / APP_IDENTIFIER / "state",
        )

    def test_state_dir_env_override(self):
        custom = self.root / "custom-state"
        paths = self.resolve(env={STATE_DIR_ENV: str(custom)})
        self.assertEqual(paths.state_dir, custom)
        self.assertEqual(paths.artifact_dir, custom / "artifacts")
        self.assertEqual(paths.source, f"env:{STATE_DIR_ENV}")

    def test_state_dir_env_relative_and_tilde(self):
        relative = self.resolve(env={STATE_DIR_ENV: "state"})
        self.assertEqual(relative.state_dir, self.cwd / "state")
        tilde = self.resolve(env={STATE_DIR_ENV: "~/state"})
        self.assertEqual(tilde.state_dir, self.home / "state")

    def test_artifact_dir_env_keeps_parent_as_state(self):
        artifacts = self.root / "legacy" / "artifacts"
        paths = self.resolve(env={ARTIFACT_DIR_ENV: str(artifacts)})
        self.assertEqual(paths.state_dir, artifacts.parent)
        self.assertEqual(paths.artifact_dir, artifacts)
        self.assertEqual(paths.source, f"env:{ARTIFACT_DIR_ENV}")

    def test_both_env_overrides(self):
        state = self.root / "explicit-state"
        artifacts = self.root / "explicit-artifacts"
        paths = self.resolve(
            env={STATE_DIR_ENV: str(state), ARTIFACT_DIR_ENV: str(artifacts)}
        )
        self.assertEqual(paths.state_dir, state)
        self.assertEqual(paths.artifact_dir, artifacts)

    def test_dev_checkout_with_existing_state_keeps_it(self):
        checkout = self.checkout()
        paths = self.resolve(cwd=checkout)
        self.assertEqual(paths.state_dir, checkout / ".dirgha")
        self.assertEqual(paths.artifact_dir, checkout / ".dirgha" / "artifacts")
        self.assertEqual(paths.source, "dev-checkout")

    def test_dev_checkout_without_state_uses_user_data(self):
        checkout = self.checkout(state=False)
        paths = self.resolve(cwd=checkout)
        self.assertEqual(paths.source, "user-data")
        self.assertEqual(
            paths.state_dir, self.home / ".local" / "share" / APP_IDENTIFIER / "state"
        )

    def test_plain_directory_with_dirgha_is_not_a_checkout(self):
        (self.cwd / ".dirgha").mkdir()
        paths = self.resolve()
        self.assertEqual(paths.source, "user-data")

    def test_appimage_ignores_cwd_state(self):
        checkout = self.checkout()
        for name in ("APPDIR", "APPIMAGE"):
            with self.subTest(name=name):
                paths = self.resolve(cwd=checkout, env={name: "/tmp/.mount_dirgha"})
                self.assertEqual(paths.source, "user-data")
                self.assertNotEqual(paths.state_dir, checkout / ".dirgha")

    @unittest.skipIf(os.name == "nt", "POSIX directory permissions")
    def test_read_only_cwd_state_falls_back_to_user_data(self):
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("root can write to a read-only directory")
        checkout = self.checkout()
        legacy = checkout / ".dirgha"
        legacy.chmod(0o500)
        self.addCleanup(legacy.chmod, 0o700)
        paths = self.resolve(cwd=checkout)
        self.assertEqual(paths.source, "user-data")

    @unittest.skipIf(os.name == "nt", "POSIX directory permissions")
    def test_appimage_read_only_cwd_resolves_to_writable_state(self):
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("root can write to a read-only directory")
        appdir = self.root / "appdir"
        usr = appdir / "usr"
        usr.mkdir(parents=True)
        usr.chmod(0o500)
        self.addCleanup(usr.chmod, 0o700)
        paths = self.resolve(cwd=usr, env={"APPDIR": str(appdir)})
        paths.state_dir.mkdir(parents=True)
        paths.artifact_dir.mkdir(parents=True)
        self.assertTrue(paths.state_dir.is_dir())
        self.assertFalse((usr / ".dirgha").exists())


class UserDataDirTest(unittest.TestCase):
    def test_linux_default_and_xdg(self):
        home = Path("/home/tester")
        self.assertEqual(
            user_data_dir(env={}, home=home, platform="linux"),
            home / ".local" / "share" / APP_IDENTIFIER,
        )
        self.assertEqual(
            user_data_dir(
                env={"XDG_DATA_HOME": "/data/xdg"}, home=home, platform="linux"
            ),
            Path("/data/xdg") / APP_IDENTIFIER,
        )

    def test_windows_appdata_and_localappdata(self):
        home = Path("/home/tester")
        self.assertEqual(
            user_data_dir(env={"APPDATA": "/roaming"}, home=home, platform="win32"),
            Path("/roaming") / APP_IDENTIFIER,
        )
        self.assertEqual(
            user_data_dir(env={"LOCALAPPDATA": "/local"}, home=home, platform="win32"),
            Path("/local") / APP_IDENTIFIER,
        )


class ServerMainStateDirTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name).resolve()
        self.home = self.root / "home"
        self.home.mkdir()
        _FakeServer.instances.clear()

    def run_main(self, env):
        with mock.patch.dict(os.environ, env, clear=True), mock.patch(
            "app_server.env_scrub.scrub_launcher_env"
        ), mock.patch.object(server_module, "AppServer", _FakeServer):
            self.assertEqual(server_module.main(), 0)
        self.assertEqual(len(_FakeServer.instances), 1)
        return _FakeServer.instances[0]

    def test_main_uses_state_dir_override(self):
        state = self.root / "state"
        server = self.run_main(
            {
                STATE_DIR_ENV: str(state),
                "HOME": str(self.home),
                "USERPROFILE": str(self.home),
            }
        )
        self.assertEqual(server.state_dir, state)
        self.assertEqual(server.store.root, state / "artifacts")
        self.assertTrue(server.served)
        self.assertTrue(server.closed)

    @unittest.skipIf(os.name == "nt", "POSIX directory permissions")
    def test_main_from_read_only_appimage_cwd_uses_user_data(self):
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            self.skipTest("root can write to a read-only directory")
        appdir = self.root / "appdir"
        usr = appdir / "usr"
        usr.mkdir(parents=True)
        usr.chmod(0o500)
        self.addCleanup(usr.chmod, 0o700)
        original = os.getcwd()
        self.addCleanup(os.chdir, original)
        os.chdir(usr)
        server = self.run_main(
            {
                "HOME": str(self.home),
                "USERPROFILE": str(self.home),
                "APPDIR": str(appdir),
            }
        )
        expected = self.home / ".local" / "share" / APP_IDENTIFIER / "state"
        self.assertEqual(server.state_dir, expected)
        self.assertEqual(server.store.root, expected / "artifacts")

    def test_main_keeps_legacy_artifact_dir_contract(self):
        artifacts = self.root / "legacy" / "artifacts"
        server = self.run_main(
            {
                ARTIFACT_DIR_ENV: str(artifacts),
                "HOME": str(self.home),
                "USERPROFILE": str(self.home),
            }
        )
        self.assertEqual(server.state_dir, artifacts.parent)
        self.assertEqual(server.store.root, artifacts)


class AppServerPluginStateTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name).resolve()

    def test_plugin_state_defaults_to_state_dir(self):
        server = server_module.AppServer(
            ArtifactStore(self.root / "artifacts"),
            io.StringIO(),
            enable_upstream=False,
        )
        try:
            self.assertEqual(
                server._plugins.state_path, self.root / "plugins-state.json"
            )
        finally:
            server.close()

    def test_plugin_state_uses_explicit_state_dir(self):
        server = server_module.AppServer(
            ArtifactStore(self.root / "artifacts"),
            io.StringIO(),
            enable_upstream=False,
            state_dir=self.root / "state",
        )
        try:
            self.assertEqual(
                server._plugins.state_path, self.root / "state" / "plugins-state.json"
            )
        finally:
            server.close()

    def test_plugin_state_env_override_wins(self):
        override = self.root / "override.json"
        with mock.patch.dict(os.environ, {"DIRGHA_PLUGIN_STATE": str(override)}):
            server = server_module.AppServer(
                ArtifactStore(self.root / "artifacts"),
                io.StringIO(),
                enable_upstream=False,
                state_dir=self.root / "state",
            )
        try:
            self.assertEqual(server._plugins.state_path, override)
        finally:
            server.close()


if __name__ == "__main__":
    unittest.main()
