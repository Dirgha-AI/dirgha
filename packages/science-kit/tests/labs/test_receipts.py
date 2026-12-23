"""Tests for trust_plane.receipts: canonical JSON, Attestation, Ed25519 receipts.

Canonical-JSON and Attestation tests need no third-party packages. The
Ed25519 tests skip cleanly (via ``pytest.importorskip`` in the fixture) when
``cryptography`` is absent; receipts.py imports it lazily for the same reason.
"""

from __future__ import annotations

import base64
import copy

import pytest

from dirgha_science.labs.receipts import (
    Attestation,
    attestation_from_receipt,
    canonical_json,
    payload_sha256,
    sha256_hex,
    sign_attestation,
    sign_receipt,
    verify_receipt,
)

RESULT_SHA256 = "a" * 64


def _attestation() -> Attestation:
    return Attestation(
        job_id="job-1",
        image_digest="sha256:" + "b" * 64,
        provider="local-process",
        result_sha256=RESULT_SHA256,
        verdict="passed",
    )


@pytest.fixture()
def private_key():
    crypto = pytest.importorskip(
        "cryptography", reason="Ed25519 receipts require cryptography"
    )
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    assert crypto is not None
    return Ed25519PrivateKey.generate()


@pytest.fixture()
def other_private_key(private_key):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    return Ed25519PrivateKey.generate()


# --- canonical JSON / hashing (no cryptography needed) ----------------------


def test_canonical_json_sorts_keys_and_compacts() -> None:
    assert canonical_json({"b": 2, "a": 1}) == b'{"a":1,"b":2}'
    # Key order (including nested) must not affect the encoding.
    left = {"z": {"y": 1, "x": 2}, "a": [3, 2]}
    right = {"a": [3, 2], "z": {"x": 2, "y": 1}}
    assert canonical_json(left) == canonical_json(right) == b'{"a":[3,2],"z":{"x":2,"y":1}}'


def test_canonical_json_unicode_is_utf8_not_escaped() -> None:
    assert canonical_json({"note": "café"}) == '{"note":"café"}'.encode("utf-8")


def test_hashes_bind_the_payload() -> None:
    payload = _attestation().to_dict()
    digest = sha256_hex(canonical_json(payload))
    assert digest == payload_sha256(payload)
    assert len(digest) == 64
    tampered = {**payload, "verdict": "failed"}
    assert payload_sha256(tampered) != digest


# --- Attestation roundtrip / validation (no cryptography needed) ------------


def test_attestation_roundtrip() -> None:
    attestation = _attestation()
    as_dict = attestation.to_dict()
    assert as_dict == {
        "job_id": "job-1",
        "image_digest": "sha256:" + "b" * 64,
        "provider": "local-process",
        "result_sha256": RESULT_SHA256,
        "verdict": "passed",
    }
    assert Attestation.from_dict(as_dict) == attestation
    assert Attestation.from_dict(attestation.to_dict()).to_dict() == as_dict


def test_attestation_from_dict_rejects_missing_and_unknown_keys() -> None:
    as_dict = _attestation().to_dict()
    with pytest.raises(ValueError):
        Attestation.from_dict({k: v for k, v in as_dict.items() if k != "verdict"})
    with pytest.raises(ValueError):
        Attestation.from_dict({**as_dict, "unexpected": "x"})


def test_attestation_rejects_empty_fields_and_bad_result_hash() -> None:
    base = _attestation().to_dict()
    for field in base:
        with pytest.raises(ValueError):
            Attestation.from_dict({**base, field: ""})
    with pytest.raises(ValueError):
        Attestation.from_dict({**base, "result_sha256": "not-hex"})
    with pytest.raises(ValueError):
        Attestation.from_dict({**base, "result_sha256": "A" * 64})


# --- Ed25519 sign / verify (skipped without cryptography) -------------------


