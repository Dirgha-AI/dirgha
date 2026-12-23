"""SC2 receipt unification + trust store: frozen vectors and fail-closed gates.

Covers: one canonical verifier across canonical/labs/contextdesk/core
dialects, key_id trust store with revocation, strict ingest profile rejecting
HMAC-only and unsigned/chain-only receipts, replay/forgery/wrong-key failure,
and never trusting an envelope-embedded public key.
"""

from __future__ import annotations

import base64
import copy
import json
from pathlib import Path

import pytest

from dirgha_science.receipts import (
    FORMAT_CANONICAL,
    FORMAT_CONTEXTDESK,
    FORMAT_CORE,
    FORMAT_LABS,
    PROFILE_INGEST,
    RECEIPT_SCHEMA,
    ReplayGuard,
    derive_key_id,
    detect_format,
    public_key_bytes,
    sign_receipt,
    verify_for_ingest,
    verify_receipt,
)
from dirgha_science.trust_store import (
    TRUST_STORE_SCHEMA,
    TrustStore,
    TrustStoreError,
)
from dirgha_science.labs.receipt_bridge import verify_any

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "tests" / "fixtures" / "receipts" / "vectors.json"
RECEIPT_SCHEMA_PATH = ROOT / "dirgha_science" / "schema" / "receipt.schema.json"
TRUST_SCHEMA_PATH = ROOT / "dirgha_science" / "schema" / "trust-store.schema.json"


@pytest.fixture()
def vectors() -> dict:
    return json.loads(FIXTURE.read_text(encoding="utf-8"))


@pytest.fixture()
def store(vectors) -> TrustStore:
    return TrustStore.from_dict(vectors["trust_store"])


@pytest.fixture()
def fixed_key():
    crypto = pytest.importorskip("cryptography.hazmat.primitives.asymmetric.ed25519")
    return crypto.Ed25519PrivateKey.from_private_bytes(b"\x11" * 32)


# --- frozen vectors ---------------------------------------------------------


def test_frozen_vectors_ingest_profile(vectors, store) -> None:
    for name, expected in vectors["expected_ingest"].items():
        receipt = vectors["receipts"][name]
        result = verify_for_ingest(receipt, store)
        assert result.ok is expected["ok"], (name, result)
        assert result.reason == expected["reason"], (name, result)
        assert result.format == expected["format"], (name, result)
        if "key_id" in expected:
            assert result.key_id == expected["key_id"], (name, result)


def test_frozen_vectors_default_profile(vectors, store) -> None:
    receipts = vectors["receipts"]
    hmac_key = vectors["hmac_key"].encode("ascii")

    for name, fmt in (
        ("canonical_ok", FORMAT_CANONICAL),
        ("labs_ok", FORMAT_LABS),
        ("contextdesk_ok", FORMAT_CONTEXTDESK),
        ("core_ed25519_ok", FORMAT_CORE),
    ):
        result = verify_receipt(receipts[name], trust_store=store)
        assert result.ok is True, (name, result)
        assert result.format == fmt
        assert result.trust == "ed25519-verified"
        assert result.receipt_sha256 and len(result.receipt_sha256) == 64

    hmac_result = verify_receipt(receipts["core_hmac_ok"], hmac_key=hmac_key)
    assert hmac_result.ok is True
    assert hmac_result.reason == "ok"
    assert hmac_result.trust == "hmac-verified"

    unsigned = verify_receipt(receipts["core_unsigned"])
    assert unsigned.ok is False
    assert unsigned.reason == "unsigned_dev_not_trusted"
    allowed = verify_receipt(receipts["core_unsigned"], allow_unsigned=True)
    assert allowed.ok is True
    assert allowed.reason == "unsigned_allowed"
    assert allowed.trust == "chain-only"


