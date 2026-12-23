"""Signed trust-plane receipts over canonical JSON.

Mirrors the pattern in sancho-personal-lab's ``contextdesk/receipt.py``:
a receipt binds a payload by hash under an Ed25519 signature over canonical
JSON (sorted keys, compact separators), so any auditor can re-derive the
hash and verify the signature offline with the embedded public key.

An integrity note on the binding: ``sign_receipt`` stores
``payload_sha256 = sha256(canonical_json(payload))`` *inside* the signed
payload, alongside the payload itself. Tampering with either the payload
fields or the stored hash therefore breaks both the hash check and the
signature. ``verify_receipt`` re-derives the hash and checks the signature,
and fails closed (``False``) on any malformed or tampered receipt.

``cryptography`` is imported lazily: canonical JSON, hashing and the
``Attestation`` dataclass work in environments without it, and only
sign/verify require it. A missing library raises ``ImportError`` rather
than silently producing an unverifiable receipt.
"""

from __future__ import annotations

import base64
import hashlib
import json
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any

ALGORITHM = "Ed25519"

__all__ = [
    "ALGORITHM",
    "Attestation",
    "attestation_from_receipt",
    "build_receipt",
    "canonical_json",
    "payload_sha256",
    "sha256_hex",
    "sign_attestation",
    "sign_receipt",
    "verify_receipt",
]

_RESULT_SHA256_RE = re.compile(r"^[a-f0-9]{64}$")
_ATTESTATION_FIELDS = ("job_id", "image_digest", "provider", "result_sha256", "verdict")
# Keys the signer owns inside the signed payload. Callers may not supply
# them: accepting them would make the hash binding ambiguous/self-referential.
_RESERVED_KEYS = frozenset({"payload_sha256", "algorithm"})


def _ed25519():
    """Lazy import: not every environment ships cryptography (installs frozen)."""

    from cryptography.hazmat.primitives.asymmetric.ed25519 import (
        Ed25519PrivateKey,
        Ed25519PublicKey,
    )

    return Ed25519PrivateKey, Ed25519PublicKey


