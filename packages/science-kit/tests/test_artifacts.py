import contextlib
import io
import json
import shutil
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from dirgha_science.artifacts import (
    ArtifactError,
    ArtifactStore,
    DuplicateArtifactError,
    MANIFEST_NAME,
    ROCRATE_CONTEXT,
    bundle_hash,
    export_prov_jsonld,
    export_rocrate,
    validate_rocrate,
    verify_store,
)
from dirgha_science.cli import main


class ArtifactStoreTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _store(self, *, cas: bool = False):
        store_dir = self.tmp / "store"
        cas_dir = self.tmp / "cas" if cas else None
        store = ArtifactStore(store_dir, cas_dir=cas_dir)
        store.add_bytes("evidence/a.json", b'{"a": 1}\n', media_type="application/json")
        store.add_bytes("tables/b.csv", b"x,y\n1,2\n")
        return store, store_dir, cas_dir

    def test_manifest_pins_sha256_and_size_and_verifies(self):
        store, store_dir, _ = self._store()
        entries = store.entries()
        self.assertEqual([e["path"] for e in entries], ["evidence/a.json", "tables/b.csv"])
        self.assertEqual(entries[0]["size"], len(b'{"a": 1}\n'))
        self.assertEqual(len(entries[0]["sha256"]), 64)
        manifest = json.loads((store_dir / MANIFEST_NAME).read_text(encoding="utf-8"))
        self.assertEqual(manifest["schema"], "dirgha-science.artifacts.v1")
        self.assertEqual(len(manifest["artifacts"]), 2)
        report = verify_store(store_dir)
        self.assertTrue(report.ok, report.errors)
        self.assertEqual(report.checked, 2)
        self.assertEqual(report.manifest_sha256, store.manifest_sha256())

    def test_swapped_artifacts_fail_verify(self):
        _store, store_dir, _ = self._store()
        a = store_dir / "evidence" / "a.json"
        b = store_dir / "tables" / "b.csv"
        data_a, data_b = a.read_bytes(), b.read_bytes()
        a.write_bytes(data_b)
        b.write_bytes(data_a)
        report = verify_store(store_dir)
        self.assertFalse(report.ok)
        self.assertTrue(any("evidence/a.json" in e and "sha256 mismatch" in e for e in report.errors))
        self.assertTrue(any("tables/b.csv" in e and "sha256 mismatch" in e for e in report.errors))

    def test_truncated_artifact_fails_verify(self):
        _store, store_dir, _ = self._store()
        path = store_dir / "evidence" / "a.json"
        path.write_bytes(path.read_bytes()[:3])
        report = verify_store(store_dir)
        self.assertFalse(report.ok)
        self.assertTrue(any("size mismatch for evidence/a.json" in e for e in report.errors))
        self.assertTrue(any("sha256 mismatch for evidence/a.json" in e for e in report.errors))

    def test_missing_artifact_fails_verify(self):
        _store, store_dir, _ = self._store()
        (store_dir / "tables" / "b.csv").unlink()
        report = verify_store(store_dir)
        self.assertFalse(report.ok)
        self.assertIn("missing artifact: tables/b.csv", report.errors)

    def test_duplicate_manifest_entry_fails_verify(self):
        _store, store_dir, _ = self._store()
        manifest_path = store_dir / MANIFEST_NAME
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["artifacts"].append(dict(manifest["artifacts"][0]))
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        report = verify_store(store_dir)
        self.assertFalse(report.ok)
        self.assertTrue(any("duplicate artifact path: evidence/a.json" in e for e in report.errors))
        self.assertTrue(any("duplicate artifact id: evidence/a.json" in e for e in report.errors))

    def test_duplicate_add_rejected_and_nothing_written(self):
        store, store_dir, _ = self._store()
        before = (store_dir / MANIFEST_NAME).read_bytes()
        with self.assertRaises(DuplicateArtifactError):
            store.add_bytes("evidence/a.json", b"different")
        with self.assertRaises(DuplicateArtifactError):
            store.add_bytes("other.json", b"{}", artifact_id="evidence/a.json")
        self.assertEqual((store_dir / MANIFEST_NAME).read_bytes(), before)
        self.assertTrue(verify_store(store_dir).ok)

    def test_manifest_pin_mismatch_fails_verify(self):
        store, store_dir, _ = self._store()
        pin = store.manifest_sha256()
        self.assertTrue(verify_store(store_dir, expected_manifest_sha256=pin).ok)
        bad = "0" * 64
        report = verify_store(store_dir, expected_manifest_sha256=bad)
        self.assertFalse(report.ok)
        self.assertIn("manifest sha256 mismatch vs pinned value", report.errors)
        # Editing the manifest changes the pin even when payload files are untouched.
        manifest_path = store_dir / MANIFEST_NAME
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["artifacts"][0]["media_type"] = "text/plain"
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
        pinned = verify_store(store_dir, expected_manifest_sha256=pin)
        self.assertFalse(pinned.ok)
        self.assertIn("manifest sha256 mismatch vs pinned value", pinned.errors)

    def test_malformed_manifest_fails_closed(self):
        store, store_dir, _ = self._store()
        manifest_path = store_dir / MANIFEST_NAME
        original = json.loads(manifest_path.read_text(encoding="utf-8"))
        cases = [
            ("{not json", "invalid manifest.json"),
            (json.dumps({"schema": "wrong", "artifacts": []}), "unsupported manifest schema"),
            (
                json.dumps(
                    {
                        "schema": "dirgha-science.artifacts.v1",
                        "artifacts": [
                            {
                                "id": "x",
                                "path": "../escape",
                                "sha256": "0" * 64,
                                "size": 0,
                                "storage": "file",
                            }
                        ],
                    }
                ),
                "artifact path",
            ),
        ]
        for raw, needle in cases:
            with self.subTest(needle=needle):
                manifest_path.write_text(raw, encoding="utf-8")
                report = verify_store(store_dir)
                self.assertFalse(report.ok)
                self.assertTrue(any(needle in e for e in report.errors), report.errors)
        manifest_path.write_text(json.dumps(original), encoding="utf-8")
        self.assertTrue(verify_store(store_dir).ok)

    def test_cas_dedupes_identical_content(self):
        store_dir = self.tmp / "cas-store"
        cas_dir = self.tmp / "cas"
        store = ArtifactStore(store_dir, cas_dir=cas_dir)
        same = b"identical payload\n"
        first = store.add_bytes("data/one.txt", same)
        second = store.add_bytes("data/two.txt", same)
        self.assertEqual(first["sha256"], second["sha256"])
        self.assertEqual(first["storage"], "cas")
        blobs = list((cas_dir / "sha256").iterdir())
        self.assertEqual([p.name for p in blobs], [first["sha256"]])
        self.assertFalse((store_dir / "data").exists())
        report = verify_store(store_dir, cas_dir=cas_dir)
        self.assertTrue(report.ok, report.errors)
        self.assertEqual(report.checked, 2)
        # Corrupting the shared blob fails both pinned paths.
        blobs[0].write_bytes(b"tampered")
        bad = verify_store(store_dir, cas_dir=cas_dir)
        self.assertFalse(bad.ok)
        self.assertTrue(any("data/one.txt" in e for e in bad.errors))
        self.assertTrue(any("data/two.txt" in e for e in bad.errors))

    def test_cas_corrupt_existing_blob_rejected_on_add(self):
        store_dir = self.tmp / "cas-store2"
        cas_dir = self.tmp / "cas2"
        store = ArtifactStore(store_dir, cas_dir=cas_dir)
        entry = store.add_bytes("data/one.txt", b"payload\n")
        blob = cas_dir / "sha256" / entry["sha256"]
        blob.write_bytes(b"bad")
        with self.assertRaises(ArtifactError):
            store.add_bytes("data/two.txt", b"payload\n")
        self.assertEqual(store.entries()[0]["sha256"], entry["sha256"])

    def test_offline_verify_and_export_never_open_sockets(self):
        store, store_dir, cas_dir = self._store()
        out = self.tmp / "crate"
        with mock.patch("socket.socket", side_effect=AssertionError("network used")):
            self.assertTrue(verify_store(store_dir).ok)
            result = export_rocrate(store_dir, out)
            self.assertTrue(validate_rocrate(out).ok)
            self.assertEqual(result["manifest_sha256"], store.manifest_sha256())


class ProvenanceExportTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _store(self, name="store", *, reverse=False, cas=False):
        store_dir = self.tmp / name
        cas_dir = (self.tmp / f"{name}-cas") if cas else None
        store = ArtifactStore(store_dir, cas_dir=cas_dir)
        items = [
            ("evidence/a.json", b'{"a": 1}\n', "application/json"),
            ("tables/b.csv", b"x,y\n1,2\n", "text/csv"),
        ]
        if reverse:
            items.reverse()
        for path, data, media_type in items:
            store.add_bytes(path, data, media_type=media_type)
        return store, store_dir, cas_dir

    def test_export_rocrate_structure_and_hashes(self):
        store, store_dir, _ = self._store()
        out = self.tmp / "crate"
        result = export_rocrate(store_dir, out, name="Demo bundle", description="Offline bundle")
        self.assertEqual(result["manifest_sha256"], store.manifest_sha256())
        self.assertEqual(result["artifacts"], 2)
        self.assertEqual(result["bundle_sha256"], bundle_hash(out))
        metadata = json.loads((out / "ro-crate-metadata.json").read_text(encoding="utf-8"))
        self.assertEqual(metadata["@context"], ROCRATE_CONTEXT)
        graph = {entity["@id"]: entity for entity in metadata["@graph"]}
        self.assertEqual(graph["ro-crate-metadata.json"]["@type"], "CreativeWork")
        self.assertEqual(graph["ro-crate-metadata.json"]["about"], {"@id": "./"})
        self.assertEqual(graph["./"]["@type"], "Dataset")
        self.assertEqual(graph["./"]["name"], "Demo bundle")
        part_ids = [part["@id"] for part in graph["./"]["hasPart"]]
        self.assertEqual(
            part_ids,
            [
                "data/evidence/a.json",
                "data/tables/b.csv",
                "manifest.json",
                "provenance.jsonld",
            ],
        )
        for rel in part_ids:
            entity = graph[rel]
            self.assertEqual(entity["@type"], "File")
            data = (out / rel).read_bytes()
            import hashlib

            self.assertEqual(entity["sha256"], hashlib.sha256(data).hexdigest())
            self.assertEqual(entity["contentSize"], len(data))
        self.assertEqual((out / "manifest.json").read_bytes(), (store_dir / "manifest.json").read_bytes())
        report = validate_rocrate(out)
        self.assertTrue(report.ok, report.errors)
        self.assertEqual(report.files_checked, 4)

    def test_rocrate_validator_rejects_tampering(self):
        _store, store_dir, _ = self._store()
        base = self.tmp / "base-crate"
        export_rocrate(store_dir, base)
        self.assertTrue(validate_rocrate(base).ok)

        def fresh(tag):
            dest = self.tmp / f"crate-{tag}"
            shutil.copytree(base, dest)
            return dest

        crate = fresh("swap")
        a = crate / "data" / "evidence" / "a.json"
        b = crate / "data" / "tables" / "b.csv"
        da, db = a.read_bytes(), b.read_bytes()
        a.write_bytes(db)
        b.write_bytes(da)
        report = validate_rocrate(crate)
        self.assertFalse(report.ok)
        self.assertTrue(any("sha256 mismatch for data/evidence/a.json" in e for e in report.errors))

        crate = fresh("missing")
        (crate / "data" / "tables" / "b.csv").unlink()
        report = validate_rocrate(crate)
        self.assertFalse(report.ok)
        self.assertIn("missing crate file: data/tables/b.csv", report.errors)

        crate = fresh("duplicate")
        meta_path = crate / "ro-crate-metadata.json"
        metadata = json.loads(meta_path.read_text(encoding="utf-8"))
        root_entity = next(e for e in metadata["@graph"] if e["@id"] == "./")
        root_entity["hasPart"].append({"@id": "data/evidence/a.json"})
        meta_path.write_text(json.dumps(metadata), encoding="utf-8")
        report = validate_rocrate(crate)
        self.assertFalse(report.ok)
        self.assertIn("duplicate hasPart entry: data/evidence/a.json", report.errors)

        crate = fresh("stray")
        (crate / "data" / "stray.txt").write_text("stray", encoding="utf-8")
        report = validate_rocrate(crate)
        self.assertFalse(report.ok)
        self.assertIn("unlisted file in crate: data/stray.txt", report.errors)

        crate = fresh("context")
        meta_path = crate / "ro-crate-metadata.json"
        metadata = json.loads(meta_path.read_text(encoding="utf-8"))
        metadata["@context"] = "https://example.invalid/context"
        meta_path.write_text(json.dumps(metadata), encoding="utf-8")
        report = validate_rocrate(crate)
        self.assertFalse(report.ok)
        self.assertTrue(any("invalid @context" in e for e in report.errors))

    def test_prov_jsonld_export_structure_and_determinism(self):
        _store, store_dir, _ = self._store()
        out1 = self.tmp / "prov1.jsonld"
        out2 = self.tmp / "prov2.jsonld"
        r1 = export_prov_jsonld(store_dir, out1)
        r2 = export_prov_jsonld(store_dir, out2)
        self.assertEqual(out1.read_bytes(), out2.read_bytes())
        self.assertEqual(r1["sha256"], r2["sha256"])
        self.assertEqual(r1["manifest_sha256"], verify_store(store_dir).manifest_sha256)
        doc = json.loads(out1.read_text(encoding="utf-8"))
        self.assertEqual(doc["@context"]["prov"], "http://www.w3.org/ns/prov#")
        types = [entity.get("@type") for entity in doc["@graph"]]
        self.assertIn("prov:SoftwareAgent", types)
        self.assertIn("prov:Activity", types)
        self.assertIn("prov:Entity", types)
        entities = [e for e in doc["@graph"] if e.get("@id", "").startswith("urn:sha256:")]
        self.assertEqual(len(entities), 2)
        for entity in entities:
            self.assertEqual(len(entity["sha256"]), 64)
            self.assertGreater(entity["size"], 0)
        # Export refuses a store whose payload no longer matches its pins.
        (store_dir / "tables" / "b.csv").write_bytes(b"tampered")
        with self.assertRaises(ArtifactError):
            export_prov_jsonld(store_dir, self.tmp / "prov3.jsonld")

    def test_repeated_export_byte_identical_and_order_independent(self):
        store_a, store_a_dir, _ = self._store("store-a")
        store_b, store_b_dir, _ = self._store("store-b", reverse=True)
        self.assertEqual(store_a.manifest_sha256(), store_b.manifest_sha256())
        out_a1 = self.tmp / "out-a1"
        out_a2 = self.tmp / "out-a2"
        out_b = self.tmp / "out-b"
        res_a1 = export_rocrate(store_a_dir, out_a1)
        res_a2 = export_rocrate(store_a_dir, out_a2)
        res_b = export_rocrate(store_b_dir, out_b)
        self.assertEqual(res_a1["bundle_sha256"], res_a2["bundle_sha256"])
        self.assertEqual(res_a1["bundle_sha256"], res_b["bundle_sha256"])
        files_a1 = sorted(p.relative_to(out_a1).as_posix() for p in out_a1.rglob("*") if p.is_file())
        files_a2 = sorted(p.relative_to(out_a2).as_posix() for p in out_a2.rglob("*") if p.is_file())
        files_b = sorted(p.relative_to(out_b).as_posix() for p in out_b.rglob("*") if p.is_file())
        self.assertEqual(files_a1, files_a2)
        self.assertEqual(files_a1, files_b)
        for rel in files_a1:
            self.assertEqual((out_a1 / rel).read_bytes(), (out_a2 / rel).read_bytes())
            self.assertEqual((out_a1 / rel).read_bytes(), (out_b / rel).read_bytes())
        with self.assertRaises(ArtifactError):
            export_rocrate(store_a_dir, out_a1)

    def test_cas_store_exports_materialized_payloads(self):
        _store, store_dir, cas_dir = self._store("cas-store", cas=True)
        out = self.tmp / "cas-crate"
        result = export_rocrate(store_dir, out, cas_dir=cas_dir)
        self.assertEqual(result["artifacts"], 2)
        self.assertEqual((out / "data" / "evidence" / "a.json").read_bytes(), b'{"a": 1}\n')
        self.assertTrue(validate_rocrate(out).ok)
        self.assertEqual(
            result["manifest_sha256"],
            verify_store(store_dir, cas_dir=cas_dir).manifest_sha256,
        )