def test_frozen_canonical_vector_is_deterministic(fixed_key, vectors) -> None:
    stored = vectors["receipts"]["canonical_ok"]
    rebuilt = sign_receipt(
        stored["payload"],
        fixed_key,
        key_id="canonical-2026-01",
        kind="run-record",
        nonce="00112233445566778899aabbccddeeff",
        issued_at="2026-12-19T00:00:00Z",
    )
    assert rebuilt == stored
    assert stored["schema"] == RECEIPT_SCHEMA
    assert "public_key" not in stored
    assert derive_key_id(fixed_key.public_key()) == derive_key_id(
        public_key_bytes(fixed_key.public_key())
    )


def test_schema_files_validate_frozen_artifacts(vectors) -> None:
    jsonschema = pytest.importorskip("jsonschema")
    receipt_schema = json.loads(RECEIPT_SCHEMA_PATH.read_text(encoding="utf-8"))
    trust_schema = json.loads(TRUST_SCHEMA_PATH.read_text(encoding="utf-8"))
    jsonschema.validate(vectors["receipts"]["canonical_ok"], receipt_schema)
    jsonschema.validate(vectors["trust_store"], trust_schema)

    # Canonical receipts forbid extra members, including an embedded key.
    with_embedded = {
        **vectors["receipts"]["canonical_ok"],
        "public_key": base64.b64encode(b"\x66" * 32).decode("ascii"),
    }
    with pytest.raises(jsonschema.ValidationError):
        jsonschema.validate(with_embedded, receipt_schema)


# --- bridge + ingest profile -------------------------------------------------


def test_bridge_uses_canonical_verifier_with_trust_store(vectors, store) -> None:
    receipts = vectors["receipts"]
    assert verify_any(
        receipts["canonical_ok"], trust_store=store, profile=PROFILE_INGEST
    ) == {"ok": True, "format": "canonical", "reason": "ok"}
    assert verify_any(
        receipts["labs_ok"], trust_store=store, profile=PROFILE_INGEST
    ) == {"ok": True, "format": "labs", "reason": "ok"}
    assert verify_any(
        receipts["contextdesk_ok"], trust_store=store, profile=PROFILE_INGEST
    ) == {"ok": True, "format": "contextdesk", "reason": "ok"}
    assert verify_any(
        receipts["core_ed25519_ok"], trust_store=store, profile=PROFILE_INGEST
    ) == {"ok": True, "format": "core", "reason": "ok"}

    assert verify_any(
        receipts["core_hmac_ok"], trust_store=store, profile=PROFILE_INGEST
    ) == {"ok": False, "format": "core", "reason": "hmac_not_allowed"}
    assert verify_any(
        receipts["core_unsigned"], trust_store=store, profile=PROFILE_INGEST
    ) == {"ok": False, "format": "core", "reason": "chain_only_not_allowed"}


def test_ingest_rejects_hmac_and_chain_only_despite_allowances(vectors, store) -> None:
    receipts = vectors["receipts"]
    hmac_key = vectors["hmac_key"].encode("ascii")
    hmac_result = verify_receipt(
        receipts["core_hmac_ok"],
        trust_store=store,
        hmac_key=hmac_key,
        allow_unsigned=True,
        profile=PROFILE_INGEST,
    )
    assert hmac_result.ok is False
    assert hmac_result.reason == "hmac_not_allowed"

    unsigned_result = verify_receipt(
        receipts["core_unsigned"],
        trust_store=store,
        allow_unsigned=True,
        profile=PROFILE_INGEST,
    )
    assert unsigned_result.ok is False
    assert unsigned_result.reason == "chain_only_not_allowed"

    bridge = verify_any(
        receipts["core_hmac_ok"],
        trust_store=store,
        core_hmac_key=hmac_key,
        allow_unsigned=True,
        profile=PROFILE_INGEST,
    )
    assert bridge["ok"] is False


def test_ingest_requires_trust_store(vectors) -> None:
    canonical = vectors["receipts"]["canonical_ok"]
    assert verify_for_ingest(canonical, None).reason == "trust_store_required"
    assert verify_receipt(canonical).reason == "trust_store_required"
    assert (
        verify_receipt(canonical, profile=PROFILE_INGEST).reason
        == "trust_store_required"
    )
    # A store-less default call still cannot invent an anchor for a canonical
    # receipt; only an explicit store or pinned public key can.
    assert verify_receipt(canonical).ok is False


