import json, os, subprocess, sys
from pathlib import Path

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "src"
sys.path.insert(0, str(SRC))

from dag_ctl import db, evidence  # noqa: E402

REPO = "00000000-0000-4000-8000-000000000001"
IMAGE = "a" * 64
SHA = "sha256:" + "1" * 64


def run_cli(state_dir, *args):
    env = {**os.environ, "PYTHONPATH": str(SRC)}
    proc = subprocess.run([sys.executable, "-m", "dag_ctl", "--state-dir", str(state_dir), "--json", *args], capture_output=True, text=True, env=env)
    return proc.returncode, (json.loads(proc.stdout) if proc.stdout.strip() else None)


def ok(state_dir, *args):
    code, payload = run_cli(state_dir, *args)
    assert code == 0 and payload and payload["ok"] is True, payload
    return payload["result"]


def err(state_dir, *args):
    code, payload = run_cli(state_dir, *args)
    assert code != 0 and payload and payload["ok"] is False, payload
    return payload["error"]


@pytest.fixture()
def state(tmp_path):
    state_dir = tmp_path / "state"
    db.migrate(state_dir)
    node = {
        "id": "evidence.node", "title": "evidence", "kind": "build", "inputs": {}, "outputs": {}, "depends_on": [],
        "lease_scope_paths": [{"repo_id": REPO, "path": "evidence/scope/"}], "owner_kind": "crew", "priority": "P1", "wave": "A",
        "state": "queued", "expected_outputs": ["diff"],
        "execution": {"image_sha256": IMAGE, "argv": ["run"], "egress_allowlist": []},
    }
    node_file = tmp_path / "node.json"
    node_file.write_text(json.dumps(node))
    with db.session(state_dir) as conn:
        from dag_ctl import imports
        imports.import_node(conn, node)
    private = Ed25519PrivateKey.generate()
    pub_hex = private.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
    key_file = tmp_path / "worker.key"
    key_file.write_text(private.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption()).hex())
    return {"dir": state_dir, "tmp": tmp_path, "private": private, "pub_hex": pub_hex, "key_file": key_file}


def spec(state, **overrides):
    content = state["tmp"] / "output.txt"
    content.write_bytes(b"fleet worker output: patched 2 files\n")
    doc = {
        "root_dag_id": "root-ev", "node_id": "evidence.node", "node_version": 1, "attempt_id": "attempt-1", "epoch": 1,
        "kind": "other", "base_tree_sha256": SHA, "head_git_commit": "a" * 40, "patch_sha256": SHA,
        "toolchain_sha256": SHA, "image_sha256": SHA, "sandbox_attestation_sha256": SHA,
        "command": "dirgha fleet worker", "producer_did": "did:key:" + state["pub_hex"],
        "before_fixture": {"source_sha256": SHA, "expected_failing_before": "before-failing", "passing_after": "after-passing"},
        "result": "pass", "stream_path": str(content), "private_key_path": str(state["key_file"]), "signer_key_id": "worker-1",
    }
    doc.update(overrides)
    path = state["tmp"] / "spec.json"
    path.write_text(json.dumps(doc))
    return path


def test_seal_verify_and_list_evidence_chain(state):
    sealed = ok(state["dir"], "evidence", "seal", "--file", str(spec(state)))
    assert sealed["evidence_id"].startswith("evidence-") and sealed["kind"] == "other" and sealed["result"] == "pass" and sealed["producer_did"].startswith("did:key:")
    listed = ok(state["dir"], "evidence", "list", "--root", "root-ev")
    assert [item["evidence_id"] for item in listed["evidence"]] == [sealed["evidence_id"]]
    assert listed["evidence"][0]["signer_key_id"] == "worker-1"
    verified = ok(state["dir"], "evidence", "verify", "--root", "root-ev", "--evidence", sealed["evidence_id"], "--signer-key-id", "worker-1", "--pubkey-hex", state["pub_hex"])
    assert verified["verified"] is True and verified["content_sha256"] == sealed["content_sha256"]
    receipts = ok(state["dir"], "evidence", "list", "--root", "root-ev", "--node", "evidence.node")
    assert len(receipts["evidence"]) == 1 and ok(state["dir"], "evidence", "list", "--root", "root-ev", "--node", "missing.node")["evidence"] == []


def test_wrong_key_and_tampered_spec_are_refused(state):
    sealed = ok(state["dir"], "evidence", "seal", "--file", str(spec(state)))
    wrong = err(state["dir"], "evidence", "verify", "--root", "root-ev", "--evidence", sealed["evidence_id"], "--signer-key-id", "worker-1", "--pubkey-hex", "0" * 64)
    assert wrong["code"] == "invalid_evidence_signature"
    bad = spec(state, unknown_field="nope")
    assert err(state["dir"], "evidence", "seal", "--file", str(bad))["code"] == "validation_error"
    missing = spec(state, stream_path=str(state["tmp"] / "absent.txt"))
    assert err(state["dir"], "evidence", "seal", "--file", str(missing))["code"] == "validation_error"


def test_sealed_evidence_body_matches_contract(state):
    created = evidence.generate_key()
    pub_hex = created[1]
    sealed = ok(state["dir"], "evidence", "seal", "--file", str(spec(state)))
    with db.session(state["dir"]) as conn:
        row = evidence.get_evidence(conn, "root-ev", sealed["evidence_id"])
    body = row["body"]
    assert body["schema"] == "dirgha.evidence/v1" and body["schema"] == evidence.EVIDENCE_SCHEMA["properties"]["schema"]["const"]
    assert evidence.verify_canonical(state["pub_hex"], evidence.unsigned(body), body["signature"]) is True
    assert len(pub_hex) == 64 and body["producer_did"] == "did:key:" + state["pub_hex"]
