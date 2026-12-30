"""SC7 ELN/RO-Crate/.eln interop: export, validate, import, offline anchors."""

from __future__ import annotations

import copy
import json
import shutil
import zipfile
from pathlib import Path

import pytest

from dirgha_science import cli
from dirgha_science.anchor import (
    SCHEME_OTS,
    SCHEME_RFC3161,
    make_fixture_anchor,
    make_ots_fixture,
    make_rfc3161_fixture,
    verify_anchor_proof,
)
from dirgha_science.eln import (
    ANCHOR_NAME,
    METADATA_NAME,
    PAYLOAD_PREFIX,
    bundle_hash,
    export_eln,
    import_eln,
    validate_eln,
    validate_rocrate,
)
from dirgha_science.envelope import RunEnvelope, verify_run
from dirgha_science.task import canonical_json, load_task, sha256_bytes

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = Path(__file__).resolve().parent / "fixtures" / "eln"


def _make_run(tmp_path: Path, name: str = "run-1") -> Path:
    task = load_task(ROOT / "examples" / "circpack-mini")
    run_dir = tmp_path / name / task.spec.task_id / "20260101T000000-abc123"
    env = RunEnvelope(run_dir, task, agent="science-kit/fixture",
                      model="deterministic-worker-v1")
    env.record("task_loaded", task.hashes())
    evidence = {"task_id": task.spec.task_id, "claims": [
        {"text": "baseline scored", "evidence_refs": ["physical"]}]}
    (env.dir / "evidence" / "evidence.json").write_text(
        json.dumps(evidence, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    env.record("evidence_attached", {"file": "evidence/evidence.json"})
    (env.dir / "evidence" / "notes.md").write_text("# Notes\n\nfixture evidence\n",
                                                    encoding="utf-8")
    env.record("evidence_attached", {"file": "evidence/notes.md"})
    (env.dir / "paper" / "paper.md").write_text("# report\n", encoding="utf-8")
    (env.dir / "attempts" / "best_program").mkdir(parents=True, exist_ok=True)
    (env.dir / "attempts" / "best_program" / "main.py").write_text(
        'print("1.0")\n', encoding="utf-8")
    env.record("sealed_evaluation_best", {"score": 1.0, "sealed": True})
    env.write_receipt(key=b"fixture-key")
    assert verify_run(env.dir, key=b"fixture-key").ok
    return env.dir


def test_eln_roundtrip_valid_and_deterministic(tmp_path: Path) -> None:
    run_dir = _make_run(tmp_path)
    first = export_eln(run_dir, tmp_path / "a.eln")
    second = export_eln(run_dir, tmp_path / "b.eln")

    # Deterministic bundle hash and byte-identical archive.
    assert first["bundle_sha256"] == second["bundle_sha256"]
    assert first["archive_sha256"] == second["archive_sha256"]
    assert (tmp_path / "a.eln").read_bytes() == (tmp_path / "b.eln").read_bytes()

    report = validate_eln(tmp_path / "a.eln")
    assert report.ok, report.errors
    assert report.bundle_sha256 == first["bundle_sha256"]

    with zipfile.ZipFile(tmp_path / "a.eln") as zf:
        names = set(zf.namelist())
        assert METADATA_NAME in names
        assert PAYLOAD_PREFIX + "manifest.json" in names
        assert PAYLOAD_PREFIX + "events.jsonl" in names
        assert PAYLOAD_PREFIX + "receipt.json" in names
        assert PAYLOAD_PREFIX + "evidence/evidence.json" in names
        assert PAYLOAD_PREFIX + "paper/paper.md" in names
        metadata = json.loads(zf.read(METADATA_NAME))
    assert "@context" in metadata and "@graph" in metadata
    assert "w3id.org/ro/crate/" in metadata["@context"]
    root = next(e for e in metadata["@graph"] if e["@id"] == "./")
    assert "Dataset" in root["@type"]
    file_entities = [e for e in metadata["@graph"] if e.get("@type") == "File"]
    assert file_entities
    for entity in file_entities:
        assert len(entity["sha256"]) == 64
        assert entity["contentSize"] >= 0

    imported = import_eln(tmp_path / "a.eln", tmp_path / "imported")
    assert imported["run"]["chain_verified"] is True
    assert imported["run"]["task_id"] == "circpack-mini"
    assert imported["bundle_sha256"] == first["bundle_sha256"]
    assert [e["path"] for e in imported["evidence"]] == [
        "evidence/evidence.json", "evidence/notes.md"]
    assert verify_run(imported["run_dir"], key=b"fixture-key").ok
    assert (Path(imported["run_dir"]) / "evidence" / "notes.md").read_bytes() == \
        (run_dir / "evidence" / "notes.md").read_bytes()

    third = export_eln(imported["run_dir"], tmp_path / "c.eln")
    assert third["bundle_sha256"] == first["bundle_sha256"]
    assert (tmp_path / "c.eln").read_bytes() == (tmp_path / "a.eln").read_bytes()


def test_rocrate_validator_catches_structural_and_hash_errors(tmp_path: Path) -> None:
    run_dir = _make_run(tmp_path)
    out = export_eln(run_dir, tmp_path / "run.eln")
    with zipfile.ZipFile(out["path"]) as zf:
        metadata = json.loads(zf.read(METADATA_NAME))
        files = {n: zf.read(n) for n in zf.namelist() if n != METADATA_NAME}
    assert validate_rocrate(metadata, files) == []

    bad = copy.deepcopy(metadata)
    bad.pop("@context")
    assert any("@context" in e for e in validate_rocrate(bad, files))

    bad = copy.deepcopy(metadata)
    bad["@graph"].append(copy.deepcopy(bad["@graph"][-1]))
    assert any("duplicate @id" in e for e in validate_rocrate(bad, files))

    bad = copy.deepcopy(metadata)
    file_entity = next(e for e in bad["@graph"] if e.get("@type") == "File")
    file_entity["sha256"] = "0" * 64
    assert any("sha256 mismatch" in e for e in validate_rocrate(bad, files))

    bad = copy.deepcopy(metadata)
    undeclared = dict(files)
    undeclared["payload/evidence/extra.txt"] = b"extra"
    assert any("not described" in e for e in validate_rocrate(bad, undeclared))

    bad = copy.deepcopy(metadata)
    entity = next(e for e in bad["@graph"] if e.get("@type") == "File")
    entity["@id"] = "../escape.txt"
    assert any("unsafe file entity" in e for e in validate_rocrate(bad, files))

    # Archive payload tamper fails validation.
    tampered = tmp_path / "tampered.eln"
    with zipfile.ZipFile(out["path"]) as zin, zipfile.ZipFile(tampered, "w") as zout:
        for name in zin.namelist():
            data = zin.read(name)
            if name == PAYLOAD_PREFIX + "evidence/notes.md":
                data = data + b"tampered"
            zout.writestr(name, data)
    report = validate_eln(tampered)
    assert not report.ok
    assert any("sha256 mismatch" in e for e in report.errors)


def test_import_committed_eln_fixture_and_traversal_rejected(tmp_path: Path) -> None:
    fixture = FIXTURES / "sample-run.eln"
    report = validate_eln(fixture)
    assert report.ok, report.errors
    assert report.anchor_present is False
    assert not validate_eln(fixture, require_anchor=True).ok

    imported = import_eln(fixture, tmp_path / "fixture-import")
    assert imported["run"]["task_id"] == "eln-fixture-task"
    assert imported["run"]["chain_verified"] is True
    assert len(imported["events"]) == 4
    assert [e["path"] for e in imported["evidence"]] == [
        "evidence/evidence.json", "evidence/notes.md"]
    assert imported["bundle_sha256"] == report.bundle_sha256

    reexport = export_eln(imported["run_dir"], tmp_path / "reexport.eln")
    assert reexport["bundle_sha256"] == report.bundle_sha256
    assert (tmp_path / "reexport.eln").read_bytes() == fixture.read_bytes()

    unsafe = tmp_path / "unsafe.eln"
    with zipfile.ZipFile(unsafe, "w") as zf:
        zf.writestr("../escape.txt", b"nope")
    assert not validate_eln(unsafe).ok

    # Chain-invalid run fails closed on import.
    run_dir = _make_run(tmp_path, name="badchain")
    broken = tmp_path / "broken.eln"
    events_path = run_dir / "events.jsonl"
    original = events_path.read_text(encoding="utf-8")
    events_path.write_text(original.replace("task_loaded", "task_tampered", 1),
                           encoding="utf-8")
    export_eln(run_dir, broken)
    with pytest.raises(ValueError, match="chain invalid"):
        import_eln(broken, tmp_path / "broken-import")
    events_path.write_text(original, encoding="utf-8")


def test_anchor_fixture_proofs_verify_offline_and_tamper_fails() -> None:
    bundle = validate_eln(FIXTURES / "sample-run.eln").bundle_sha256
    assert bundle is not None
    for filename, scheme in (
        ("anchor-rfc3161-fixture.json", SCHEME_RFC3161),
        ("anchor-ots-fixture.json", SCHEME_OTS),
    ):
        proof = json.loads((FIXTURES / filename).read_text(encoding="utf-8"))
        result = verify_anchor_proof(proof, bundle)
        assert result.ok, result.errors
        assert result.scheme == scheme
        assert result.verified_by == "fixture-integrity"

        # Wrong bundle binding fails.
        assert not verify_anchor_proof(proof, "0" * 64).ok
        # Absence and malformed proofs fail closed.
        assert not verify_anchor_proof(None, bundle).ok
        assert not verify_anchor_proof(["not", "object"], bundle).ok
        # Tampering any body field breaks the integrity digest and binding.
        for key in ("bundle_sha256", "message_imprint", "message_sha256",
                    "merkle_root", "ops", "tsa"):
            if key not in proof:
                continue
            tampered = copy.deepcopy(proof)
            tampered[key] = "f" * 64 if key != "ops" else [{"op": "sha256"}]
            assert not verify_anchor_proof(tampered, bundle).ok, key
        # Unknown scheme fails closed.
        unknown = copy.deepcopy(proof)
        unknown["scheme"] = "unknown"
        assert not verify_anchor_proof(unknown, bundle).ok

    # HMAC signing hook: verify with matching key, fail on wrong/missing key.
    key = b"anchor-fixture-key"
    signed = make_rfc3161_fixture(bundle, hmac_key=key)
    assert verify_anchor_proof(signed, bundle, hmac_key=key).verified_by == "hmac-verified"
    assert not verify_anchor_proof(signed, bundle).ok
    assert not verify_anchor_proof(signed, bundle, hmac_key=b"wrong").ok
    tampered_sig = copy.deepcopy(signed)
    tampered_sig["serial"] = "9999"
    assert not verify_anchor_proof(tampered_sig, bundle, hmac_key=key).ok

    # OTS ops chain: tampering an op invalidates the recomputed root.
    ots = make_ots_fixture(bundle)
    tampered_ops = copy.deepcopy(ots)
    tampered_ops["ops"] = [{"op": "sha256"}]
    assert not verify_anchor_proof(tampered_ops, bundle).ok


def test_export_with_anchor_hook_and_tamper_fails(tmp_path: Path) -> None:
    run_dir = _make_run(tmp_path)
    for scheme in ("rfc3161", "ots"):
        provider = make_fixture_anchor(scheme, gen_time="2026-01-01T00:00:00Z") \
            if scheme == "rfc3161" else make_fixture_anchor(scheme)
        out = tmp_path / f"anchored-{scheme}.eln"
        result = export_eln(run_dir, out, anchor_provider=provider)
        assert result["anchor_scheme"] in (SCHEME_RFC3161, SCHEME_OTS)
        report = validate_eln(out, require_anchor=True)
        assert report.ok, report.errors
        assert report.anchor_present is True and report.anchor_ok is True

        imported = import_eln(out, tmp_path / f"imported-{scheme}", require_anchor=True)
        assert imported["anchor_proof"]["scheme"] == result["anchor_scheme"]
        assert verify_anchor_proof(imported["anchor_proof"], result["bundle_sha256"]).ok

    # Tamper anchor proof inside archive -> validation fails closed.
    anchored = tmp_path / "anchored-ots.eln"
    tampered = tmp_path / "tampered-anchor.eln"
    with zipfile.ZipFile(anchored) as zin, zipfile.ZipFile(tampered, "w") as zout:
        for name in zin.namelist():
            data = zin.read(name)
            if name == ANCHOR_NAME:
                proof = json.loads(data)
                proof["merkle_root"] = "0" * 64
                data = json.dumps(proof, sort_keys=True).encode("utf-8")
            zout.writestr(name, data)
    report = validate_eln(tampered, require_anchor=True)
    assert not report.ok
    assert report.anchor_ok is False
    assert any("anchor" in e for e in report.errors)
    with pytest.raises(ValueError, match="invalid .eln archive"):
        import_eln(tampered, tmp_path / "tampered-import", require_anchor=True)


def test_cli_eln_commands(tmp_path: Path, capsys) -> None:
    run_dir = _make_run(tmp_path)
    out = tmp_path / "cli.eln"
    assert cli.main(["export-eln", str(run_dir), "--out", str(out), "--anchor", "ots"]) == 0
    exported = json.loads(capsys.readouterr().out)
    assert exported["anchor_scheme"] == SCHEME_OTS
    bundle = exported["bundle_sha256"]

    assert cli.main(["validate-eln", str(out), "--require-anchor"]) == 0
    validated = json.loads(capsys.readouterr().out)
    assert validated["ok"] is True and validated["anchor_ok"] is True

    imported_dir = tmp_path / "cli-import"
    assert cli.main(["import-eln", str(out), "--out", str(imported_dir),
                     "--require-anchor"]) == 0
    imported = json.loads(capsys.readouterr().out)
    assert imported["run"]["chain_verified"] is True
    assert imported["bundle_sha256"] == bundle

    proof_path = tmp_path / "proof.json"
    proof_path.write_text(json.dumps(make_ots_fixture(bundle)), encoding="utf-8")
    assert cli.main(["verify-anchor", str(proof_path), "--bundle-sha256", bundle]) == 0
    assert json.loads(capsys.readouterr().out)["ok"] is True
    assert cli.main(["verify-anchor", str(proof_path), "--bundle-sha256", "0" * 64]) == 1
    assert json.loads(capsys.readouterr().out)["ok"] is False