# --- no envelope-embedded key trusted ---------------------------------------


def test_no_envelope_embedded_key_trusted(vectors, store) -> None:
    receipts = vectors["receipts"]
    attacker = receipts["labs_attacker_embedded_key"]

    # Without a trust store the canonical verifier refuses the embedded key.
    bare = verify_receipt(attacker)
    assert bare.ok is False
    assert bare.reason == "trust_store_required"

    # With a trust store the attacker key is not registered, so it fails.
    rejected = verify_for_ingest(attacker, store)
    assert rejected.ok is False
    assert rejected.reason == "untrusted_key"

    # A canonical receipt cannot smuggle an embedded key at all.
    smuggled = {
        **receipts["canonical_ok"],
        "public_key": attacker["public_key"],
    }
    assert verify_for_ingest(smuggled, store).reason in (
        "malformed_receipt",
        "unknown_format",
    )

    # Claiming a trusted key_id while signing with another key fails.
    forged = receipts["canonical_forged_wrong_key"]
    forged_result = verify_for_ingest(forged, store)
    assert forged_result.ok is False
    assert forged_result.reason == "signature_invalid"


def test_legacy_embedded_key_cannot_override_store_pin(vectors, store) -> None:
    labs_ok = vectors["receipts"]["labs_ok"]
    attacker = vectors["receipts"]["labs_attacker_embedded_key"]
    # Explicit pinned key must be the signer's key, not the embedded one.
    assert verify_receipt(labs_ok, public_key=labs_ok["public_key"]).ok is True
    assert verify_receipt(attacker, public_key=labs_ok["public_key"]).ok is False
    # Trust store pinning rejects a swapped embedded key.
    swapped = copy.deepcopy(labs_ok)
    swapped["public_key"] = attacker["public_key"]
    assert verify_for_ingest(swapped, store).reason in (
        "untrusted_key",
        "labs_verification_failed",
    )


# --- replay, forgery, wrong key ---------------------------------------------


def test_replay_guard_rejects_replay_and_persists(tmp_path, vectors, store) -> None:
    canonical = vectors["receipts"]["canonical_ok"]
    guard_path = tmp_path / "replay.json"
    guard = ReplayGuard(path=guard_path)
    first = verify_for_ingest(canonical, store, replay_guard=guard)
    assert first.ok is True
    replayed = verify_for_ingest(canonical, store, replay_guard=guard)
    assert replayed.ok is False
    assert replayed.reason == "replay_detected"

    # Persistence survives a new guard instance.
    reloaded = ReplayGuard(path=guard_path)
    assert verify_for_ingest(canonical, store, replay_guard=reloaded).reason == (
        "replay_detected"
    )

    # A different receipt (fresh nonce) is accepted.
    other = sign_receipt(
        canonical["payload"],
        pytest.importorskip("cryptography.hazmat.primitives.asymmetric.ed25519").Ed25519PrivateKey.from_private_bytes(b"\x11" * 32),
        key_id="canonical-2026-01",
        kind="run-record",
        nonce="aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        issued_at="2026-12-19T00:00:01Z",
    )
    assert verify_for_ingest(other, store, replay_guard=reloaded).ok is True

    # Replaying a legacy labs receipt is rejected too.
    labs_guard = ReplayGuard()
    labs = vectors["receipts"]["labs_ok"]
    assert verify_for_ingest(labs, store, replay_guard=labs_guard).ok is True
    assert (
        verify_for_ingest(labs, store, replay_guard=labs_guard).reason
        == "replay_detected"
    )


