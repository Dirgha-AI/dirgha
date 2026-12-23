"""Tests for labs.receipt_bridge: format detection + fail-closed dispatch.

Labs receipts are produced with raw Ed25519 key bytes via
``labs.receipts.sign_receipt``; core receipts are produced through the
``dirgha_science.signing`` API (PEM keypair, ``sign``/hex) mirroring the
``ed25519-v1`` branch of ``envelope.RunEnvelope.write_receipt``, plus a
hand-built ``hmac-sha256-dev`` receipt mirroring ``envelope._sign``.
Unsigned/unknown-format tests need no crypto and always run; signed
tests skip cleanly without ``cryptography``.
"""

from __future__ import annotations

import copy
import hashlib
import hmac

import pytest

from dirgha_science import signing
from dirgha_science.labs.receipt_bridge import detect_format, verify_any
from dirgha_science.labs.receipts import sign_receipt

HEAD_HASH = hashlib.sha256(b"bridge-test-manifest").hexdigest()
MANIFEST_SHA256 = hashlib.sha256(b"bridge-test-receipt").hexdigest()
HMAC_KEY = b"bridge-test-hmac-key"


@pytest.fixture()
def labs_raw_key():
    pytest.importorskip("cryptography", reason="Ed25519 receipts require cryptography")
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    return Ed25519PrivateKey.generate().private_bytes_raw()


@pytest.fixture()
def other_labs_raw_key():
    pytest.importorskip("cryptography", reason="Ed25519 receipts require cryptography")
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    return Ed25519PrivateKey.generate().private_bytes_raw()


@pytest.fixture()
def core_keypair():
    pytest.importorskip("cryptography", reason="core Ed25519 receipts require cryptography")
    return signing.generate_keypair()  # (priv_pem, pub_pem), both PEM bytes


def _labs_receipt(raw_key):
    return sign_receipt({"job_id": "job-1", "verdict": "passed"}, raw_key)


def _core_base(**overrides):
    receipt = {
        "task_id": "task-1",
        "manifest_sha256": MANIFEST_SHA256,
        "head_hash": HEAD_HASH,
        "last_seq": 0,
        "scheme": "unsigned-dev",
        "signature": None,
        "issued_at": "2026-12-15T00:00:00Z",
    }
    receipt.update(overrides)
    return receipt


def _core_ed25519_receipt(priv_pem: bytes) -> dict:
    private_key = signing.load_private(priv_pem)
    signature = signing.sign(private_key, HEAD_HASH.encode("utf-8")).hex()
    return _core_base(scheme="ed25519-v1", signature=signature)


def _core_hmac_receipt(key: bytes = HMAC_KEY) -> dict:
    signature = hmac.new(key, HEAD_HASH.encode("utf-8"), hashlib.sha256).hexdigest()
    return _core_base(scheme="hmac-sha256-dev", signature=signature)


def _flip_first_hex_char(value: str) -> str:
    return ("0" if value[0] != "0" else "1") + value[1:]


# --- detect_format -----------------------------------------------------------


def test_detect_format_on_real_receipts(labs_raw_key, core_keypair) -> None:
    assert detect_format(_labs_receipt(labs_raw_key)) == "labs"
    assert detect_format(_core_ed25519_receipt(core_keypair[0])) == "core"
    assert detect_format(_core_base()) == "core"
    assert detect_format(_core_hmac_receipt()) == "core"


def test_detect_format_unknown_for_garbage_and_incomplete() -> None:
    hybrid = {
        **_core_base(),
        "payload": {"job_id": "job-1"},
        "public_key": "AAAA",
    }
    for receipt in (
        None,
        "receipt",
        42,
        [],
        {},
        {"foo": 1},
        {"payload": {}},  # labs shape missing signature/public_key
        {"scheme": "ed25519-v1"},  # core shape missing head_hash/signature
        hybrid,  # matches both shapes: ambiguous, never guess
    ):
        assert detect_format(receipt) == "unknown", receipt


# --- labs via bridge ----------------------------------------------------------


def test_labs_receipt_verified_via_bridge(labs_raw_key) -> None:
    result = verify_any(_labs_receipt(labs_raw_key))
    assert result == {"ok": True, "format": "labs", "reason": "ok"}


def test_labs_tampered_payload_fails_via_bridge(labs_raw_key) -> None:
    tampered = copy.deepcopy(_labs_receipt(labs_raw_key))
    tampered["payload"]["verdict"] = "failed"
    assert verify_any(tampered) == {
        "ok": False,
        "format": "labs",
        "reason": "labs_verification_failed",
    }


def test_labs_wrong_pinned_key_fails_via_bridge(
    labs_raw_key, other_labs_raw_key
) -> None:
    receipt = _labs_receipt(labs_raw_key)
    assert verify_any(receipt, labs_public_key=other_labs_raw_key)["ok"] is False


# --- core Ed25519 via bridge ---------------------------------------------------


