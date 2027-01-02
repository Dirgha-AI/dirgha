"""Tests for the shared CLI/Desktop provider configuration store."""
from __future__ import annotations

import json
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from app_server import shared_provider_config as shared


class _NoFchmodOs:
    """Python 3.12 on Windows has no os.fchmod (added in 3.13)."""

    def __getattr__(self, name):
        if name == "fchmod":
            raise AttributeError(name)
        return getattr(os, name)


class SharedProviderConfigTest(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name).resolve()
        self.shared_path = self.root / "providers.json"
        self._saved_env = os.environ.get(shared.PROVIDER_CONFIG_ENV)
        os.environ[shared.PROVIDER_CONFIG_ENV] = str(self.shared_path)
        self.addCleanup(self._restore_env)

    def _restore_env(self) -> None:
        if self._saved_env is None:
            os.environ.pop(shared.PROVIDER_CONFIG_ENV, None)
        else:
            os.environ[shared.PROVIDER_CONFIG_ENV] = self._saved_env

    def legacy_home(self) -> Path:
        home = self.root / "deepcode-home"
        home.mkdir(parents=True, exist_ok=True)
        profiles = {
            "nim": {
                "label": "NIM", "template": "custom",
                "apiBase": "https://integrate.api.nvidia.com/v1", "modelCatalog": "manual",
                "manualModels": ["qwen/qwen4-35b-a3b", {"id": "moonshotai/kimi-k3.1-pro"}],
            },
            "openrouter": {"label": "OpenRouter", "template": "openrouter"},
        }
        (home / "deepcode_config.json").write_text(
            json.dumps({"providers": {"profiles": profiles}}), encoding="utf-8",
        )
        (home / "credentials.json").write_text(
            json.dumps({"version": 1, "connections": {"nim": "nvapi-legacy-secret"}}),
            encoding="utf-8",
        )
        return home

    def test_roundtrip_and_credential_updates(self) -> None:
        shared.upsert_shared_connection(
            {"id": "local", "label": "Local", "baseUrl": "http://127.0.0.1:8000/v1",
             "models": ["llama-3-8b"], "timeoutMs": 45000, "stallTimeoutMs": 15000},
            path=self.shared_path,
        )
        entry = shared.read_shared_provider_config(self.shared_path)["connections"][0]
        self.assertEqual(entry["defaultModel"], "llama-3-8b")
        self.assertEqual((entry["timeoutMs"], entry["stallTimeoutMs"]), (45000, 15000))
        if os.name != "nt":
            self.assertEqual(stat.S_IMODE(self.shared_path.stat().st_mode), 0o600)

    def test_saving_succeeds_without_os_fchmod(self) -> None:
        with mock.patch.object(shared, "os", _NoFchmodOs()):
            shared.upsert_shared_connection(
                {"id": "local", "baseUrl": "http://127.0.0.1:8000/v1"}, path=self.shared_path,
            )
        self.assertEqual(shared.read_shared_provider_config(self.shared_path)["connections"][0]["id"], "local")

    def test_malformed_file_is_refused_and_preserved(self) -> None:
        broken = '[{"id": "nim", "baseUrl": "https://integrate.api.nvidia.com/v1",}]\n'
        self.shared_path.write_text(broken, encoding="utf-8")
        with self.assertRaises(shared.SharedProviderConfigError):
            shared.upsert_shared_connection({"id": "other", "baseUrl": "https://x.example"}, path=self.shared_path)
        with self.assertRaises(shared.SharedProviderConfigError):
            shared.remove_shared_connection("nim", path=self.shared_path)
        self.assertEqual(self.shared_path.read_text(encoding="utf-8"), broken)
        self.assertEqual(shared.read_shared_provider_config(self.shared_path)["connections"], [])

    def test_live_environment_key_beats_saved_and_is_never_written(self) -> None:
        shared.upsert_shared_connection(
            {"id": "nvidia", "baseUrl": "https://integrate.api.nvidia.com/v1", "apiKeyEnv": "NVIDIA_API_KEY"},
            api_key="nvapi-old", path=self.shared_path,
        )
        with mock.patch.dict(os.environ, {"NVIDIA_API_KEY": "nvapi-rotated"}):
            self.assertEqual(shared.shared_credential("nvidia", path=self.shared_path), "nvapi-rotated")
            shared.upsert_shared_connection(
                {"id": "nvidia", "baseUrl": "https://integrate.api.nvidia.com/v1", "apiKeyEnv": "NVIDIA_API_KEY"},
                api_key="nvapi-rotated", path=self.shared_path,
            )
        raw = self.shared_path.read_text(encoding="utf-8")
        self.assertNotIn("nvapi-rotated", raw)
        self.assertNotIn("apiKey", json.loads(raw)[0])

    def test_disabled_connection_supplies_no_credential(self) -> None:
        shared.upsert_shared_connection(
            {"id": "corp", "baseUrl": "https://corp.example/v1", "enabled": False},
            api_key="corp-key", path=self.shared_path,
        )
        self.assertIsNone(shared.shared_credential("corp", path=self.shared_path, env={}))
        self.assertFalse(shared.desktop_profiles_from_shared(self.shared_path)["corp"]["enabled"])

    def test_migrates_legacy_desktop_profiles_and_credentials(self) -> None:
        home = self.legacy_home()
        shared.migrate_legacy_provider_config(path=self.shared_path, desktop_home=home)
        entry = shared.read_shared_provider_config(self.shared_path)["connections"][0]
        self.assertEqual(entry["baseUrl"], "https://integrate.api.nvidia.com/v1")
        self.assertEqual(entry["models"], ["qwen/qwen4-35b-a3b", "moonshotai/kimi-k3.1-pro"])
        self.assertEqual(entry["apiKey"], "nvapi-legacy-secret")

        # A newer shared edit wins on the next migration.
        shared.upsert_shared_connection(
            {"id": "nim", "label": "Edited in CLI", "baseUrl": "https://cli.example/v1"},
            api_key="nvapi-cli-secret", path=self.shared_path,
        )
        shared.migrate_legacy_provider_config(path=self.shared_path, desktop_home=home)
        entry = shared.read_shared_provider_config(self.shared_path)["connections"][0]
        self.assertEqual((entry["label"], entry["baseUrl"], entry["apiKey"]),
                         ("Edited in CLI", "https://cli.example/v1", "nvapi-cli-secret"))

    def test_migration_never_writes_environment_keys(self) -> None:
        home = self.legacy_home()
        with mock.patch.dict(os.environ, {"OPENROUTER_API_KEY": "sk-or-env-secret"}):
            shared.migrate_legacy_provider_config(path=self.shared_path, desktop_home=home)
        raw = self.shared_path.read_text(encoding="utf-8")
        self.assertNotIn("sk-or-env-secret", raw)
        entries = {e["id"]: e for e in shared.read_shared_provider_config(self.shared_path)["connections"]}
        self.assertNotIn("apiKey", entries["openrouter"])
        self.assertEqual(entries["openrouter"]["apiKeyEnv"], "OPENROUTER_API_KEY")

    def test_desktop_profiles_convert_cli_entries(self) -> None:
        self.shared_path.write_text(json.dumps([
            {"id": "nim", "label": "NIM", "baseUrl": "https://integrate.api.nvidia.com/v1",
             "models": ["qwen/qwen4-35b-a3b"]},
            {"id": "claude", "template": "anthropic", "adapter": "anthropic", "models": ["claude-sonnet-4.5"]},
        ]), encoding="utf-8")
        profiles = shared.desktop_profiles_from_shared(self.shared_path)
        self.assertEqual(profiles["nim"]["template"], "custom")
        self.assertEqual(profiles["nim"]["adapter"], "openai_compat")
        self.assertEqual(profiles["nim"]["manualModels"], ["qwen/qwen4-35b-a3b"])
        self.assertEqual(profiles["nim"]["modelCatalog"], "manual")
        self.assertEqual(profiles["claude"]["adapter"], "anthropic")

    def test_desktop_resolver_and_credential_store_see_shared_connection(self) -> None:
        try:
            from app_server._upstream.core.config import DeepCodeConfig
            from app_server._upstream.core.providers.credentials import CredentialStore
            from app_server._upstream.core.providers.profiles import ConnectionResolver
        except ImportError as exc:  # pragma: no cover - optional upstream deps
            self.skipTest(f"upstream dependencies unavailable: {exc}")
        shared.upsert_shared_connection(
            {"id": "nim", "label": "NIM", "baseUrl": "https://proxy.example/v1",
             "models": ["qwen/qwen4-35b-a3b"]},
            api_key="nvapi-shared-secret", path=self.shared_path,
        )
        shared.upsert_shared_connection(
            {"id": "openai", "label": "Proxy", "baseUrl": "https://proxy.corp.example/v1"},
            api_key="proxy-key", path=self.shared_path,
        )
        with mock.patch.dict(os.environ, {"OPENAI_API_KEY": "openai-env-value-must-not-leak"}):
            resolver = ConnectionResolver(DeepCodeConfig())
            connection = resolver.resolve_connection("nim")
            self.assertEqual(connection.api_base, "https://proxy.example/v1")
            self.assertEqual(connection.manual_models, ("qwen/qwen4-35b-a3b",))
            self.assertEqual(connection.api_key, "nvapi-shared-secret")
            proxy = resolver.resolve_connection("openai")
            self.assertEqual(proxy.api_base, "https://proxy.corp.example/v1")
            self.assertEqual(proxy.api_key, "proxy-key")
        self.assertEqual(CredentialStore(path=self.root / "credentials.json").get("nim"), "nvapi-shared-secret")


if __name__ == "__main__":
    unittest.main()
