"""Regression tests for the sensitive-path denylist allowlist.

Public keys, CA bundles and env templates match the broad name patterns in
``SENSITIVE_PATH_PATTERNS`` but carry no secret. They must not be blocked by
``is_sensitive_path`` or by the permission engine, while real credential files
(``.env``, private keys, ``~/.ssh``, ``~/.aws`` ...) stay blocked and a symlink
with an allowlisted name still resolves to its secret target.
"""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

from app_server._upstream.core.harness.permissions import (
    PermissionDecision,
    PermissionEngine,
    confirmation_reason,
    is_sensitive_path,
    is_shell_tool,
    shell_command_symlink_alias,
)

ALLOWED_NAMES = (
    ".env.example",
    ".env.sample",
    ".env.template",
    ".env.dist",
    ".env.defaults",
    ".env.production.example",
    ".env.local.sample",
    "cacert.pem",
    "ca-bundle.pem",
    "ca-certificates.pem",
    "id_rsa.pub",
    "id_ed25519.pub",
    "deploy.pub",
)

BLOCKED_NAMES = (
    ".env",
    ".env.local",
    ".env.production",
    ".env.development",
    ".env.staging",
    ".env.local.bak",
    "server.pem",
    "privkey.pem",
    "tls.key",
    "id_rsa",
    "id_ed25519",
    "id_rsa.bak",
    "id_rsa.pem",
    "secrets.json",
    "deepcode_config.json",
)

BLOCKED_PATHS = (
    "/home/u/.ssh/id_rsa",
    "/home/u/.ssh/config",
    "/home/u/.ssh/authorized_keys",
    "/home/u/.ssh/cacert.pem",
    "/home/u/.ssh/.env.example",
    "/home/u/.aws/credentials",
    "/home/u/.aws/cacert.pem",
    "/home/u/.config/gcloud/credentials.db",
    "/home/u/.azure/accessTokens.json",
    "/home/u/.gnupg/secring.gpg",
    "/home/u/.gnupg/foo.pub",
    "/home/u/.docker/config.json",
    "/home/u/.kube/config",
    "/home/u/.netrc",
    "/home/u/.npmrc",
    "/home/u/.pypirc",
    "/home/u/.git-credentials",
    "/home/u/.deepcode/credentials.json",
)


