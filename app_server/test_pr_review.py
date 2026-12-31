# SPDX-License-Identifier: Apache-2.0
"""Review parser corrections use a direct fake remote, not a shell/network."""
from __future__ import annotations

import json
import os
import subprocess
import unittest
from unittest.mock import MagicMock, Mock, patch

from app_server import pr_review
from app_server.errors import RpcError
from app_server.git_panel import GitPanelError
from app_server.server import AppServer

PATCH = """@@ -1,3 +1,3 @@ function update
 const before = true;
-old();  # fixture
+return \"new value\";
 const after = false;
@@ -10 +10,2 @@
-removed
+first
+second
"""


def fixture(*, patch_text: str | None = PATCH, **overrides):
    return {"additions": 1, "deletions": 1, "status": "modified", "patch": patch_text, **overrides}


def fake_forge(url, _token, *, limit):
    assert limit > 0
    if url.endswith("/1"):
        return 200, {
            "number": 1,
            "html_url": "https://github.com/dirgha-ai/dirgha/pull/1",
            "title": "Review <script>",
            "head": {"ref": "feature", "sha": "abc123"},
            "base": {"ref": "main"},
            "draft": False,
            "state": "OPEN",
            "created_at": "2026-12-31T01:00:00Z",
        }
    assert url == "https://api.github.com/repos/dirgha-ai/dirgha/pulls/1/files?per_page=100&page=1"
    return 200, [
        fixture(filename="a folder/quote'.ts"),
        fixture(filename="dist/output.svg", additions=0, deletions=0, previous_filename="before.svg", patch_text=None),
    ]


