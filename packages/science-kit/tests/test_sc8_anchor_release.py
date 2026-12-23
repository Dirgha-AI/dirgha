import contextlib
import copy
import importlib.util
import io
import json
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from dirgha_science import anchor, cli, release, signing, truthpass  # noqa: E402

HAS_CRYPTO = importlib.util.find_spec("cryptography") is not None


def _bundle():
    return {
        "task_id": "sc8-fixture",
        "claims": [{"text": "baseline score 1.0", "evidence_refs": ["classical_baseline"]}],
        "limitations": ["offline fixture only"],
    }


class AnchorTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="sc8-anchor-"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_ots_anchor_roundtrip_and_tamper_fails(self):
        bundle = _bundle()
        doc = anchor.create_anchor(bundle, "ots-style-v1")
        report = anchor.verify_anchor(doc, bundle=bundle)
        self.assertTrue(report.ok, report.errors)
        self.assertEqual(report.provider, "ots-style-v1")
        self.assertEqual(report.bundle_hash, anchor.bundle_hash(bundle))

        tampered_bundle = copy.deepcopy(bundle)
        tampered_bundle["claims"][0]["text"] = "baseline score 2.0"
        self.assertFalse(anchor.verify_anchor(doc, bundle=tampered_bundle).ok)

        bad_proof = copy.deepcopy(doc)
        bad_proof["proof"]["commitment"] = "0" * 64
        self.assertFalse(anchor.verify_anchor(bad_proof, bundle=bundle).ok)

        bad_nonce = copy.deepcopy(doc)
        bad_nonce["proof"]["nonce"] = "tampered"
        self.assertFalse(anchor.verify_anchor(bad_nonce, bundle=bundle).ok)

        wrong_hash = anchor.verify_anchor(doc, expected_hash="f" * 64)
        self.assertFalse(wrong_hash.ok)

    def test_transparency_log_inclusion_and_tamper_fails(self):
        bundle = _bundle()
        h = anchor.bundle_hash(bundle)
        entries = ["a" * 64, "b" * 64, h, "d" * 64, "e" * 64]
        doc = anchor.create_anchor(bundle, "transparency-log-style-v1",
                                   log_entries=entries, index=2)
        report = anchor.verify_anchor(doc, bundle=bundle)
        self.assertTrue(report.ok, report.errors)
        self.assertEqual(doc["proof"]["log_index"], 2)
        self.assertEqual(doc["proof"]["tree_size"], 5)
        self.assertGreaterEqual(len(doc["proof"]["inclusion_path"]), 2)

        for mutate in (
            lambda d: d["proof"].__setitem__("root_hash", "0" * 64),
            lambda d: d["proof"].__setitem__("log_index", 1),
            lambda d: d["proof"].__setitem__("tree_size", 6),
            lambda d: d["proof"]["inclusion_path"].__setitem__(0, "1" * 64),
            lambda d: d["proof"].__setitem__("leaf_hash", "2" * 64),
        ):
            bad = copy.deepcopy(doc)
            mutate(bad)
            self.assertFalse(anchor.verify_anchor(bad, bundle=bundle).ok)

        self.assertFalse(anchor.verify_anchor(doc, expected_hash="f" * 64).ok)
        other = _bundle()
        other["task_id"] = "other"
        self.assertFalse(anchor.verify_anchor(doc, bundle=other).ok)

        with self.assertRaises(ValueError):
            anchor.create_anchor(bundle, "transparency-log-style-v1",
                                 log_entries=["a" * 64], index=0)

    def test_anchor_absence_and_malformed_fail_closed(self):
        bundle = _bundle()
        self.assertFalse(anchor.verify_anchor(None, bundle=bundle).ok)
        self.assertFalse(anchor.verify_anchor({}, bundle=bundle).ok)
        self.assertFalse(anchor.verify_anchor([], bundle=bundle).ok)
        doc = anchor.create_anchor(bundle, "ots-style-v1")
        missing_proof = copy.deepcopy(doc)
        del missing_proof["proof"]
        self.assertFalse(anchor.verify_anchor(missing_proof, bundle=bundle).ok)
        unknown = copy.deepcopy(doc)
        unknown["provider"] = "not-a-provider"
        self.assertFalse(anchor.verify_anchor(unknown, bundle=bundle).ok)
        self.assertFalse(anchor.verify_anchor(doc).ok)
        self.assertFalse(anchor.verify_anchor(doc, expected_hash="not-hex").ok)
        report = anchor.verify_anchor_file(self.tmp / "absent.json", bundle=bundle)
        self.assertFalse(report.ok)
        self.assertIn("missing", report.errors[0])
        bad_file = self.tmp / "bad.json"
        bad_file.write_text("{not json", encoding="utf-8")
        self.assertFalse(anchor.verify_anchor_file(bad_file, bundle=bundle).ok)
        with self.assertRaises(ValueError):
            anchor.create_anchor(bundle, "unknown-provider")

    @unittest.skipUnless(HAS_CRYPTO, "cryptography required for Ed25519 anchor")
    def test_rfc3161_anchor_verify_and_tamper_fails(self):
        priv_pem, pub_pem = signing.generate_keypair()
        priv, pub = signing.load_private(priv_pem), signing.load_public(pub_pem)
        bundle = _bundle()
        doc = anchor.create_anchor(bundle, "rfc3161-style-v1", private_key=priv)
        report = anchor.verify_anchor(doc, bundle=bundle, public_key=pub)
        self.assertTrue(report.ok, report.errors)
        self.assertTrue(anchor.verify_anchor(doc, bundle=bundle, public_key=pub_pem).ok)

        no_key = anchor.verify_anchor(doc, bundle=bundle)
        self.assertFalse(no_key.ok)
        self.assertTrue(any("public key" in e for e in no_key.errors))

        bad_time = copy.deepcopy(doc)
        bad_time["proof"]["tst_info"]["gen_time"] = "2030-01-01T00:00:00Z"
        self.assertFalse(anchor.verify_anchor(bad_time, bundle=bundle, public_key=pub).ok)

        bad_imprint = copy.deepcopy(doc)
        bad_imprint["proof"]["tst_info"]["message_imprint"] = "0" * 64
        self.assertFalse(anchor.verify_anchor(bad_imprint, bundle=bundle, public_key=pub).ok)

        bad_sig = copy.deepcopy(doc)
        bad_sig["proof"]["signature"] = "00" * 64
        self.assertFalse(anchor.verify_anchor(bad_sig, bundle=bundle, public_key=pub).ok)

        _, other_pub_pem = signing.generate_keypair()
        other_pub = signing.load_public(other_pub_pem)
        self.assertFalse(anchor.verify_anchor(doc, bundle=bundle, public_key=other_pub).ok)

        with self.assertRaises(ValueError):
            anchor.create_anchor(bundle, "rfc3161-style-v1")

    def test_cli_anchor_create_and_verify(self):
        bundle = _bundle()
        bundle_path = self.tmp / "bundle.json"
        proof_path = self.tmp / "anchor.json"
        bundle_path.write_text(json.dumps(bundle), encoding="utf-8")
        self.assertEqual(cli.main(["anchor", "create", str(bundle_path),
                                   "--provider", "ots", "--out", str(proof_path)]), 0)
        self.assertEqual(cli.main(["anchor", "verify", str(proof_path),
                                   str(bundle_path)]), 0)
        tampered = copy.deepcopy(bundle)
        tampered["task_id"] = "tampered"
        bundle_path.write_text(json.dumps(tampered), encoding="utf-8")
        self.assertEqual(cli.main(["anchor", "verify", str(proof_path),
                                   str(bundle_path)]), 1)
        self.assertEqual(cli.main(["anchor", "verify", str(self.tmp / "absent.json"),
                                   str(bundle_path)]), 1)


class ReleasePackTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="sc8-release-"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_sbom_shape_valid_and_deterministic(self):
        sbom = release.build_sbom(ROOT)
        self.assertEqual(release.validate_sbom(sbom), [])
        self.assertEqual(sbom, release.build_sbom(ROOT))
        self.assertEqual(sbom["bomFormat"], "CycloneDX")
        self.assertEqual(sbom["specVersion"], "1.5")
        comp = sbom["metadata"]["component"]
        self.assertEqual(comp["name"], "dirgha-science")
        self.assertEqual(comp["version"], release.collect_metadata(ROOT)["version"])
        self.assertEqual(comp["licenses"][0]["license"]["id"], "Apache-2.0")
        self.assertEqual(sbom["components"], [])
        self.assertEqual(sbom["dependencies"][0]["dependsOn"], [])
        self.assertNotIn("timestamp", sbom["metadata"])
        self.assertEqual(release.validate_sbom({"bomFormat": "nope"}) != [], True)

        synthetic = self.tmp / "repo"
        synthetic.mkdir()
        (synthetic / "pyproject.toml").write_text(
            '[project]\nname = "demo-pack"\nversion = "1.2.3"\n'
            'license = { text = "MIT" }\nrequires-python = ">=3.11"\n'
            'dependencies = ["leftpad>=1.0"]\n', encoding="utf-8")
        syn_sbom = release.build_sbom(synthetic)
        self.assertEqual(release.validate_sbom(syn_sbom), [])
        self.assertEqual([c["name"] for c in syn_sbom["components"]], ["leftpad"])

    def test_license_scan_pass_and_blocked_detection(self):
        scan = release.scan_licenses(ROOT)
        self.assertEqual(scan["verdict"], "pass", scan)
        self.assertEqual(scan["project"]["license"], "Apache-2.0")
        self.assertEqual(scan["blocked"], [])
        self.assertEqual(scan["runtime_dependencies"], [])
        self.assertTrue(any(f["path"] == "LICENSE" for f in scan["license_files"]))

        synthetic = self.tmp / "repo"
        synthetic.mkdir()
        (synthetic / "pyproject.toml").write_text(
            '[project]\nname = "demo-pack"\nversion = "1.2.3"\n'
            'license = { text = "MIT" }\ndependencies = ["leftpad>=1.0"]\n',
            encoding="utf-8")
        bad = release.scan_licenses(synthetic, dependency_licenses={"leftpad": "GPL-3.0"})
        self.assertEqual(bad["verdict"], "fail")
        self.assertTrue(bad["blocked"])
        self.assertEqual(bad["blocked"][0]["name"], "leftpad")

        agpl = release.scan_licenses(synthetic, dependency_licenses={"leftpad": "AGPL-3.0-only"})
        self.assertEqual(agpl["verdict"], "fail")

        ok = release.scan_licenses(synthetic, dependency_licenses={"leftpad": "MIT"})
        self.assertEqual(ok["verdict"], "pass", ok)

        unverified = release.scan_licenses(synthetic)
        self.assertEqual(unverified["verdict"], "review")

    @unittest.skipUnless(HAS_CRYPTO, "cryptography required for Ed25519 signing")
    def test_signed_release_manifest_verifies_and_tamper_fails(self):
        priv_pem, pub_pem = signing.generate_keypair()
        priv, pub = signing.load_private(priv_pem), signing.load_public(pub_pem)
        out = self.tmp / "release"
        manifest = release.build_release_pack(
            ROOT, out, private_key=priv, anchor_provider="ots-style-v1")
        self.assertEqual(manifest["schema"], release.MANIFEST_SCHEMA)
        for rel in ("release-manifest.json", "release-manifest.sig.json",
                    "sbom.cdx.json", "licence-scan.json", "anchor.json",
                    "external-review/CHECKLIST.md",
                    "external-review/EVIDENCE-INDEX.json"):
            self.assertTrue((out / rel).is_file(), rel)

        report = release.verify_release_pack(out, pub, require_anchor=True)
        self.assertTrue(report.ok, report.errors)
        self.assertEqual(report.artifacts_verified, len(manifest["artifacts"]))
        self.assertEqual(report.anchor_provider, "ots-style-v1")

        original_manifest = (out / "release-manifest.json").read_bytes()
        (out / "release-manifest.json").write_bytes(original_manifest + b" ")
        tampered = release.verify_release_pack(out, pub)
        self.assertFalse(tampered.ok)
        self.assertTrue(any("signature" in e or "sha256" in e for e in tampered.errors))
        (out / "release-manifest.json").write_bytes(original_manifest)

        sbom_path = out / "sbom.cdx.json"
        original_sbom = sbom_path.read_bytes()
        sbom_path.write_bytes(original_sbom.replace(b'"version": 1', b'"version": 9', 1))
        self.assertFalse(release.verify_release_pack(out, pub).ok)
        sbom_path.write_bytes(original_sbom)

        _, other_pub_pem = signing.generate_keypair()
        other_pub = signing.load_public(other_pub_pem)
        self.assertFalse(release.verify_release_pack(out, other_pub).ok)

        sig_path = out / "release-manifest.sig.json"
        original_sig = sig_path.read_bytes()
        sig_path.unlink()
        self.assertFalse(release.verify_release_pack(out, pub).ok)
        sig_path.write_bytes(original_sig)

        unsigned_out = self.tmp / "unsigned"
        release.build_release_pack(ROOT, unsigned_out)
        unsigned_report = release.verify_release_pack(unsigned_out, pub)
        self.assertFalse(unsigned_report.ok)
        self.assertTrue(any("unsigned" in e for e in unsigned_report.errors))

    @unittest.skipUnless(HAS_CRYPTO, "cryptography required for Ed25519 signing")
    def test_release_pack_is_deterministic_and_rfc3161_anchor_composes(self):
        priv_pem, pub_pem = signing.generate_keypair()
        priv, pub = signing.load_private(priv_pem), signing.load_public(pub_pem)
        a, b = self.tmp / "a", self.tmp / "b"
        release.build_release_pack(ROOT, a, private_key=priv,
                                   anchor_provider="rfc3161-style-v1")
        release.build_release_pack(ROOT, b, private_key=priv,
                                   anchor_provider="rfc3161-style-v1")
        files = sorted(p.relative_to(a).as_posix() for p in a.rglob("*") if p.is_file())
        self.assertTrue(files)
        for rel in files:
            self.assertEqual((a / rel).read_bytes(), (b / rel).read_bytes(), rel)
        report = release.verify_release_pack(a, pub, require_anchor=True)
        self.assertTrue(report.ok, report.errors)
        self.assertEqual(report.anchor_provider, "rfc3161-style-v1")

    @unittest.skipUnless(HAS_CRYPTO, "cryptography required for Ed25519 signing")
    def test_release_outputs_have_no_medical_or_gxp_claims(self):
        priv_pem, pub_pem = signing.generate_keypair()
        priv, pub = signing.load_private(priv_pem), signing.load_public(pub_pem)
        out = self.tmp / "release"
        release.build_release_pack(ROOT, out, private_key=priv,
                                   anchor_provider="ots-style-v1")
        self.assertTrue(release.verify_release_pack(out, pub).ok)
        forbidden = re.compile(
            r"\b(FDA\s+(approved|cleared)|GxP[-\s]?compliant|GMP[-\s]?certified|"
            r"ISO\s*13485|HIPAA[-\s]?compliant|CLIA[-\s]?certified|"
            r"clinically\s+(validated|proven|approved))\b", re.IGNORECASE)
        for p in sorted(out.rglob("*")):
            if not p.is_file():
                continue
            text = p.read_text(encoding="utf-8")
            self.assertIsNone(forbidden.search(text), f"claim found in {p.name}")
            findings = truthpass.scan_text(text, p.relative_to(out).as_posix())
            med = [f for f in findings if f["category"] == "medical/gxp"]
            self.assertEqual(med, [], f"truth pass flagged {med} in {p.name}")
        checklist = (out / "external-review" / "CHECKLIST.md").read_text(encoding="utf-8")
        self.assertIn("- [ ]", checklist)
        self.assertIn("release verify", checklist)
        index = json.loads((out / "external-review" / "EVIDENCE-INDEX.json").read_text(encoding="utf-8"))
        self.assertEqual(index["schema"], release.EVIDENCE_INDEX_SCHEMA)
        self.assertTrue(index["commands"])
        self.assertTrue(any(f["path"] == "tests/test_sc8_anchor_release.py"
                            for f in index["files"]))

    @unittest.skipUnless(HAS_CRYPTO, "cryptography required for Ed25519 signing")
    def test_cli_release_build_and_verify(self):
        priv_pem, pub_pem = signing.generate_keypair()
        priv_path, pub_path = self.tmp / "priv.pem", self.tmp / "pub.pem"
        priv_path.write_bytes(priv_pem)
        pub_path.write_bytes(pub_pem)
        out = self.tmp / "release"
        self.assertEqual(cli.main(["release", "build", "--repo-root", str(ROOT),
                                   "--out", str(out), "--key-file", str(priv_path),
                                   "--anchor-provider", "ots"]), 0)
        self.assertEqual(cli.main(["release", "verify", str(out),
                                   "--pub-key-file", str(pub_path),
                                   "--require-anchor"]), 0)
        manifest = out / "release-manifest.json"
        manifest.write_bytes(manifest.read_bytes() + b"\n")
        self.assertEqual(cli.main(["release", "verify", str(out),
                                   "--pub-key-file", str(pub_path)]), 1)


class TruthPassTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="sc8-truth-"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_truth_pass_flags_planted_stale_blocked_and_claim_lines(self):
        doc = self.tmp / "NOTES.md"
        doc.write_text(
            "# Notes\n"
            "TODO: replace placeholder text\n"
            "Version v0.2.0.dev0 is current\n"
            "status: blocked on external review\n"
            "This tool is FDA approved, GxP compliant, and clinically validated.\n"
            "Not a medical device. It makes no diagnosis and no GxP compliance claims.\n",
            encoding="utf-8")
        findings = truthpass.scan_paths(self.tmp)
        categories = {f["category"] for f in findings}
        self.assertEqual(categories, {"stale", "blocked", "medical/gxp"})
        self.assertTrue(any(f["rule"] == "version-placeholder" for f in findings))
        self.assertTrue(any(f["rule"] == "todo" for f in findings))
        self.assertTrue(any(f["rule"] == "blocked-status" for f in findings))
        self.assertTrue(any(f["rule"] == "medical-claim" for f in findings))
        self.assertTrue(any(f["rule"] == "gxp-claim" for f in findings))
        for f in findings:
            self.assertNotIn("Not a medical device", f["text"])
            self.assertNotIn("no GxP compliance claims", f["text"])

        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = truthpass.main(["--root", str(self.tmp), "--fail-on-findings"])
        self.assertEqual(rc, 1)
        self.assertIn("finding", buf.getvalue())

        clean = self.tmp / "clean"
        clean.mkdir()
        (clean / "README.md").write_text(
            "Offline verifier. Not a medical device. No clinical or GxP compliance claims.\n",
            encoding="utf-8")
        self.assertEqual(truthpass.scan_paths(clean), [])
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(truthpass.main(["--root", str(clean), "--fail-on-findings"]), 0)

    def test_truth_pass_script_subprocess_json(self):
        doc = self.tmp / "STALE.md"
        doc.write_text("TBD: pending release, placeholder only\n", encoding="utf-8")
        script = ROOT / "tools" / "docs_truth_pass.py"
        proc = subprocess.run(
            [sys.executable, str(script), "--root", str(self.tmp),
             "--json", "--fail-on-findings"],
            capture_output=True, text=True, timeout=60)
        self.assertEqual(proc.returncode, 1, proc.stderr)
        payload = json.loads(proc.stdout)
        self.assertGreaterEqual(payload["count"], 1)
        self.assertEqual(payload["findings"][0]["category"], "stale")

        clean = self.tmp / "clean"
        clean.mkdir()
        (clean / "README.md").write_text("Clean copy with no stale markers.\n", encoding="utf-8")
        ok = subprocess.run(
            [sys.executable, str(script), "--root", str(clean),
             "--json", "--fail-on-findings"],
            capture_output=True, text=True, timeout=60)
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertEqual(json.loads(ok.stdout)["count"], 0)

    def test_cli_truth_pass_verb(self):
        doc = self.tmp / "README.md"
        doc.write_text("TODO placeholder\n", encoding="utf-8")
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(cli.main(["truth-pass", "--root", str(self.tmp),
                                       "--fail-on-findings"]), 1)


if __name__ == "__main__":
    unittest.main()
