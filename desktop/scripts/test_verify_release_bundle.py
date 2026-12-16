"""Tests for verify-release-bundle.py argument contract and sidecar gating."""

from __future__ import annotations

import importlib.util
import io
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parent
VERIFIER = SCRIPTS / "verify-release-bundle.py"


def _load_module():
    spec = importlib.util.spec_from_file_location(
        "verify_release_bundle", VERIFIER
    )
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


verifier = _load_module()


class ParseArgsTest(unittest.TestCase):
    def test_defaults_are_strict_production_verification(self) -> None:
        args = verifier.parse_args(["--bundle", "dmg"])
        self.assertEqual(args.bundle, "dmg")
        self.assertFalse(args.signed)
        self.assertFalse(args.notarized)
        # The sidecar check is on by default: verification must not silently
        # pass for a bundle that was built without the sidecar.
        self.assertTrue(args.require_sidecar)
        self.assertEqual(args.bundle_root, verifier.BUNDLE_ROOT)

    def test_signed_and_notarized_flags(self) -> None:
        args = verifier.parse_args(
            ["--bundle", "dmg", "--signed", "--notarized"]
        )
        self.assertTrue(args.signed)
        self.assertTrue(args.notarized)

    def test_skip_sidecar_is_the_only_explicit_relaxation(self) -> None:
        args = verifier.parse_args(["--bundle", "nsis", "--skip-sidecar"])
        self.assertFalse(args.require_sidecar)
        args = verifier.parse_args(["--bundle", "nsis", "--require-sidecar"])
        self.assertTrue(args.require_sidecar)

    def test_skip_and_require_sidecar_are_mutually_exclusive(self) -> None:
        with self.assertRaises(SystemExit) as caught:
            verifier.parse_args(
                ["--bundle", "nsis", "--skip-sidecar", "--require-sidecar"]
            )
        self.assertEqual(caught.exception.code, 2)

    def test_bundle_root_override_is_parsed(self) -> None:
        args = verifier.parse_args(
            ["--bundle", "dmg", "--bundle-root", "/tmp/bundle"]
        )
        self.assertEqual(args.bundle_root, Path("/tmp/bundle"))

    def test_unknown_bundle_is_rejected(self) -> None:
        with mock.patch("sys.stderr", new_callable=io.StringIO):
            with self.assertRaises(SystemExit) as caught:
                verifier.parse_args(["--bundle", "zip"])
        self.assertEqual(caught.exception.code, 2)

    def test_bundle_argument_is_required(self) -> None:
        with mock.patch("sys.stderr", new_callable=io.StringIO):
            with self.assertRaises(SystemExit) as caught:
                verifier.parse_args([])
        self.assertEqual(caught.exception.code, 2)


class SidecarModeAnnouncementTest(unittest.TestCase):
    def test_production_mode_announces_sidecar_check(self) -> None:
        stdout = io.StringIO()
        with redirect_stdout(stdout), redirect_stderr(io.StringIO()):
            verifier.announce_sidecar_mode(require_sidecar=True)
        self.assertIn("packaged App Server sidecar check", stdout.getvalue())

    def test_skip_mode_warns_loudly_on_stderr(self) -> None:
        stderr = io.StringIO()
        with redirect_stdout(io.StringIO()), redirect_stderr(stderr):
            verifier.announce_sidecar_mode(require_sidecar=False)
        text = stderr.getvalue()
        self.assertIn("--skip-sidecar", text)
        self.assertIn("only", text)
        self.assertIn("never for production releases", text)


class SidecarBinaryTest(unittest.TestCase):
    def test_missing_sidecar_binary_is_a_hard_error(self) -> None:
        with self.assertRaises(RuntimeError) as caught:
            verifier._sidecar_binary(Path("/definitely/not/a/real/sidecar/dist"))
        self.assertIn("App Server executable is missing", str(caught.exception))

    def test_present_sidecar_binary_is_returned(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            name = (
                "deepcode-app-server.exe"
                if verifier.os.name == "nt"
                else "deepcode-app-server"
            )
            candidate = root / name
            candidate.write_text("#!/bin/sh\n", encoding="utf-8")
            self.assertEqual(verifier._sidecar_binary(root), candidate)


class ArchiveContentsTest(unittest.TestCase):
    # `_archive_listing` lowercases the listing before this check runs.
    def test_strict_listing_requires_sidecar_and_notices(self) -> None:
        listing = (
            "./usr/bin/app-server/deepcode-app-server\n"
            "./usr/share/third_party_notices.md\n"
            "./usr/share/privacy_and_diagnostics.md\n"
        )
        verifier._require_archive_contents(listing, require_sidecar=True)

    def test_strict_listing_without_sidecar_fails(self) -> None:
        listing = (
            "./usr/share/third_party_notices.md\n"
            "./usr/share/privacy_and_diagnostics.md\n"
        )
        with self.assertRaises(RuntimeError) as caught:
            verifier._require_archive_contents(listing, require_sidecar=True)
        self.assertIn("app-server/deepcode-app-server", str(caught.exception))

    def test_skip_listing_tolerates_absent_sidecar_but_not_absent_notices(self) -> None:
        listing = (
            "./usr/share/third_party_notices.md\n"
            "./usr/share/privacy_and_diagnostics.md\n"
        )
        verifier._require_archive_contents(listing, require_sidecar=False)
        with self.assertRaises(RuntimeError):
            verifier._require_archive_contents(
                "./usr/share/third_party_notices.md\n", require_sidecar=False
            )


class ResourceTreeTest(unittest.TestCase):
    def test_strict_tree_without_sidecar_fails(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for notice in verifier.NOTICE_NAMES:
                (root / notice).write_text("# notice\n", encoding="utf-8")
            with self.assertRaises(RuntimeError) as caught:
                verifier._verify_resource_tree(root, require_sidecar=True)
            self.assertIn("expected one packaged App Server", str(caught.exception))

    def test_skip_tree_without_sidecar_still_requires_notices(self) -> None:
        import tempfile

        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            for notice in verifier.NOTICE_NAMES:
                (root / notice).write_text("# notice\n", encoding="utf-8")
            self.assertIsNone(
                verifier._verify_resource_tree(root, require_sidecar=False)
            )
            (root / verifier.NOTICE_NAMES[0]).unlink()
            with self.assertRaises(RuntimeError):
                verifier._verify_resource_tree(root, require_sidecar=False)


if __name__ == "__main__":
    unittest.main()