class ArtifactCliTests(unittest.TestCase):
    def setUp(self):
        (ROOT / ".tmp-test").mkdir(exist_ok=True)
        self.tmp = Path(tempfile.mkdtemp(dir=ROOT / ".tmp-test"))

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _run(self, argv):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            code = main(argv)
        return code, json.loads(buf.getvalue())

    def test_cli_add_verify_export_verify_crate_prov(self):
        src = self.tmp / "input.bin"
        src.write_bytes(b"payload-bytes\n")
        store = str(self.tmp / "store")
        code, added = self._run(["artifacts", "add", store, "data/input.bin", str(src)])
        self.assertEqual(code, 0)
        pin = added["manifest_sha256"]
        self.assertEqual(added["entry"]["sha256"], __import__("hashlib").sha256(b"payload-bytes\n").hexdigest())

        code, verified = self._run(["artifacts", "verify", store, "--manifest-sha256", pin])
        self.assertEqual(code, 0)
        self.assertTrue(verified["ok"])
        self.assertEqual(verified["checked"], 1)

        code, bad = self._run(["artifacts", "verify", store, "--manifest-sha256", "0" * 64])
        self.assertEqual(code, 1)
        self.assertFalse(bad["ok"])

        crate = str(self.tmp / "crate")
        code, exported = self._run(["artifacts", "export", store, crate, "--name", "CLI bundle"])
        self.assertEqual(code, 0)
        self.assertEqual(exported["bundle_sha256"], bundle_hash(crate))

        code, crate_ok = self._run(
            ["artifacts", "verify-crate", crate, "--bundle-sha256", exported["bundle_sha256"]]
        )
        self.assertEqual(code, 0)
        self.assertTrue(crate_ok["ok"])
        code, crate_bad = self._run(
            ["artifacts", "verify-crate", crate, "--bundle-sha256", "0" * 64]
        )
        self.assertEqual(code, 1)
        self.assertFalse(crate_bad["ok"])

        prov = self.tmp / "prov.jsonld"
        code, prov_result = self._run(["artifacts", "prov", store, str(prov)])
        self.assertEqual(code, 0)
        self.assertEqual(prov_result["manifest_sha256"], pin)
        self.assertTrue(prov.is_file())

        # Tampering after export makes verify and verify-crate fail closed.
        (Path(store) / "data" / "input.bin").write_bytes(b"short")
        code, tampered = self._run(["artifacts", "verify", store])
        self.assertEqual(code, 1)
        self.assertFalse(tampered["ok"])
        (Path(crate) / "data" / "data" / "input.bin").write_bytes(b"short")
        code, bad_crate = self._run(["artifacts", "verify-crate", crate])
        self.assertEqual(code, 1)
        self.assertFalse(bad_crate["ok"])


if __name__ == "__main__":
    unittest.main()