def test_sign_and_verify_attestation_receipt(private_key) -> None:
    attestation = _attestation()
    receipt = sign_attestation(attestation, private_key)
    assert receipt["algorithm"] == "Ed25519"
    assert len(base64.b64decode(receipt["signature"])) == 64
    assert len(base64.b64decode(receipt["public_key"])) == 32
    # The signed payload binds the attestation by hash.
    assert receipt["payload"]["payload_sha256"] == payload_sha256(attestation.to_dict())
    assert verify_receipt(receipt) is True
    assert attestation_from_receipt(receipt) == attestation


def test_sign_receipt_accepts_attestation_or_mapping(private_key) -> None:
    attestation = _attestation()
    from_object = sign_receipt(attestation, private_key)
    from_mapping = sign_receipt(attestation.to_dict(), private_key)
    # Ed25519 is deterministic: same payload + key -> identical receipt.
    assert from_object == from_mapping
    assert verify_receipt(from_mapping) is True


def test_tampered_payload_fails_verification(private_key) -> None:
    receipt = sign_attestation(_attestation(), private_key)
    tampered = copy.deepcopy(receipt)
    tampered["payload"]["verdict"] = "failed"
    assert verify_receipt(tampered) is False
    # Tampering with the stored hash itself also fails closed.
    tampered_hash = copy.deepcopy(receipt)
    tampered_hash["payload"]["payload_sha256"] = "0" * 64
    assert verify_receipt(tampered_hash) is False
    with pytest.raises(ValueError):
        attestation_from_receipt(tampered_hash)


def test_tampered_signature_and_wrong_key_fail(private_key, other_private_key) -> None:
    receipt = sign_attestation(_attestation(), private_key)
    bad_sig = copy.deepcopy(receipt)
    bad_sig["signature"] = base64.b64encode(b"\x00" * 64).decode("ascii")
    assert verify_receipt(bad_sig) is False

    wrong_embedded = copy.deepcopy(receipt)
    wrong_embedded["public_key"] = base64.b64encode(
        other_private_key.public_key().public_bytes_raw()
    ).decode("ascii")
    assert verify_receipt(wrong_embedded) is False


def test_pinned_public_key(private_key, other_private_key) -> None:
    receipt = sign_attestation(_attestation(), private_key)
    raw_public = private_key.public_key().public_bytes_raw()
    assert verify_receipt(receipt, public_key=raw_public) is True
    assert verify_receipt(receipt, public_key=private_key.public_key()) is True
    other_raw = other_private_key.public_key().public_bytes_raw()
    assert verify_receipt(receipt, public_key=other_raw) is False


def test_malformed_receipts_fail_closed(private_key) -> None:
    receipt = sign_attestation(_attestation(), private_key)
    assert verify_receipt({}) is False
    assert verify_receipt(None) is False
    assert verify_receipt({"payload": receipt["payload"]}) is False
    garbage_b64 = copy.deepcopy(receipt)
    garbage_b64["signature"] = "not base64!!"
    assert verify_receipt(garbage_b64) is False
    garbage_key = copy.deepcopy(receipt)
    garbage_key["public_key"] = "not base64!!"
    assert verify_receipt(garbage_key) is False


def test_sign_rejects_reserved_payload_keys(private_key) -> None:
    with pytest.raises(ValueError):
        sign_receipt({"payload_sha256": "x" * 64}, private_key)
    with pytest.raises(ValueError):
        sign_receipt({"algorithm": "Ed25519"}, private_key)


def test_sign_accepts_raw_private_key_bytes(private_key) -> None:
    raw_private = private_key.private_bytes_raw()
    receipt = sign_receipt(_attestation().to_dict(), raw_private)
    assert receipt == sign_attestation(_attestation(), private_key)
    assert verify_receipt(receipt) is True


def test_unicode_payload_signs_and_verifies(private_key) -> None:
    receipt = sign_receipt({"job_id": "job-ü-1", "verdict": "passée"}, private_key)
    assert verify_receipt(receipt) is True
