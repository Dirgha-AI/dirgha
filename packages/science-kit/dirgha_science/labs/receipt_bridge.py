"""Compatibility shim over the canonical receipt verifier.

Historically this module detected and verified three receipt dialects by
hand. Verification now lives in :mod:`dirgha_science.receipts`, which covers
the canonical ``dirgha.receipt/v1`` schema plus the legacy ``labs``,
``contextdesk`` and ``core`` dialects with one trust model.

``verify_any`` keeps its old return contract
``{"ok": bool, "format": str, "reason": str}`` and its legacy defaults:

* labs/contextdesk receipts without a trust store fall back to the embedded
  public key for backwards compatibility (``trust_embedded_key``).
* ``unsigned-dev`` is rejected unless the caller passes
  ``allow_unsigned=True``.
* core HMAC receipts need ``core_hmac_key``; core Ed25519 receipts need
  ``core_public_pem`` or a trust store.

New callers should pass ``trust_store`` (or use ``profile="ingest"`` /
``receipts.verify_for_ingest``) so embedded keys are never trusted and
revoked keys fail closed. ``verify_any`` never raises on a malformed receipt.
"""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from ..receipts import (
    FORMAT_CANONICAL,
    FORMAT_CONTEXTDESK,
    FORMAT_CORE,
    FORMAT_LABS,
    FORMAT_UNKNOWN,
    PROFILE_DEFAULT,
    SCHEME_ED25519,
    SCHEME_HMAC,
    SCHEME_UNSIGNED,
    detect_format,
    verify_receipt,
)

__all__ = [
    "FORMAT_CANONICAL",
    "FORMAT_CONTEXTDESK",
    "FORMAT_CORE",
    "FORMAT_LABS",
    "FORMAT_UNKNOWN",
    "SCHEME_ED25519",
    "SCHEME_HMAC",
    "SCHEME_UNSIGNED",
    "detect_format",
    "verify_any",
]


def _result(ok: bool, fmt: str, reason: str) -> dict[str, Any]:
    return {"ok": bool(ok), "format": fmt, "reason": reason}


def verify_any(
    receipt: Any,
    *,
    core_public_pem: Any = None,
    allow_unsigned: bool = False,
    core_hmac_key: Any = None,
    labs_public_key: Any = None,
    trust_store: Any = None,
    profile: str = PROFILE_DEFAULT,
    replay_guard: Any = None,
    expected: Any = None,
    key_id: str | None = None,
) -> dict[str, Any]:
    """Verify any supported receipt dialect; fail closed, never raise.

    ``trust_store`` resolves canonical ``key_id`` references and pins legacy
    embedded keys to registered active key material. ``profile="ingest"``
    additionally rejects HMAC-only and unsigned/chain-only receipts.
    """
    fmt = detect_format(receipt)
    if fmt == FORMAT_UNKNOWN:
        if (
            isinstance(receipt, Mapping)
            and "schema" in receipt
            and receipt.get("schema") != "dirgha.receipt/v1"
        ):
            return _result(False, FORMAT_UNKNOWN, "unsupported_schema")
        return _result(False, FORMAT_UNKNOWN, "unknown_format")

    if fmt == FORMAT_CORE:
        public_key = core_public_pem
    elif fmt in (FORMAT_LABS, FORMAT_CONTEXTDESK):
        public_key = labs_public_key
    else:
        public_key = None

    try:
        result = verify_receipt(
            receipt,
            trust_store=trust_store,
            public_key=public_key,
            key_id=key_id,
            profile=profile,
            replay_guard=replay_guard,
            expected=expected,
            allow_unsigned=allow_unsigned,
            hmac_key=core_hmac_key,
            trust_embedded_key=(trust_store is None and profile == PROFILE_DEFAULT),
        )
    except Exception:  # noqa: BLE001 - bridge contract: never raise on bad input
        return _result(False, fmt, "verification_failed")
    return _result(result.ok, result.format, result.reason)
