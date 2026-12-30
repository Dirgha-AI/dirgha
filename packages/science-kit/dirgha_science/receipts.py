"""Canonical receipt schema + one offline verifier for every receipt dialect.

Canonical receipt (``dirgha.receipt/v1``)::

    {
      "schema": "dirgha.receipt/v1",
      "kind": "run-record",
      "key_id": "core-2026-01",
      "algorithm": "Ed25519",
      "payload": {...},
      "payload_sha256": "<sha256 of canonical payload>",
      "issued_at": "2026-12-19T00:00:00Z",
      "nonce": "<unique nonce>",
      "signature": "<base64 Ed25519 over canonical JSON without signature>"
    }

Canonical receipts carry no embedded public key. The verifier resolves
``key_id`` through a :class:`~dirgha_science.trust_store.TrustStore` (or an
explicitly pinned public key) and rejects revoked keys.

The same verifier also reads the three legacy dialects so existing artifacts
stay verifiable without rewriting history:

* ``labs`` -- ``{payload, signature, public_key, algorithm}`` with the hash
  binding inside the signed payload.
* ``contextdesk`` -- labs outer shape with ``evidence_map_sha256`` instead of
  ``payload_sha256``.
* ``core`` -- ``envelope.write_receipt`` shape, schemes ``ed25519-v1``,
  ``hmac-sha256-dev`` and ``unsigned-dev``.

``profile="ingest"`` is the strict acceptance profile: Ed25519 signature only,
verified against an active key in a trust store. HMAC-only, unsigned/chain-only
and embedded-key-only receipts are rejected. ``ReplayGuard`` rejects a second
acceptance of the same receipt. Verification is offline and never raises on
malformed input.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import secrets
from collections.abc import Mapping
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .trust_store import TrustStore  # noqa: F401 - public re-export

RECEIPT_SCHEMA = "dirgha.receipt/v1"
ALGORITHM_ED25519 = "Ed25519"

SCHEME_ED25519 = "ed25519-v1"
SCHEME_HMAC = "hmac-sha256-dev"
SCHEME_UNSIGNED = "unsigned-dev"

FORMAT_CANONICAL = "canonical"
FORMAT_CORE = "core"
FORMAT_LABS = "labs"
FORMAT_CONTEXTDESK = "contextdesk"
FORMAT_UNKNOWN = "unknown"

PROFILE_DEFAULT = "default"
PROFILE_INGEST = "ingest"

TRUST_ED25519 = "ed25519-verified"
TRUST_HMAC = "hmac-verified"
TRUST_CHAIN_ONLY = "chain-only"
TRUST_UNTRUSTED = "untrusted"

CANONICAL_FIELDS = (
    "schema",
    "kind",
    "key_id",
    "algorithm",
    "payload",
    "payload_sha256",
    "issued_at",
    "nonce",
    "signature",
)
_KIND_RE = re.compile(r"^[a-z][a-z0-9._-]*$")
_HEX64_RE = re.compile(r"^[a-f0-9]{64}$")
_LABS_RESERVED = frozenset({"payload_sha256", "algorithm"})


class _CryptoUnavailable(RuntimeError):
    pass


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def canonical_json(payload: Any) -> bytes:
    """Canonical JSON: sorted keys, compact separators, UTF-8 (no escaping)."""
    return json.dumps(
        payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def payload_sha256(payload: Any) -> str:
    return sha256_hex(canonical_json(payload))


def _ed25519():
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import (
            Ed25519PrivateKey,
            Ed25519PublicKey,
        )
        from cryptography.hazmat.primitives.serialization import (
            load_pem_private_key,
            load_pem_public_key,
        )
    except ImportError as exc:  # pragma: no cover - exercised without extra
        raise _CryptoUnavailable(
            "cryptography package required for Ed25519"
        ) from exc
    return Ed25519PrivateKey, Ed25519PublicKey, load_pem_private_key, load_pem_public_key


def _b64decode_strict(value: Any) -> bytes:
    if not isinstance(value, str):
        raise ValueError("base64 value must be a string")
    return base64.b64decode(value.encode("ascii"), validate=True)


def _coerce_private_key(private_key: Any):
    Ed25519PrivateKey, _, load_pem_private_key, _ = _ed25519()
    if hasattr(private_key, "sign"):
        return private_key
    if isinstance(private_key, str):
        if private_key.startswith("-----BEGIN"):
            return load_pem_private_key(private_key.encode("utf-8"), password=None)
        try:
            private_key = _b64decode_strict(private_key)
        except Exception as exc:  # noqa: BLE001
            raise ValueError("private key is not valid base64/PEM") from exc
    if isinstance(private_key, (bytes, bytearray)):
        raw = bytes(private_key)
        if raw.startswith(b"-----BEGIN"):
            return load_pem_private_key(raw, password=None)
        return Ed25519PrivateKey.from_private_bytes(raw)
    raise TypeError("private_key must be an Ed25519 private key, raw bytes or PEM")


def _coerce_public_key(public_key: Any):
    _, Ed25519PublicKey, _, load_pem_public_key = _ed25519()
    if hasattr(public_key, "verify"):
        return public_key
    if isinstance(public_key, str):
        if public_key.startswith("-----BEGIN"):
            return load_pem_public_key(public_key.encode("utf-8"))
        try:
            public_key = _b64decode_strict(public_key)
        except Exception as exc:  # noqa: BLE001
            raise ValueError("public key is not valid base64/PEM") from exc
    if isinstance(public_key, (bytes, bytearray)):
        raw = bytes(public_key)
        if raw.startswith(b"-----BEGIN"):
            return load_pem_public_key(raw)
        return Ed25519PublicKey.from_public_bytes(raw)
    raise TypeError("public_key must be an Ed25519 public key, raw bytes or PEM")


def public_key_bytes(public_key: Any) -> bytes:
    """Return the raw 32-byte Ed25519 public key for any accepted key form."""
    return _coerce_public_key(public_key).public_bytes_raw()


def derive_key_id(public_key: Any, *, prefix: str = "ed25519") -> str:
    """Deterministic short key id derived from the raw public key."""
    return f"{prefix}-{sha256_hex(public_key_bytes(public_key))[:16]}"


def sign_receipt(
    payload: Mapping[str, Any],
    private_key: Any,
    *,
    key_id: str,
    kind: str,
    nonce: str | None = None,
    issued_at: str | None = None,
) -> dict[str, Any]:
    """Produce a canonical ``dirgha.receipt/v1`` receipt.

    ``payload`` is an open object. ``key_id`` names the trust-store entry the
    verifier must resolve; no public key is embedded in the receipt.
    """
    if not isinstance(payload, Mapping):
        raise TypeError("payload must be a mapping")
    if not isinstance(key_id, str) or not key_id.strip():
        raise ValueError("key_id must be a non-empty string")
    if not isinstance(kind, str) or not _KIND_RE.match(kind):
        raise ValueError("kind must match ^[a-z][a-z0-9._-]*$")
    if nonce is None:
        nonce = secrets.token_hex(16)
    if not isinstance(nonce, str) or len(nonce) < 16:
        raise ValueError("nonce must be a string of at least 16 characters")
    if issued_at is None:
        issued_at = _now()
    if not isinstance(issued_at, str) or not issued_at:
        raise ValueError("issued_at must be a non-empty string")
    body = dict(payload)
    record: dict[str, Any] = {
        "schema": RECEIPT_SCHEMA,
        "kind": kind,
        "key_id": key_id,
        "algorithm": ALGORITHM_ED25519,
        "payload": body,
        "payload_sha256": payload_sha256(body),
        "issued_at": issued_at,
        "nonce": nonce,
    }
    key = _coerce_private_key(private_key)
    signature = key.sign(canonical_json(record))
    record["signature"] = base64.b64encode(signature).decode("ascii")
    return record


@dataclass(frozen=True)
class ReceiptVerification:
    ok: bool
    reason: str
    format: str
    key_id: str | None = None
    algorithm: str | None = None
    trust: str = TRUST_UNTRUSTED
    payload: dict[str, Any] | None = None
    receipt_sha256: str | None = None

    def to_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "ok": self.ok,
            "format": self.format,
            "reason": self.reason,
            "trust": self.trust,
        }
        if self.key_id is not None:
            data["key_id"] = self.key_id
        if self.algorithm is not None:
            data["algorithm"] = self.algorithm
        if self.receipt_sha256 is not None:
            data["receipt_sha256"] = self.receipt_sha256
        if self.payload is not None:
            data["payload"] = self.payload
        return data


class ReplayGuard:
    """Tracks accepted receipt tokens so a replayed receipt fails closed.

    Optionally persists the seen set to a JSON file so replay protection
    survives process restarts.
    """

    def __init__(self, seen: Any = None, *, path: str | Path | None = None):
        self._seen: set[str] = {str(item) for item in (seen or ())}
        self._path = Path(path) if path is not None else None
        if self._path is not None and self._path.is_file():
            try:
                data = json.loads(self._path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                raise ValueError(f"cannot read replay guard: {exc}") from exc
            if isinstance(data, Mapping) and isinstance(data.get("seen"), list):
                self._seen.update(str(item) for item in data["seen"])
            elif isinstance(data, list):
                self._seen.update(str(item) for item in data)
            else:
                raise ValueError("malformed replay guard file")

    def has_seen(self, token: str) -> bool:
        return token in self._seen

    def record(self, token: str) -> bool:
        """Record ``token``; return False if it was already seen."""
        if token in self._seen:
            return False
        self._seen.add(token)
        self._persist()
        return True

    def _persist(self) -> None:
        if self._path is None:
            return
        self._path.parent.mkdir(parents=True, exist_ok=True)
        self._path.write_text(
            json.dumps(
                {"schema": "dirgha.replay-guard/v1", "seen": sorted(self._seen)},
                indent=2,
            )
            + "\n",
            encoding="utf-8",
        )

    def __len__(self) -> int:
        return len(self._seen)


def detect_format(receipt: Any) -> str:
    """Classify a receipt structurally; ambiguous shapes are ``unknown``."""
    if not isinstance(receipt, Mapping):
        return FORMAT_UNKNOWN
    if "schema" in receipt:
        if receipt.get("schema") != RECEIPT_SCHEMA:
            return FORMAT_UNKNOWN
        legacy_overlap = (
            "scheme" in receipt
            or "head_hash" in receipt
            or "public_key" in receipt
        )
        return FORMAT_UNKNOWN if legacy_overlap else FORMAT_CANONICAL
    is_labs = (
        "payload" in receipt
        and "signature" in receipt
        and "public_key" in receipt
        and isinstance(receipt.get("payload"), Mapping)
    )
    is_core = (
        "scheme" in receipt and "head_hash" in receipt and "signature" in receipt
    )
    if is_labs and is_core:
        return FORMAT_UNKNOWN
    if is_labs:
        payload = receipt.get("payload") or {}
        if (
            "payload_sha256" not in payload
            and "evidence_map_sha256" in payload
        ):
            return FORMAT_CONTEXTDESK
        return FORMAT_LABS
    if is_core:
        return FORMAT_CORE
    return FORMAT_UNKNOWN


def _fail(fmt: str, reason: str, **extra: Any) -> ReceiptVerification:
    return ReceiptVerification(False, reason, fmt, **extra)


def _verify_with_key(key_obj: Any, message: bytes, signature: bytes) -> bool:
    try:
        key_obj.verify(signature, message)
        return True
    except Exception:  # noqa: BLE001 - any failure is invalid
        return False


def _public_from_raw(raw: bytes):
    _, Ed25519PublicKey, _, _ = _ed25519()
    return Ed25519PublicKey.from_public_bytes(raw)


def _verify_canonical(
    receipt: Mapping[str, Any],
    *,
    trust_store: Any,
    public_key: Any,
    key_id: str | None,
) -> ReceiptVerification:
    if set(receipt) != set(CANONICAL_FIELDS):
        return _fail(FORMAT_CANONICAL, "malformed_receipt")
    if receipt.get("algorithm") != ALGORITHM_ED25519:
        return _fail(FORMAT_CANONICAL, "unsupported_algorithm")
    for field in ("kind", "key_id", "issued_at", "nonce", "signature"):
        if not isinstance(receipt.get(field), str) or not receipt[field]:
            return _fail(FORMAT_CANONICAL, "malformed_receipt")
    if not isinstance(receipt.get("payload"), Mapping):
        return _fail(FORMAT_CANONICAL, "malformed_receipt")
    stored_hash = receipt.get("payload_sha256")
    if not isinstance(stored_hash, str) or not _HEX64_RE.match(stored_hash):
        return _fail(FORMAT_CANONICAL, "malformed_receipt")
    payload = dict(receipt["payload"])
    if payload_sha256(payload) != stored_hash:
        return _fail(FORMAT_CANONICAL, "payload_hash_mismatch")
    try:
        signature = _b64decode_strict(receipt["signature"])
    except Exception:  # noqa: BLE001
        return _fail(FORMAT_CANONICAL, "signature_invalid")
    if len(signature) != 64:
        return _fail(FORMAT_CANONICAL, "signature_invalid")

    receipt_key_id = receipt["key_id"]
    if key_id is not None and key_id != receipt_key_id:
        return _fail(FORMAT_CANONICAL, "key_id_mismatch", key_id=receipt_key_id)
    if trust_store is not None:
        entry = trust_store.lookup(receipt_key_id)
        if entry is None:
            return _fail(FORMAT_CANONICAL, "unknown_key_id")
        if entry.revoked:
            return _fail(FORMAT_CANONICAL, "key_revoked", key_id=receipt_key_id)
        if entry.algorithm != ALGORITHM_ED25519:
            return _fail(FORMAT_CANONICAL, "unsupported_algorithm")
        try:
            key_obj = _public_from_raw(entry.public_key)
        except _CryptoUnavailable:
            return _fail(FORMAT_CANONICAL, "cryptography_unavailable")
        except Exception:  # noqa: BLE001
            return _fail(FORMAT_CANONICAL, "unknown_key_id")
    elif public_key is not None:
        try:
            key_obj = _coerce_public_key(public_key)
        except _CryptoUnavailable:
            return _fail(FORMAT_CANONICAL, "cryptography_unavailable")
        except Exception:  # noqa: BLE001
            return _fail(FORMAT_CANONICAL, "public_key_invalid")
    else:
        return _fail(FORMAT_CANONICAL, "trust_store_required")

    body = {name: receipt[name] for name in CANONICAL_FIELDS if name != "signature"}
    if not _verify_with_key(key_obj, canonical_json(body), signature):
        return _fail(FORMAT_CANONICAL, "signature_invalid")
    return ReceiptVerification(
        True,
        "ok",
        FORMAT_CANONICAL,
        key_id=receipt_key_id,
        algorithm=ALGORITHM_ED25519,
        trust=TRUST_ED25519,
        payload=payload,
        receipt_sha256=sha256_hex(canonical_json(receipt)),
    )


def _labs_hash_binding_ok(payload: Mapping[str, Any]) -> bool:
    stored = payload.get("payload_sha256")
    if not isinstance(stored, str) or not _HEX64_RE.match(stored):
        return False
    body = {k: v for k, v in payload.items() if k not in _LABS_RESERVED}
    return payload_sha256(body) == stored


def _resolve_embedded_key_trust(
    fmt: str,
    embedded_raw: bytes,
    *,
    trust_store: Any,
    public_key: Any,
    trust_embedded_key: bool,
    key_id: str | None,
):
    """Resolve the verification key for labs/contextdesk dialect receipts.

    Returns ``(key_obj, matched_key_id, failure)``. With a trust store the
    embedded key is only matched against registered key material; it is never
    accepted on its own.
    """
    if trust_store is not None:
        entry = trust_store.find_by_public_key(embedded_raw)
        if entry is None:
            return None, None, _fail(fmt, "untrusted_key")
        if entry.revoked:
            return None, None, _fail(fmt, "key_revoked", key_id=entry.key_id)
        if key_id is not None and key_id != entry.key_id:
            return None, None, _fail(fmt, "key_id_mismatch", key_id=entry.key_id)
        try:
            return _public_from_raw(entry.public_key), entry.key_id, None
        except _CryptoUnavailable:
            return None, None, _fail(fmt, "cryptography_unavailable")
    if public_key is not None:
        try:
            return _coerce_public_key(public_key), key_id, None
        except _CryptoUnavailable:
            return None, None, _fail(fmt, "cryptography_unavailable")
        except Exception:  # noqa: BLE001
            return None, None, _fail(fmt, "public_key_invalid")
    if trust_embedded_key:
        try:
            return _public_from_raw(embedded_raw), key_id, None
        except _CryptoUnavailable:
            return None, None, _fail(fmt, "cryptography_unavailable")
    return None, None, _fail(fmt, "trust_store_required")


def _verify_labs(
    receipt: Mapping[str, Any],
    *,
    trust_store: Any,
    public_key: Any,
    trust_embedded_key: bool,
    key_id: str | None,
) -> ReceiptVerification:
    payload = receipt.get("payload")
    if not isinstance(payload, Mapping):
        return _fail(FORMAT_LABS, "labs_verification_failed")
    if receipt.get("algorithm", ALGORITHM_ED25519) != ALGORITHM_ED25519:
        return _fail(FORMAT_LABS, "labs_verification_failed")
    if payload.get("algorithm", ALGORITHM_ED25519) != ALGORITHM_ED25519:
        return _fail(FORMAT_LABS, "labs_verification_failed")
    if not _labs_hash_binding_ok(payload):
        return _fail(FORMAT_LABS, "labs_verification_failed")
    try:
        signature = _b64decode_strict(receipt.get("signature"))
        embedded_raw = _b64decode_strict(receipt.get("public_key"))
    except Exception:  # noqa: BLE001
        return _fail(FORMAT_LABS, "labs_verification_failed")
    if len(signature) != 64 or len(embedded_raw) != 32:
        return _fail(FORMAT_LABS, "labs_verification_failed")

    key_obj, matched_key_id, failure = _resolve_embedded_key_trust(
        FORMAT_LABS,
        embedded_raw,
        trust_store=trust_store,
        public_key=public_key,
        trust_embedded_key=trust_embedded_key,
        key_id=key_id,
    )
    if failure is not None:
        return failure
    if not _verify_with_key(key_obj, canonical_json(payload), signature):
        return _fail(FORMAT_LABS, "labs_verification_failed")
    body = {k: v for k, v in payload.items() if k not in _LABS_RESERVED}
    return ReceiptVerification(
        True,
        "ok",
        FORMAT_LABS,
        key_id=matched_key_id,
        algorithm=ALGORITHM_ED25519,
        trust=TRUST_ED25519,
        payload=body,
        receipt_sha256=sha256_hex(canonical_json(receipt)),
    )


def _verify_contextdesk(
    receipt: Mapping[str, Any],
    *,
    trust_store: Any,
    public_key: Any,
    trust_embedded_key: bool,
    key_id: str | None,
) -> ReceiptVerification:
    payload = receipt.get("payload")
    if not isinstance(payload, Mapping):
        return _fail(FORMAT_CONTEXTDESK, "contextdesk_verification_failed")
    if receipt.get("algorithm", ALGORITHM_ED25519) != ALGORITHM_ED25519:
        return _fail(FORMAT_CONTEXTDESK, "contextdesk_verification_failed")
    if payload.get("algorithm", ALGORITHM_ED25519) != ALGORITHM_ED25519:
        return _fail(FORMAT_CONTEXTDESK, "contextdesk_verification_failed")
    try:
        signature = _b64decode_strict(receipt.get("signature"))
        embedded_raw = _b64decode_strict(receipt.get("public_key"))
    except Exception:  # noqa: BLE001
        return _fail(FORMAT_CONTEXTDESK, "contextdesk_verification_failed")
    if len(signature) != 64 or len(embedded_raw) != 32:
        return _fail(FORMAT_CONTEXTDESK, "contextdesk_verification_failed")

    key_obj, matched_key_id, failure = _resolve_embedded_key_trust(
        FORMAT_CONTEXTDESK,
        embedded_raw,
        trust_store=trust_store,
        public_key=public_key,
        trust_embedded_key=trust_embedded_key,
        key_id=key_id,
    )
    if failure is not None:
        return failure
    if not _verify_with_key(key_obj, canonical_json(payload), signature):
        return _fail(FORMAT_CONTEXTDESK, "contextdesk_verification_failed")
    body = {k: v for k, v in payload.items() if k != "algorithm"}
    return ReceiptVerification(
        True,
        "ok",
        FORMAT_CONTEXTDESK,
        key_id=matched_key_id,
        algorithm=ALGORITHM_ED25519,
        trust=TRUST_ED25519,
        payload=body,
        receipt_sha256=sha256_hex(canonical_json(receipt)),
    )


def _core_payload(receipt: Mapping[str, Any]) -> dict[str, Any]:
    fields = (
        "task_id",
        "manifest_sha256",
        "head_hash",
        "last_seq",
        "scheme",
        "issued_at",
    )
    return {name: receipt[name] for name in fields if name in receipt}


def _core_sig_hex(receipt: Mapping[str, Any]) -> tuple[str | None, ReceiptVerification | None]:
    head_hash = receipt.get("head_hash")
    sig_hex = receipt.get("signature")
    if not isinstance(head_hash, str) or not head_hash:
        return None, _fail(FORMAT_CORE, "malformed_core_receipt")
    if isinstance(sig_hex, (bytes, bytearray)):
        try:
            sig_hex = bytes(sig_hex).decode("ascii")
        except UnicodeDecodeError:
            return None, _fail(FORMAT_CORE, "core_signature_invalid")
    if not isinstance(sig_hex, str) or not sig_hex:
        return None, _fail(FORMAT_CORE, "malformed_core_receipt")
    try:
        bytes.fromhex(sig_hex)
    except ValueError:
        return None, _fail(FORMAT_CORE, "core_signature_invalid")
    return sig_hex, None


def _verify_core_ed25519(
    receipt: Mapping[str, Any],
    *,
    trust_store: Any,
    public_key: Any,
    key_id: str | None,
) -> ReceiptVerification:
    sig_hex, failure = _core_sig_hex(receipt)
    if failure is not None:
        return failure
    head_hash = receipt["head_hash"]
    try:
        signature = bytes.fromhex(sig_hex or "")
    except ValueError:
        return _fail(FORMAT_CORE, "core_signature_invalid")
    message = head_hash.encode("utf-8")

    if trust_store is not None:
        if key_id is not None:
            entry = trust_store.lookup(key_id)
            if entry is None:
                return _fail(FORMAT_CORE, "unknown_key_id")
            if entry.revoked:
                return _fail(FORMAT_CORE, "key_revoked", key_id=entry.key_id)
            try:
                key_obj = _public_from_raw(entry.public_key)
            except _CryptoUnavailable:
                return _fail(FORMAT_CORE, "cryptography_unavailable")
            if not _verify_with_key(key_obj, message, signature):
                return _fail(FORMAT_CORE, "core_signature_invalid")
            matched_key_id = entry.key_id
        else:
            matched_key_id = None
            try:
                for entry in trust_store.active_keys():
                    key_obj = _public_from_raw(entry.public_key)
                    if _verify_with_key(key_obj, message, signature):
                        matched_key_id = entry.key_id
                        break
            except _CryptoUnavailable:
                return _fail(FORMAT_CORE, "cryptography_unavailable")
            if matched_key_id is None:
                try:
                    for entry in trust_store.revoked_keys():
                        key_obj = _public_from_raw(entry.public_key)
                        if _verify_with_key(key_obj, message, signature):
                            return _fail(
                                FORMAT_CORE, "key_revoked", key_id=entry.key_id
                            )
                except _CryptoUnavailable:
                    return _fail(FORMAT_CORE, "cryptography_unavailable")
                return _fail(FORMAT_CORE, "core_signature_invalid")
        return ReceiptVerification(
            True,
            "ok",
            FORMAT_CORE,
            key_id=matched_key_id,
            algorithm=ALGORITHM_ED25519,
            trust=TRUST_ED25519,
            payload=_core_payload(receipt),
            receipt_sha256=sha256_hex(canonical_json(receipt)),
        )

    if public_key is None:
        return _fail(FORMAT_CORE, "core_public_key_missing")
    try:
        key_obj = _coerce_public_key(public_key)
    except _CryptoUnavailable:
        return _fail(FORMAT_CORE, "cryptography_unavailable")
    except Exception:  # noqa: BLE001
        return _fail(FORMAT_CORE, "core_signature_invalid")
    if not _verify_with_key(key_obj, message, signature):
        return _fail(FORMAT_CORE, "core_signature_invalid")
    return ReceiptVerification(
        True,
        "ok",
        FORMAT_CORE,
        key_id=key_id,
        algorithm=ALGORITHM_ED25519,
        trust=TRUST_ED25519,
        payload=_core_payload(receipt),
        receipt_sha256=sha256_hex(canonical_json(receipt)),
    )


def _verify_core_hmac(
    receipt: Mapping[str, Any], hmac_key: Any
) -> ReceiptVerification:
    if hmac_key is None:
        return _fail(FORMAT_CORE, "core_hmac_key_missing")
    sig_hex, failure = _core_sig_hex(receipt)
    if failure is not None:
        return failure
    if isinstance(hmac_key, str):
        key_bytes = hmac_key.encode("utf-8")
    elif isinstance(hmac_key, (bytes, bytearray)):
        key_bytes = bytes(hmac_key)
    else:
        return _fail(FORMAT_CORE, "malformed_core_receipt")
    expected = hmac.new(
        key_bytes, receipt["head_hash"].encode("utf-8"), hashlib.sha256
    ).hexdigest()
    if not hmac.compare_digest(expected, sig_hex or ""):
        return _fail(FORMAT_CORE, "core_signature_invalid")
    return ReceiptVerification(
        True,
        "ok",
        FORMAT_CORE,
        algorithm="HMAC-SHA256",
        trust=TRUST_HMAC,
        payload=_core_payload(receipt),
        receipt_sha256=sha256_hex(canonical_json(receipt)),
    )


def _verify_core(
    receipt: Mapping[str, Any],
    *,
    trust_store: Any,
    public_key: Any,
    hmac_key: Any,
    allow_unsigned: bool,
    trust_embedded_key: bool,
    key_id: str | None,
    profile: str,
) -> ReceiptVerification:
    scheme = receipt.get("scheme")

    if profile == PROFILE_INGEST:
        if scheme == SCHEME_HMAC:
            return _fail(FORMAT_CORE, "hmac_not_allowed")
        if scheme == SCHEME_UNSIGNED:
            return _fail(FORMAT_CORE, "chain_only_not_allowed")
        if scheme != SCHEME_ED25519:
            return _fail(FORMAT_CORE, "unsupported_scheme")
        return _verify_core_ed25519(
            receipt,
            trust_store=trust_store,
            public_key=None,
            key_id=key_id,
        )

    if scheme == SCHEME_UNSIGNED:
        if not allow_unsigned:
            return _fail(FORMAT_CORE, "unsigned_dev_not_trusted")
        head_hash = receipt.get("head_hash")
        signature = receipt.get("signature")
        if (
            not isinstance(head_hash, str)
            or not head_hash
            or not (signature is None or signature == "")
        ):
            return _fail(FORMAT_CORE, "malformed_core_receipt")
        return ReceiptVerification(
            True,
            "unsigned_allowed",
            FORMAT_CORE,
            trust=TRUST_CHAIN_ONLY,
            payload=_core_payload(receipt),
            receipt_sha256=sha256_hex(canonical_json(receipt)),
        )

    if scheme == SCHEME_ED25519:
        return _verify_core_ed25519(
            receipt,
            trust_store=trust_store,
            public_key=public_key,
            key_id=key_id,
        )

    if scheme == SCHEME_HMAC:
        return _verify_core_hmac(receipt, hmac_key)

    return _fail(FORMAT_CORE, "unsupported_scheme")


def _replay_token(fmt: str, receipt: Mapping[str, Any]) -> str:
    if fmt == FORMAT_CANONICAL:
        return f"nonce:{receipt.get('nonce')}"
    if fmt == FORMAT_CORE:
        return f"core:{receipt.get('head_hash')}:{receipt.get('signature')}"
    return f"receipt:{sha256_hex(canonical_json(receipt))}"


def verify_receipt(
    receipt: Any,
    *,
    trust_store: Any = None,
    public_key: Any = None,
    key_id: str | None = None,
    profile: str = PROFILE_DEFAULT,
    replay_guard: ReplayGuard | None = None,
    expected: Mapping[str, Any] | None = None,
    allow_unsigned: bool = False,
    hmac_key: Any = None,
    trust_embedded_key: bool = False,
) -> ReceiptVerification:
    """Verify any supported receipt dialect offline.

    ``profile="default"`` keeps legacy compatibility paths available when
    callers pass explicit keys (and, via ``trust_embedded_key=True``, the
    compatibility bridge's historical embedded-key behaviour). The canonical
    verifier itself never trusts an embedded key unless that flag is set.

    ``profile="ingest"`` requires a trust store, accepts only Ed25519
    signatures from active trusted keys, and ignores unsigned/HMAC allowances.

    ``expected`` binds payload fields (for example ``{"run_id": "..."}``).
    ``replay_guard`` rejects a receipt token that was already accepted.
    """
    if profile not in (PROFILE_DEFAULT, PROFILE_INGEST):
        return _fail(FORMAT_UNKNOWN, "invalid_profile")

    if profile == PROFILE_INGEST:
        if trust_store is None:
            return _fail(detect_format(receipt), "trust_store_required")
        trust_embedded_key = False
        allow_unsigned = False
        hmac_key = None
        public_key = None

    fmt = detect_format(receipt)
    if fmt == FORMAT_UNKNOWN:
        if (
            isinstance(receipt, Mapping)
            and "schema" in receipt
            and receipt.get("schema") != RECEIPT_SCHEMA
        ):
            return _fail(FORMAT_UNKNOWN, "unsupported_schema")
        return _fail(FORMAT_UNKNOWN, "unknown_format")

    try:
        if fmt == FORMAT_CANONICAL:
            result = _verify_canonical(
                receipt,
                trust_store=trust_store,
                public_key=public_key,
                key_id=key_id,
            )
        elif fmt == FORMAT_LABS:
            result = _verify_labs(
                receipt,
                trust_store=trust_store,
                public_key=public_key,
                trust_embedded_key=trust_embedded_key,
                key_id=key_id,
            )
        elif fmt == FORMAT_CONTEXTDESK:
            result = _verify_contextdesk(
                receipt,
                trust_store=trust_store,
                public_key=public_key,
                trust_embedded_key=trust_embedded_key,
                key_id=key_id,
            )
        else:
            result = _verify_core(
                receipt,
                trust_store=trust_store,
                public_key=public_key,
                hmac_key=hmac_key,
                allow_unsigned=allow_unsigned,
                trust_embedded_key=trust_embedded_key,
                key_id=key_id,
                profile=profile,
            )
    except _CryptoUnavailable:
        return _fail(fmt, "cryptography_unavailable")

    if not result.ok:
        return result

    if expected is not None:
        if not isinstance(expected, Mapping):
            return _fail(fmt, "malformed_expected")
        payload = result.payload or {}
        for name, value in expected.items():
            if name not in payload or payload[name] != value:
                return replace(
                    result, ok=False, reason="expected_mismatch"
                )

    if replay_guard is not None:
        token = _replay_token(fmt, receipt)
        if not replay_guard.record(token):
            return replace(result, ok=False, reason="replay_detected")

    return result


def verify_for_ingest(
    receipt: Any,
    trust_store: Any,
    *,
    replay_guard: ReplayGuard | None = None,
    expected: Mapping[str, Any] | None = None,
) -> ReceiptVerification:
    """Strict ingest profile: Ed25519 + active trusted key, no HMAC/unsigned."""
    if trust_store is None:
        return _fail(detect_format(receipt), "trust_store_required")
    return verify_receipt(
        receipt,
        trust_store=trust_store,
        profile=PROFILE_INGEST,
        replay_guard=replay_guard,
        expected=expected,
    )


__all__ = [
    "ALGORITHM_ED25519",
    "CANONICAL_FIELDS",
    "FORMAT_CANONICAL",
    "FORMAT_CONTEXTDESK",
    "FORMAT_CORE",
    "FORMAT_LABS",
    "FORMAT_UNKNOWN",
    "PROFILE_DEFAULT",
    "PROFILE_INGEST",
    "RECEIPT_SCHEMA",
    "ReplayGuard",
    "ReceiptVerification",
    "SCHEME_ED25519",
    "SCHEME_HMAC",
    "SCHEME_UNSIGNED",
    "TRUST_CHAIN_ONLY",
    "TRUST_ED25519",
    "TRUST_HMAC",
    "TRUST_UNTRUSTED",
    "canonical_json",
    "derive_key_id",
    "detect_format",
    "payload_sha256",
    "public_key_bytes",
    "sha256_hex",
    "sign_receipt",
    "verify_for_ingest",
    "verify_receipt",
    "TrustStore",
]