class SensitivePathAllowlistTests(unittest.TestCase):
    def test_public_keys_ca_bundles_and_env_templates_are_not_sensitive(self) -> None:
        for name in ALLOWED_NAMES:
            with self.subTest(name=name):
                self.assertFalse(is_sensitive_path(f"/workspace/{name}"))
                self.assertFalse(is_sensitive_path(name, cwd="/workspace"))
                self.assertFalse(is_sensitive_path(f"/workspace/{name.upper()}"))

    def test_public_key_inside_ssh_is_not_sensitive(self) -> None:
        self.assertFalse(is_sensitive_path("/home/u/.ssh/id_rsa.pub"))
        self.assertFalse(is_sensitive_path("/home/u/.ssh/id_ed25519.pub"))

    def test_real_secret_names_remain_sensitive(self) -> None:
        for name in BLOCKED_NAMES:
            with self.subTest(name=name):
                self.assertTrue(is_sensitive_path(f"/workspace/{name}"))
                self.assertTrue(is_sensitive_path(name, cwd="/workspace"))

    def test_credential_locations_remain_sensitive(self) -> None:
        for path in BLOCKED_PATHS:
            with self.subTest(path=path):
                self.assertTrue(is_sensitive_path(path))

    def test_windows_trailing_dot_and_space_probe(self) -> None:
        self.assertTrue(is_sensitive_path("/workspace/.env."))
        self.assertTrue(is_sensitive_path("/workspace/id_rsa."))
        self.assertFalse(is_sensitive_path("/workspace/.env.example."))
        self.assertFalse(is_sensitive_path("/workspace/cacert.pem."))

    def test_symlink_with_allowlisted_name_still_resolves_to_secret(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            secret = root / ".env"
            secret.write_text("TOKEN=not-a-real-secret\n", encoding="utf-8")
            key = root / "id_rsa"
            key.write_text("not-a-real-key\n", encoding="utf-8")
            link = root / "cacert.pem"
            key_link = root / "deploy.pub"
            try:
                os.symlink(secret, link)
                os.symlink(key, key_link)
            except (OSError, NotImplementedError):
                self.skipTest("symlinks are not available on this host")
            self.assertTrue(is_sensitive_path(str(link)))
            self.assertTrue(is_sensitive_path(str(key_link)))
            self.assertEqual(
                shell_command_symlink_alias(f"cat {link.name}", cwd=directory),
                (link.name, str(secret)),
            )

    def test_symlink_to_template_is_not_an_alias(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            template = root / ".env.example"
            template.write_text("TOKEN=example\n", encoding="utf-8")
            link = root / "local-env"
            try:
                os.symlink(template, link)
            except (OSError, NotImplementedError):
                self.skipTest("symlinks are not available on this host")
            self.assertFalse(is_sensitive_path(str(link)))
            self.assertIsNone(
                shell_command_symlink_alias(f"cat {link.name}", cwd=directory)
            )

    def test_engine_allows_template_reads_and_denies_secrets(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            engine = PermissionEngine(cwd=directory)
            allowed = (
                ".env.example",
                "cacert.pem",
                "id_rsa.pub",
            )
            for name in allowed:
                with self.subTest(read=name):
                    decision, _reason, rule_id = engine.evaluate_detailed(
                        "read_file", {"file_path": name}
                    )
                    self.assertEqual(decision, PermissionDecision.ALLOW)
                    self.assertEqual(rule_id, "mode_default")

            for name in (".env", ".env.local", ".env.local.bak", "server.pem", "id_rsa"):
                with self.subTest(read=name):
                    decision, _reason, rule_id = engine.evaluate_detailed(
                        "read_file", {"file_path": name}
                    )
                    self.assertEqual(decision, PermissionDecision.DENY)
                    self.assertEqual(rule_id, "sensitive_path")

            decision, _reason, rule_id = engine.evaluate_detailed(
                "write_file", {"file_path": ".env.example", "content": "x"}
            )
            self.assertEqual(decision, PermissionDecision.ASK)
            self.assertEqual(rule_id, "mode_default")

            decision, _reason, rule_id = engine.evaluate_detailed(
                "write_file", {"file_path": ".env", "content": "x"}
            )
            self.assertEqual(decision, PermissionDecision.DENY)
            self.assertEqual(rule_id, "sensitive_path")

    def test_shell_tool_detection_is_case_insensitive(self) -> None:
        for name in ("bash", "Bash", "BASH", "execute_bash", "Execute_Bash", "mcp_server_bash"):
            with self.subTest(name=name):
                self.assertTrue(is_shell_tool(name))
        for name in ("read_file", "Bashful", "not_a_shell", ""):
            with self.subTest(name=name):
                self.assertFalse(is_shell_tool(name))
        self.assertEqual(
            confirmation_reason("Bash"), "Running a command needs your approval."
        )

    def test_bash_symlink_alias_is_checked(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            secret = root / ".env"
            secret.write_text("TOKEN=not-a-real-secret\n", encoding="utf-8")
            link = root / "video.mp4"
            try:
                os.symlink(secret, link)
            except (OSError, NotImplementedError):
                self.skipTest("symlinks are not available on this host")
            engine = PermissionEngine(cwd=directory)
            decision, _reason, rule_id = engine.evaluate_detailed(
                "Bash", {"command": f"cat {link.name}"}
            )
            self.assertEqual(decision, PermissionDecision.ASK)
            self.assertEqual(rule_id, "symlink_alias")


if __name__ == "__main__":
    unittest.main()
