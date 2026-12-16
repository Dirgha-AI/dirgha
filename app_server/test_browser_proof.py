"""Unit tests for browser proof list/read (temp HOME, no network)."""

from __future__ import annotations

import base64
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from app_server import AppServer, ArtifactStore, RpcError
from app_server.browser_proof import list_proofs, read_proof


def _manifest(proof_id, created_at, **overrides):
    data = {
        "id": proof_id,
        "sessionId": "sess-1",
        "action": "screenshot",
        "url": "https://example.test/page",
        "title": "Example",
        "path": "shot-1.png",
        "createdAt": created_at,
    }
    data.update(overrides)
    return data


class BrowserProofTest(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.home = Path(self._tmp.name)
        self.proof_dir = self.home / ".dirgha" / "browser-proof"
        self.shots_dir = self.home / ".dirgha" / "screenshots"
        self.proof_dir.mkdir(parents=True)
        self.shots_dir.mkdir(parents=True)
        env = {
            "HOME": str(self.home),
            "USERPROFILE": str(self.home),
            "HOMEDRIVE": "",
            "HOMEPATH": str(self.home),
        }
        self._env = mock.patch.dict(os.environ, env, clear=False)
        self._env.start()
        # Path.home() semantics differ by platform; pin it to the temp HOME
        # only if the patched environment did not already point it there.
        if Path.home() != self.home:
            self._home_patch = mock.patch("pathlib.Path.home", return_value=self.home)
            self._home_patch.start()
        else:
            self._home_patch = None

    def tearDown(self):
        if self._home_patch is not None:
            self._home_patch.stop()
        self._env.stop()
        self._tmp.cleanup()

    def _write_proof(self, data):
        path = self.proof_dir / f"{data['id']}.json"
        path.write_text(json.dumps(data), encoding="utf-8")
        return path

    def _write_shot(self, name="shot-1.png", content=b"\x89PNG-fake"):
        path = self.shots_dir / name
        path.write_bytes(content)
        return path

    def test_list_empty_when_no_proofs(self):
        self.assertEqual(list_proofs(), [])

    def test_list_newest_first_and_skips_corrupt(self):
        self._write_proof(_manifest("old-1", "2026-12-01T10:00:00Z"))
        self._write_proof(_manifest("new-1", "2026-12-16T10:00:00Z"))
        (self.proof_dir / "broken.json").write_text("{nope", encoding="utf-8")
        self._write_proof(_manifest("bad-schema", "2026-12-17T10:00:00Z", action=42))
        self._write_proof(
            _manifest("evil", "2026-12-18T10:00:00Z", path="../secret.png")
        )
        listed = list_proofs()
        self.assertEqual([entry["id"] for entry in listed], ["new-1", "old-1"])

    def test_list_honours_limit(self):
        self._write_proof(_manifest("a-1", "2026-12-01T10:00:00Z"))
        self._write_proof(_manifest("b-1", "2026-12-02T10:00:00Z"))
        self._write_proof(_manifest("c-1", "2026-12-03T10:00:00Z"))
        self.assertEqual([e["id"] for e in list_proofs(2)], ["c-1", "b-1"])

    def test_read_returns_base64_for_small_screenshot(self):
        self._write_shot(content=b"\x89PNG-fake")
        self._write_proof(_manifest("p-1", "2026-12-16T10:00:00Z"))
        result = read_proof("p-1")
        self.assertEqual(result["proof"]["id"], "p-1")
        self.assertEqual(
            base64.b64decode(result["screenshot"]), b"\x89PNG-fake"
        )
        self.assertIsNone(result["reason"])

    def test_read_missing_screenshot_is_honest(self):
        self._write_proof(_manifest("p-1", "2026-12-16T10:00:00Z"))
        result = read_proof("p-1")
        self.assertIsNone(result["screenshot"])
        self.assertEqual(result["reason"], "missing")

    def test_read_too_large_screenshot_is_honest(self):
        self._write_shot(content=b"x" * (2 * 1024 * 1024 + 1))
        self._write_proof(_manifest("p-1", "2026-12-16T10:00:00Z"))
        result = read_proof("p-1")
        self.assertIsNone(result["screenshot"])
        self.assertEqual(result["reason"], "too_large")

    def test_read_no_screenshot_recorded(self):
        self._write_proof(
            _manifest("p-1", "2026-12-16T10:00:00Z", path="", action="content")
        )
        result = read_proof("p-1")
        self.assertIsNone(result["screenshot"])
        self.assertEqual(result["reason"], "no_screenshot")

    def test_read_rejects_unsafe_ids_and_unknown_proofs(self):
        for bad in ("../secret", "a/b", "a\\b", "", ".", ".."):
            with self.assertRaises(RpcError, msg=bad):
                read_proof(bad)
        with self.assertRaises(RpcError):
            read_proof("ghost")

    def test_read_corrupt_manifest_raises(self):
        (self.proof_dir / "p-1.json").write_text("{broken", encoding="utf-8")
        with self.assertRaises(RpcError):
            read_proof("p-1")

    def test_server_dispatch_list_and_read(self):
        self._write_shot(content=b"png-bytes")
        self._write_proof(_manifest("p-1", "2026-12-16T10:00:00Z"))
        server = AppServer(ArtifactStore(self.home / "artifacts"), io.StringIO())
        listed = server.handle_request(
            {"jsonrpc": "2.0", "id": 1, "method": "browser/proof/list", "params": {}}
        )
        self.assertEqual(listed["result"]["proofs"][0]["id"], "p-1")
        read = server.handle_request(
            {
                "jsonrpc": "2.0",
                "id": 2,
                "method": "browser/proof/read",
                "params": {"id": "p-1"},
            }
        )
        self.assertEqual(
            base64.b64decode(read["result"]["screenshot"]), b"png-bytes"
        )
        missing_id = server.handle_request(
            {"jsonrpc": "2.0", "id": 3, "method": "browser/proof/read", "params": {}}
        )
        self.assertEqual(missing_id["error"]["code"], -32602)


if __name__ == "__main__":
    unittest.main()