def canonical_json(payload: Any) -> bytes:
    """Canonical JSON bytes: sorted keys, compact separators, UTF-8."""

    return json.dumps(
        payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def payload_sha256(payload: Any) -> str:
    """SHA-256 hex digest of the canonical JSON encoding of ``payload``."""

    return sha256_hex(canonical_json(payload))


@dataclass(frozen=True)
class Attestation:
    """What a job ran, on which image/provider, and the verdict on its result.

    ``result_sha256`` is the hash of the job result; ``image_digest`` is the
    provider image the job executed on, as recorded by the sandbox runner.
    """

    job_id: str
    image_digest: str
    provider: str
    result_sha256: str
    verdict: str

    def __post_init__(self) -> None:
        for name in _ATTESTATION_FIELDS:
            value = getattr(self, name)
            if not isinstance(value, str) or not value.strip():
                raise ValueError(f"Attestation.{name} must be a non-empty string")
        if not _RESULT_SHA256_RE.match(self.result_sha256):
            raise ValueError(
                "Attestation.result_sha256 must be 64 lowercase hex characters"
            )

    def to_dict(self) -> dict[str, str]:
        return {name: getattr(self, name) for name in _ATTESTATION_FIELDS}

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> Attestation:
        """Strict inverse of ``to_dict``: missing or unknown keys are rejected."""

        if not isinstance(data, Mapping):
            raise ValueError("Attestation.from_dict requires a mapping")
        keys = set(data)
        expected = set(_ATTESTATION_FIELDS)
        if keys != expected:
            missing = sorted(expected - keys)
            unknown = sorted(keys - expected)
            raise ValueError(
                f"Attestation fields mismatch: missing={missing} unknown={unknown}"
            )
        return cls(**{name: data[name] for name in _ATTESTATION_FIELDS})


def _as_private_key(private_key: Any):
    Ed25519PrivateKey, _ = _ed25519()
    if isinstance(private_key, (bytes, bytearray)):
        return Ed25519PrivateKey.from_private_bytes(bytes(private_key))
    return private_key


def _payload_dict(payload: Any) -> dict[str, Any]:
    if isinstance(payload, Attestation):
        return payload.to_dict()
    if isinstance(payload, Mapping):
        return dict(payload)
    raise TypeError("payload must be a mapping or an Attestation")


def sign_receipt(payload: Any, private_key: Any) -> dict[str, Any]:
    """Sign ``payload`` (a mapping or an :class:`Attestation`) with Ed25519.

    ``private_key`` is an ``Ed25519PrivateKey`` (or its 32 raw bytes). The
    returned receipt is ``{"payload", "signature", "public_key",
    "algorithm"}`` with base64 signature/public key, mirroring
    ``contextdesk.receipt.build_receipt``. The signed payload additionally
    carries ``payload_sha256``, the hash of the unsigned payload, and
    ``algorithm``; supplying either key in ``payload`` is rejected.
    """

    body = _payload_dict(payload)
    reserved = _RESERVED_KEYS & body.keys()
    if reserved:
        raise ValueError(
            f"payload contains reserved keys managed by the signer: {sorted(reserved)}"
        )
    key = _as_private_key(private_key)
    signed_payload = {
        **body,
        "payload_sha256": payload_sha256(body),
        "algorithm": ALGORITHM,
    }
    signature = key.sign(canonical_json(signed_payload))
    raw_public = key.public_key().public_bytes_raw()
    return {
        "payload": signed_payload,
        "signature": base64.b64encode(signature).decode("ascii"),
        "public_key": base64.b64encode(raw_public).decode("ascii"),
        "algorithm": ALGORITHM,
    }


# Alias matching the personal-lab ``build_receipt`` name.
build_receipt = sign_receipt


def sign_attestation(attestation: Attestation, private_key: Any) -> dict[str, Any]:
    """Sign an :class:`Attestation`; its ``payload_sha256`` binds the attestation."""

    if not isinstance(attestation, Attestation):
        raise TypeError("sign_attestation requires an Attestation")
    return sign_receipt(attestation.to_dict(), private_key)


def _unsigned_body(signed_payload: Mapping[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in signed_payload.items() if k not in _RESERVED_KEYS}


def _hash_binding_ok(signed_payload: Any) -> bool:
    if not isinstance(signed_payload, Mapping):
        return False
    stored = signed_payload.get("payload_sha256")
    if not isinstance(stored, str):
        return False
    return payload_sha256(_unsigned_body(signed_payload)) == stored


def _as_public_key(public_key: Any):
    _, Ed25519PublicKey = _ed25519()
    if isinstance(public_key, (bytes, bytearray)):
        return Ed25519PublicKey.from_public_bytes(bytes(public_key))
    return public_key


def verify_receipt(receipt: Any, *, public_key: Any = None) -> bool:
    """Verify a labs receipt from ``sign_receipt``. Fail-closed: any defect is ``False``.

    Delegates to the canonical verifier in ``dirgha_science.receipts`` with
    the historical embedded-key fallback enabled when ``public_key`` is not
    pinned. New callers with a trust store should use
    ``dirgha_science.receipts.verify_receipt`` / ``verify_for_ingest`` so the
    embedded key is never trusted on its own.
    """

    from ..receipts import verify_receipt as _verify_canonical

    try:
        return _verify_canonical(
            receipt, public_key=public_key, trust_embedded_key=True
        ).ok
    except Exception:  # noqa: BLE001 - any malformed receipt is simply invalid
        return False


def attestation_from_receipt(receipt: Mapping[str, Any]) -> Attestation:
    """Reconstruct the :class:`Attestation` bound in a signed receipt's payload.

    Checks the ``payload_sha256`` hash binding but *not* the signature --
    call ``verify_receipt`` first when authenticity matters. Raises
    ``ValueError`` on a missing/mismatched hash or missing attestation fields.
    """

    try:
        signed_payload = receipt["payload"]
    except Exception as exc:  # noqa: BLE001
        raise ValueError("receipt has no payload") from exc
    if not _hash_binding_ok(signed_payload):
        raise ValueError("receipt payload_sha256 does not match the payload fields")
    body = _unsigned_body(signed_payload)
    return Attestation.from_dict(
        {name: body[name] for name in _ATTESTATION_FIELDS if name in body}
    )