def test_expected_binding_and_replay_order(vectors, store) -> None:
    canonical = vectors["receipts"]["canonical_ok"]
    guard = ReplayGuard()
    mismatch = verify_for_ingest(
        canonical, store, replay_guard=guard, expected={"run_id": "other-run"}
    )
    assert mismatch.ok is False
    assert mismatch.reason == "expected_mismatch"
    # A failed expected check must not consume the replay token.
    assert verify_for_ingest(
        canonical, store, replay_guard=guard, expected={"run_id": "run-frozen-1"}
    ).ok is True

    labs = vectors["receipts"]["labs_ok"]
    assert verify_for_ingest(labs, store, expected={"job_id": "job-frozen-1"}).ok
    assert (
        verify_for_ingest(labs, store, expected={"job_id": "wrong"}).reason
        == "expected_mismatch"
    )
    core = vectors["receipts"]["core_ed25519_ok"]
    assert verify_for_ingest(core, store, expected={"task_id": "circpack-mini"}).ok
    assert (
        verify_for_ingest(core, store, expected={"task_id": "other"}).reason
        == "expected_mismatch"
    )


def test_forgery_tamper_and_wrong_key_fail(vectors, store) -> None:
    receipts = vectors["receipts"]
    for name in (
        "canonical_tampered_payload",
        "canonical_tampered_signature",
        "canonical_forged_wrong_key",
        "labs_attacker_embedded_key",
        "core_ed25519_tampered",
    ):
        assert verify_for_ingest(receipts[name], store).ok is False, name

    # Wrong explicit public key fails closed.
    from dirgha_science import signing

    _, other_pub_pem = signing.generate_keypair()
    assert (
        verify_receipt(
            receipts["core_ed25519_ok"], public_key=other_pub_pem
        ).reason
        == "core_signature_invalid"
    )
    assert (
        verify_receipt(
            receipts["labs_ok"], public_key=b"\x00" * 32
        ).reason
        == "labs_verification_failed"
    )


def test_unknown_key_id_and_key_id_mismatch(vectors, store) -> None:
    receipt = copy.deepcopy(vectors["receipts"]["canonical_ok"])
    # Re-sign under an unregistered key_id so the signature itself is valid.
    key = pytest.importorskip(
        "cryptography.hazmat.primitives.asymmetric.ed25519"
    ).Ed25519PrivateKey.from_private_bytes(b"\x11" * 32)
    unknown = sign_receipt(
        receipt["payload"], key, key_id="not-in-store", kind="run-record",
        nonce=receipt["nonce"], issued_at=receipt["issued_at"],
    )
    assert verify_for_ingest(unknown, store).reason == "unknown_key_id"
    assert (
        verify_receipt(unknown, public_key=key.public_key()).ok is True
    )
    assert (
        verify_for_ingest(unknown, store).reason == "unknown_key_id"
    )
    assert (
        verify_receipt(
            vectors["receipts"]["canonical_ok"],
            trust_store=store,
            key_id="labs-2026-01",
        ).reason
        == "key_id_mismatch"
    )


# --- trust store + revocation ------------------------------------------------


def test_revocation_blocks_verification_all_formats(vectors, store) -> None:
    receipts = vectors["receipts"]
    assert verify_for_ingest(receipts["canonical_ok"], store).ok is True
    assert verify_for_ingest(receipts["labs_ok"], store).ok is True
    assert verify_for_ingest(receipts["contextdesk_ok"], store).ok is True
    assert verify_for_ingest(receipts["core_ed25519_ok"], store).ok is True

    store.revoke("canonical-2026-01", at="2026-12-19T01:00:00Z", reason="rotated")
    store.revoke("labs-2026-01", at="2026-12-19T01:00:00Z", reason="rotated")
    store.revoke("contextdesk-2026-01", at="2026-12-19T01:00:00Z", reason="rotated")
    store.revoke("core-2026-01", at="2026-12-19T01:00:00Z", reason="rotated")

    for name in ("canonical_ok", "labs_ok", "contextdesk_ok", "core_ed25519_ok"):
        result = verify_for_ingest(receipts[name], store)
        assert result.ok is False, name
        assert result.reason == "key_revoked", (name, result)
        assert result.key_id is not None


def test_revoked_key_in_fixture_blocked(vectors, store) -> None:
    assert (
        verify_for_ingest(vectors["receipts"]["canonical_revoked_key"], store).reason
        == "key_revoked"
    )
    assert (
        verify_for_ingest(vectors["receipts"]["labs_revoked_key"], store).reason
        == "key_revoked"
    )


