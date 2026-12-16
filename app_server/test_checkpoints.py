"""Tests for the desktop checkpoint timeline (unittest, temp HOME)."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from app_server.checkpoints import (
    delete_checkpoint,
    list_checkpoints,
    read_checkpoint,
    restore_checkpoint,
)
from app_server.errors import RpcError


def _write_checkpoint(
    root: Path,
    checkpoint_id: str,
    session_id: str,
    created_at: str,
    messages=None,
    label=None,
    cwd: str = "/workspace/proj",
) -> Path:
    checkpoint_dir = root / "checkpoints"
    checkpoint_dir.mkdir(parents=True, exist_ok=True)
    if messages is None:
        messages = [
            {"role": "user", "content": "hello"},
            {"role": "assistant", "content": "hi"},
        ]
    payload = {
        "id": checkpoint_id,
        "sessionId": session_id,
        "createdAt": created_at,
        "cwd": cwd,
        "messageCount": len(messages),
        "messages": messages,
    }
    if label is not None:
        payload["label"] = label
    path = checkpoint_dir / f"{checkpoint_id}.json"
    path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    return path


class CheckpointTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name) / ".dirgha"
        self.root.mkdir(parents=True)

    def test_list_returns_newest_first_and_filters_session(self) -> None:
        _write_checkpoint(self.root, "sess-1-1000", "sess-1", "2026-12-01T10:00:00Z")
        _write_checkpoint(
            self.root, "sess-1-2000", "sess-1", "2026-12-02T10:00:00Z",
            label="good", messages=[{"role": "user", "content": "a"}],
        )
        _write_checkpoint(self.root, "sess-2-3000", "sess-2", "2026-12-03T10:00:00Z")

        items = list_checkpoints("sess-1", root=self.root)
        self.assertEqual([i["id"] for i in items], ["sess-1-2000", "sess-1-1000"])
        self.assertEqual(items[0]["label"], "good")
        self.assertEqual(items[0]["sessionId"], "sess-1")
        self.assertEqual(items[0]["cwd"], "/workspace/proj")
        self.assertEqual(items[0]["messageCount"], 1)
        self.assertGreater(items[0]["bytes"], 0)

        everything = list_checkpoints(all_sessions=True, root=self.root)
        self.assertEqual(
            [i["id"] for i in everything],
            ["sess-2-3000", "sess-1-2000", "sess-1-1000"],
        )

    def test_list_skips_corrupt_files(self) -> None:
        _write_checkpoint(self.root, "ok-1", "sess-1", "2026-12-01T10:00:00Z")
        bad = self.root / "checkpoints" / "bad-1.json"
        bad.write_text("{not json", encoding="utf-8")
        missing_fields = self.root / "checkpoints" / "bad-2.json"
        missing_fields.write_text(json.dumps({"id": "bad-2"}), encoding="utf-8")

        items = list_checkpoints("sess-1", root=self.root)
        self.assertEqual([i["id"] for i in items], ["ok-1"])

    def test_list_missing_dir_returns_empty(self) -> None:
        self.assertEqual(list_checkpoints("sess-1", root=self.root), [])

    def test_read_returns_full_payload(self) -> None:
        _write_checkpoint(
            self.root, "cp-1", "sess-1", "2026-12-01T10:00:00Z",
            messages=[{"role": "user", "content": "x"}],
        )
        full = read_checkpoint("cp-1", root=self.root)
        self.assertEqual(full["id"], "cp-1")
        self.assertEqual(full["sessionId"], "sess-1")
        self.assertEqual(len(full["messages"]), 1)

    def test_read_missing_raises_invalid_params(self) -> None:
        with self.assertRaises(RpcError) as caught:
            read_checkpoint("ghost", root=self.root)
        self.assertEqual(caught.exception.code, -32602)

    def test_invalid_ids_rejected(self) -> None:
        for bad in ("../etc", "a/b", "a\\b", "..", "", "x.json", "has space"):
            with self.assertRaises(RpcError, msg=bad):
                read_checkpoint(bad, root=self.root)
            with self.assertRaises(RpcError, msg=bad):
                delete_checkpoint(bad, root=self.root)
        with self.assertRaises(RpcError):
            restore_checkpoint("cp-1", "../etc", root=self.root)
        with self.assertRaises(RpcError):
            restore_checkpoint("../etc", "sess-1", root=self.root)
        with self.assertRaises(RpcError):
            list_checkpoints("../etc", root=self.root)

    def test_restore_appends_without_rewrite(self) -> None:
        _write_checkpoint(
            self.root, "cp-9", "origin-1", "2026-12-01T09:30:00Z",
            messages=[
                {"role": "user", "content": "first"},
                {"role": "assistant", "content": "second"},
            ],
        )
        sessions = self.root / "sessions"
        sessions.mkdir(parents=True)
        prior = {"type": "message", "ts": "2026-11-01T00:00:00Z",
                 "message": {"role": "user", "content": "prior"}}
        log = sessions / "target-1.jsonl"
        log.write_text(json.dumps(prior) + "\n", encoding="utf-8")
        before = log.read_bytes()

        result = restore_checkpoint("cp-9", "target-1", root=self.root)
        self.assertEqual(result["restoredCount"], 2)
        self.assertEqual(result["checkpoint"]["id"], "cp-9")

        after = log.read_bytes()
        # Additive: original bytes are a strict prefix, nothing rewritten.
        self.assertTrue(after.startswith(before))
        lines = after.decode("utf-8").strip().splitlines()
        self.assertEqual(len(lines), 4)
        entries = [json.loads(line) for line in lines]
        self.assertEqual(entries[0], prior)
        marker = entries[1]
        self.assertEqual(marker["type"], "system")
        self.assertEqual(marker["event"], "checkpoint_restore")
        self.assertEqual(marker["data"]["checkpointId"], "cp-9")
        self.assertEqual(marker["data"]["messageCount"], 2)
        self.assertEqual(marker["data"]["originSessionId"], "origin-1")
        self.assertEqual(marker["data"]["originCwd"], "/workspace/proj")
        self.assertEqual(entries[2]["type"], "message")
        self.assertEqual(entries[2]["ts"], "2026-12-01T09:30:00Z")
        self.assertEqual(entries[2]["message"]["content"], "first")
        self.assertEqual(entries[3]["message"]["content"], "second")

    def test_restore_creates_session_log_when_absent(self) -> None:
        _write_checkpoint(self.root, "cp-2", "origin-1", "2026-12-01T09:30:00Z")
        result = restore_checkpoint("cp-2", "fresh-1", root=self.root)
        self.assertEqual(result["restoredCount"], 2)
        log = self.root / "sessions" / "fresh-1.jsonl"
        self.assertTrue(log.is_file())
        lines = log.read_text(encoding="utf-8").strip().splitlines()
        self.assertEqual(len(lines), 3)

    def test_delete_removes_file(self) -> None:
        _write_checkpoint(self.root, "cp-del", "sess-1", "2026-12-01T10:00:00Z")
        result = delete_checkpoint("cp-del", root=self.root)
        self.assertEqual(result["deletedId"], "cp-del")
        self.assertEqual(list_checkpoints("sess-1", root=self.root), [])
        with self.assertRaises(RpcError):
            delete_checkpoint("cp-del", root=self.root)


if __name__ == "__main__":
    unittest.main()