def test_core_ed25519_receipt_verified_via_bridge(core_keypair) -> None:
    priv_pem, pub_pem = core_keypair
    assert isinstance(pub_pem, bytes) and pub_pem.startswith(b"-----BEGIN PUBLIC KEY-----")
    receipt = _core_ed25519_receipt(priv_pem)
    result = verify_any(receipt, core_public_pem=pub_pem)
    assert result == {"ok": True, "format": "core", "reason": "ok"}
    assert set(result) == {"ok", "format", "reason"}


def test_core_ed25519_tampered_fails_via_bridge(core_keypair) -> None:
    priv_pem, pub_pem = core_keypair
    receipt = _core_ed25519_receipt(priv_pem)

    tampered_head = copy.deepcopy(receipt)
    tampered_head["head_hash"] = "0" * 64
    result = verify_any(tampered_head, core_public_pem=pub_pem)
    assert result["ok"] is False and result["format"] == "core"
    assert result["reason"] == "core_signature_invalid"

    tampered_sig = copy.deepcopy(receipt)
    tampered_sig["signature"] = _flip_first_hex_char(tampered_sig["signature"])
    assert verify_any(tampered_sig, core_public_pem=pub_pem)["ok"] is False


def test_core_ed25519_without_or_with_wrong_public_pem_fails_closed(
    core_keypair,
) -> None:
    _, pub_pem = core_keypair
    receipt = _core_ed25519_receipt(core_keypair[0])

    missing = verify_any(receipt)
    assert missing == {
        "ok": False,
        "format": "core",
        "reason": "core_public_key_missing",
    }

    _, other_pub_pem = signing.generate_keypair()
    assert verify_any(receipt, core_public_pem=other_pub_pem)["ok"] is False
    assert verify_any(receipt, core_public_pem=pub_pem)["ok"] is True


def test_core_ed25519_malformed_signature_fails_closed(core_keypair) -> None:
    _, pub_pem = core_keypair
    receipt = _core_base(scheme="ed25519-v1", signature="not-hex!!")
    result = verify_any(receipt, core_public_pem=pub_pem)
    assert result["ok"] is False and result["reason"] == "core_signature_invalid"


# --- core unsigned / hmac / unknown --------------------------------------------


def test_unsigned_core_receipt_rejected_by_default() -> None:
    assert verify_any(_core_base()) == {
        "ok": False,
        "format": "core",
        "reason": "unsigned_dev_not_trusted",
    }


def test_unsigned_core_accepted_only_when_explicitly_allowed() -> None:
    receipt = _core_base()
    assert verify_any(receipt)["ok"] is False
    assert verify_any(receipt, allow_unsigned=True) == {
        "ok": True,
        "format": "core",
        "reason": "unsigned_allowed",
    }


def test_allow_unsigned_does_not_bypass_signed_core(core_keypair) -> None:
    priv_pem, pub_pem = core_keypair
    tampered = _core_ed25519_receipt(priv_pem)
    tampered["signature"] = _flip_first_hex_char(tampered["signature"])
    result = verify_any(tampered, core_public_pem=pub_pem, allow_unsigned=True)
    assert result["ok"] is False


def test_core_hmac_receipt_verified_via_bridge() -> None:
    receipt = _core_hmac_receipt()
    assert verify_any(receipt, core_hmac_key=HMAC_KEY) == {
        "ok": True,
        "format": "core",
        "reason": "ok",
    }
    # No key, wrong key, and tampered head all fail closed.
    assert verify_any(receipt)["reason"] == "core_hmac_key_missing"
    assert verify_any(receipt, core_hmac_key=b"wrong-key")["ok"] is False
    tampered = copy.deepcopy(receipt)
    tampered["head_hash"] = "0" * 64
    assert verify_any(tampered, core_hmac_key=HMAC_KEY)["ok"] is False


def test_unsupported_scheme_fails_closed() -> None:
    receipt = _core_base(scheme="rot13-v9", signature="ab" * 32)
    assert verify_any(receipt) == {
        "ok": False,
        "format": "core",
        "reason": "unsupported_scheme",
    }


def test_unknown_format_rejected_by_bridge() -> None:
    for receipt in (None, "receipt", {}, {"nope": 1}, {"payload": {}, "x": 1}):
        assert verify_any(receipt) == {
            "ok": False,
            "format": "unknown",
            "reason": "unknown_format",
        }


def test_contextdesk_format_detected_and_verified() -> None:
    crypto = pytest.importorskip("cryptography.hazmat.primitives.asymmetric.ed25519")
    from dirgha_science.labs.contextdesk.receipt import build_receipt as cd_build
    from dirgha_science.labs.receipt_bridge import detect_format, verify_any

    receipt = cd_build(
        run_id="r1",
        model="opencode/subq-savant-1.4-free",
        manifest_sha256="abc",
        evidence_map={"evidence_items": []},
        verify_report={"passed": True},
        private_key=crypto.Ed25519PrivateKey.generate(),
    )
    assert detect_format(receipt) == "contextdesk"
    result = verify_any(receipt)
    assert result == {"ok": True, "format": "contextdesk", "reason": "ok"}
    receipt["payload"]["evidence_items"] = 99
    assert verify_any(receipt)["ok"] is False