def test_trust_store_roundtrip_and_validation(tmp_path, vectors) -> None:
    store = TrustStore.from_dict(vectors["trust_store"])
    assert len(store) == 5
    assert "canonical-2026-01" in store
    assert store.lookup("revoked-2026-01").revoked is True
    assert store.lookup("missing") is None
    assert len(store.active_keys()) == 4

    path = tmp_path / "trust.json"
    store.revoke("canonical-2026-01", reason="test")
    store.save(path)
    loaded = TrustStore.from_file(path)
    assert loaded.lookup("canonical-2026-01").revoked is True
    assert loaded.lookup("canonical-2026-01").revocation_reason == "test"
    assert loaded.to_dict()["schema"] == TRUST_STORE_SCHEMA

    crypto = pytest.importorskip(
        "cryptography.hazmat.primitives.asymmetric.ed25519"
    )
    key = crypto.Ed25519PrivateKey.generate()
    other = crypto.Ed25519PrivateKey.generate()
    fresh = TrustStore()
    fresh.add_key("k1", key.public_key())
    fresh.add_key(
        "k2", base64.b64encode(other.public_key().public_bytes_raw()).decode("ascii")
    )
    # duplicate public key material rejected even under a new key_id
    with pytest.raises(TrustStoreError):
        fresh.add_key("k3", key.public_key())
    with pytest.raises(TrustStoreError):
        fresh.add_key("k1", b"\x01" * 32)
    with pytest.raises(TrustStoreError):
        fresh.revoke("unknown")
    with pytest.raises(TrustStoreError):
        TrustStore.from_dict({"schema": "wrong", "keys": []})
    with pytest.raises(TrustStoreError):
        TrustStore.from_dict(
            {"schema": TRUST_STORE_SCHEMA, "keys": [{"key_id": "x"}]}
        )
    with pytest.raises(TrustStoreError):
        TrustStore.from_dict(
            {
                "schema": TRUST_STORE_SCHEMA,
                "keys": [
                    {
                        "key_id": "x",
                        "algorithm": "Ed25519",
                        "public_key": "not-base64",
                        "status": "active",
                    }
                ],
            }
        )


def test_core_envelope_verify_with_trust_store(tmp_path) -> None:
    pytest.importorskip("cryptography")
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    from dirgha_science.envelope import RunEnvelope, verify_run

    class _Spec:
        task_id = "frozen-task"
        version = "0.1.0"

    class _Task:
        spec = _Spec()

        def hashes(self):
            return {
                "task_sha256": "a" * 64,
                "evaluator_sha256": "b" * 64,
                "spec_sha256": "c" * 64,
            }

    private_key = Ed25519PrivateKey.from_private_bytes(b"\x44" * 32)
    env = RunEnvelope(tmp_path / "run", _Task(), agent="frozen-agent", model="frozen-model")
    env.record("task_loaded", {"ok": True})
    env.write_receipt(ed25519_key=private_key)

    store = TrustStore()
    store.add_key("core-2026-01", private_key.public_key())
    report = verify_run(env.dir, trust_store=store)
    assert report.ok is True, report.errors
    assert report.trust == "ed25519-verified"
    assert report.key_id == "core-2026-01"
    assert report.to_dict()["key_id"] == "core-2026-01"

    from dirgha_science import cli

    store_path = tmp_path / "trust-store.json"
    store.save(store_path)
    assert cli.main(
        ["verify", str(env.dir), "--trust-store", str(store_path)]
    ) == 0

    # Revocation blocks core run verification (API and CLI).
    store.revoke("core-2026-01")
    revoked = verify_run(env.dir, trust_store=store)
    assert revoked.ok is False
    assert "key_revoked" in revoked.errors
    store.save(store_path)
    assert cli.main(
        ["verify", str(env.dir), "--trust-store", str(store_path)]
    ) == 1

    # Default verify without any trust anchor stays chain-only, unchanged.
    plain = verify_run(env.dir)
    assert plain.ok is True
    assert plain.trust == "chain-only"
    assert "key_id" not in plain.to_dict()