class PrReviewTest(unittest.TestCase):
    @staticmethod
    def fake_remote(*arguments, **keywords):
        with patch.object(pr_review, "_github_remote", return_value=("dirgha-ai", "dirgha")):
            return pr_review.list_pr_diff(*arguments, **keywords)

    def test_remote_patch_preserves_binary_rename_and_quoted_paths(self):
        categories = Mock(return_value={
            "a folder/quote'.ts": ["generated"], "dist/output.svg": ["documentation"],
        })
        result = self.fake_remote("/workspace", 1, fetch=fake_forge, categories=categories)
        file = result["files"][0]
        self.assertEqual(file["path"], "a folder/quote'.ts")
        self.assertEqual(file["hunks"][0]["oldStart"], 1)
        self.assertEqual(file["hunks"][0]["heading"], "function update")
        self.assertEqual(file["hunks"][0]["lines"][2]["newLine"], 2)
        self.assertIsNone(file["hunks"][0]["lines"][2]["oldLine"])
        self.assertEqual(file["hunks"][1]["newLines"], 2)
        self.assertTrue(result["files"][1]["binary"])
        self.assertEqual(result["files"][1]["oldPath"], "before.svg")
        self.assertEqual(result["files"][1]["categories"], ["documentation"])
        self.assertEqual(result["pullRequest"]["headSha"], "abc123")
        self.assertFalse(result["truncated"])

    def test_size_budget_is_explicit_instead_of_an_empty_file(self):
        result = self.fake_remote(
            "/workspace", 1,
            fetch=lambda url, _token, *, limit: (200, [
                _OversizedPatchFile(),
                fixture(filename="small.py", patch_text="@@ -0,0 +1 @@\n+small"),
            ]) if "/files" in url else (200, {"number": 1, "head": {}, "base": {}}),
            categories=lambda *_: {},
        )
        self.assertTrue(result["truncated"])
        self.assertEqual(result["files"][0]["path"], "huge.py")
        self.assertTrue(result["files"][0]["truncated"])
        self.assertEqual(result["files"][1]["path"], "small.py")
        self.assertEqual(len(result["files"][1]["hunks"]), 1)
        self.assertEqual(result["files"][1]["hunks"][0]["lines"][0]["text"], "small")
        self.assertIn("review-size", result["warnings"][0])

    def test_total_patch_budget_is_enforced_after_the_first_file(self):
        small = "@@ -0,0 +1 @@\n+one"
        files = [fixture(filename="first.py", patch_text=small), fixture(filename="second.py", patch_text="@@ -0,0 +1 @@\n+two")]
        with patch.object(pr_review, "MAX_TOTAL_PATCH_BYTES", len(small.encode("utf-8"))):
            result = self.fake_remote(
                "/workspace", 1,
                fetch=lambda url, _token, *, limit: (200, files) if "/files" in url else (200, {}),
                categories=lambda *_: {},
            )
        self.assertEqual(len(result["files"][0]["hunks"]), 1)
        self.assertTrue(result["files"][1]["truncated"])
        self.assertTrue(result["truncated"])

    def test_no_files_is_a_real_empty_diff(self):
        result = self.fake_remote(
            "/workspace", 1,
            fetch=lambda url, _token, *, limit: (200, []) if "/files" in url else (200, {"number": 1, "head": {}, "base": {}}),
            categories=lambda *_: {},
        )
        self.assertEqual(result["files"], [])
        self.assertFalse(result["truncated"])

    def test_existing_github_token_fallback_is_reused(self):
        fetch = Mock(side_effect=fake_forge)
        with patch.dict(os.environ, {"GITHUB_TOKEN": "fixture-only-token"}, clear=False):
            self.fake_remote("/workspace", 1, fetch=fetch, categories=lambda *_: {})
        self.assertEqual([call.args[1] for call in fetch.call_args_list], ["fixture-only-token", "fixture-only-token"])

    def test_rpc_rejects_invalid_pr_numbers_without_resolving_git(self):
        for number in (True, None, 0, -1, 1.2, "primitive"):
            with self.subTest(number=number):
                server = AppServer.__new__(AppServer)
                server._git_root = Mock()
                with self.assertRaises(RpcError) as raised:
                    server._git_panel_inner("git/pull-request/diff", "thread", {"number": number})
                self.assertEqual(raised.exception.code, -32602)
                self.assertIn("positive number", str(raised.exception))
                server._git_root.assert_not_called()

    def test_rpc_reads_selected_pr_without_checkout(self):
        server = AppServer.__new__(AppServer)
        server._git_root = Mock(return_value="/repo")
        with patch.object(pr_review, "list_pr_diff", return_value={"files": []}) as read:
            result = server._git_panel_inner("git/pull-request/diff", "thread", {"number": 1})
        self.assertEqual(result["files"], [])
        read.assert_called_once_with("/repo", 1)

    def test_live_rpc_dispatch_returns_the_selected_pr_payload(self):
        server = AppServer.__new__(AppServer)
        server._enable_upstream = False
        server._git_root = Mock(return_value="/workspace")
        payload = {"title": "Fixture", "files": [], "totalFiles": 0, "truncated": False}
        with patch.object(pr_review, "list_pr_diff", return_value=payload) as read:
            response = server.handle_request({
                "jsonrpc": "2.0", "id": 7, "method": "git/pull-request/diff",
                "params": {"threadId": "thread:fixture", "number": 17},
            })
        self.assertEqual(response, {"jsonrpc": "2.0", "id": 7, "result": payload})
        read.assert_called_once_with("/workspace", 17)

    def test_acl_categories_use_nul_delimited_paths(self):
        completed = subprocess.CompletedProcess(["git", "check-attr"], 0,
            "a b/fi'le.ts\0linguist-generated\0true\0"
            "a b/fi'le.ts\0linguist-documentation\0unset\0"
            "源代码/例子.py\0generated\0set\0", "")
        with patch("app_server.pr_review._run", return_value=completed) as run:
            result = pr_review._categories("/repo", ["a b/fi'le.ts", "源代码/例子.py", "src/a.ts"])
        self.assertEqual(result["a b/fi'le.ts"], ["generated"])
        self.assertEqual(result["源代码/例子.py"], ["generated"])
        self.assertEqual(result["src/a.ts"], [])
        self.assertEqual(run.call_args.kwargs["input_data"], "a b/fi'le.ts\0源代码/例子.py\0src/a.ts\0")
        self.assertEqual(run.call_args.args[2], "-z")

    def test_unsupported_attributes_fail_open_to_visible_categories(self):
        completed = subprocess.CompletedProcess(["git", "check-attr"], 128, "", "not a repo")
        with patch("app_server.pr_review._run", return_value=completed):
            self.assertEqual(pr_review._categories("/repo", ["src/a.ts"]), {})

    def test_malformed_hunks_fail_closed(self):
        for value in ("@@ malformed", "@@ -1,2 +1 @@\n one\n"):
            with self.subTest(value=value), self.assertRaises(GitPanelError):
                pr_review.parse_patch(value)

    def test_empty_additions_and_missing_newline_have_truthful_line_numbers(self):
        result = pr_review.parse_patch("@@ -0,0 +1 @@\n+new\n")
        self.assertEqual(result[0]["oldStart"], 0)
        self.assertIsNone(result[0]["lines"][0]["oldLine"])
        result = pr_review.parse_patch("@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file\n")
        self.assertEqual(result[0]["lines"][-1]["kind"], "no-newline")
    def test_pages_are_complete_through_the_300_file_bound(self):
        for count in (100, 101, 301):
            with self.subTest(count=count):
                seen = []
                files = [fixture(filename=f"file-{index}.py", patch_text=None) for index in range(count)]

                def fetch(url, _token, *, limit):
                    if "/files?" not in url:
                        return 200, {"number": 1, "head": {"ref": None}, "base": {}}
                    seen.append(url)
                    page = int(url.rsplit("page=", 1)[1])
                    return 200, files[(page - 1) * 100:page * 100]

                result = self.fake_remote("/workspace", 1, fetch=fetch, categories=lambda *_: {})
                self.assertEqual(len(result["files"]), min(count, 300))
                self.assertEqual(result["truncated"], count > 300)
                self.assertEqual(result["pullRequest"]["headRefName"], None)
                self.assertTrue(all("per_page=100" in url for url in seen))

    def test_short_patch_lines_cannot_exceed_the_rpc_transport_limit(self):
        patch = "@@ -0,0 +1,65000 @@\n" + "+\\\\\n" * 65000
        result = self.fake_remote(
            "/workspace", 1,
            fetch=lambda url, _token, *, limit: (200, [fixture(filename="many.py", patch_text=patch)]) if "/files" in url else (200, {"number": 1}),
            categories=lambda *_: {},
        )
        self.assertTrue(result["truncated"])
        self.assertTrue(result["files"][0]["truncated"])
        self.assertEqual(result["files"][0]["hunks"], [])
        envelope = {"jsonrpc": "2.0", "id": 1, "result": result}
        self.assertLess(len(json.dumps(envelope).encode("utf-8")), 4 * 1024 * 1024)

    def test_two_slow_reads_share_one_deadline(self):
        moments = iter([0.0, 0.0, 18.0, 36.0])
        files = [fixture(filename=f"{index}.py", patch_text=None) for index in range(100)]

        def fetch(url, _token, *, limit):
            return 200, files if "/files" in url else {"number": 1}

        with self.assertRaisesRegex(GitPanelError, "20-second review read budget"):
            self.fake_remote("/workspace", 1, fetch=fetch, categories=lambda *_: {}, clock=lambda: next(moments))

    def test_production_fetch_receives_the_bounded_socket_timeout(self):
        response = Mock()
        response.status = 200
        response.read.return_value = b"{}"
        opener = MagicMock()
        opener.return_value.__enter__.return_value = response
        with patch("app_server.git_panel.urllib.request.urlopen", opener):
            self.assertEqual(pr_review._fetch_json("https://api.github.test/", None, timeout=5.0), (200, {}))
        self.assertEqual(opener.call_args.kwargs["timeout"], 5.0)

    def test_file_metadata_is_normalized_to_the_protocol_types(self):
        payload = [fixture(filename="bad.py", patch_text=None, additions=True, deletions=-1, previous_filename=17)]
        result = self.fake_remote(
            "/workspace", 1,
            fetch=lambda url, _token, *, limit: (200, payload if "/files" in url else {"number": True}),
            categories=lambda *_: {},
        )
        self.assertEqual(result["pullRequest"]["number"], 0)
        self.assertIsNone(result["files"][0]["oldPath"])
        self.assertEqual(result["files"][0]["additions"], 0)
        self.assertEqual(result["files"][0]["deletions"], 0)


class _OversizedPatchFile(dict):
    """A bounded boundary-test double; no multi-megabyte test allocation."""
    def __init__(self):
        super().__init__(fixture(filename="huge.py"))

    def get(self, key, default=None):
        if key == "patch":
            return _OversizedPatch()
        return super().get(key, default)


class _OversizedPatch(str):
    def encode(self, *args, **kwargs):
        return b"patch" * (pr_review.MAX_PATCH_BYTES // 5 + 1)


if __name__ == "__main__":
    unittest.main()
