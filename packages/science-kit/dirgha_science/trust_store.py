"""Offline trust store for signed receipts: key_id -> Ed25519 public key.

Keys are addressed by an explicit ``key_id`` carried in canonical receipts.
Revoked keys stay in the store (status ``revoked``) so verification fails with
a named ``key_revoked`` reason instead of an ambiguous unknown-key error.
Public keys are raw 32-byte Ed25519 keys encoded as base64 in JSON.

No third-party imports: the store validates shape and encoding only; the
canonical verifier in ``dirgha_science.receipts`` performs the signature
check with the resolved key.
"""
from __future__ import annotations

import base64
import json
from dataclasses import dataclass, replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping

TRUST_STORE_SCHEMA = "dirgha.trust-store/v1"
ALGORITHM_ED25519 = "Ed25519"
STATUS_ACTIVE = "active"
STATUS_REVOKED = "revoked"

_KEY_FIELDS = (
    "key_id",
    "algorithm",
    "public_key",
    "status",
    "not_before",
    "revoked_at",
    "revocation_reason",
)
_REQUIRED_KEY_FIELDS = ("key_id", "algorithm", "public_key", "status")


class TrustStoreError(ValueError):
    """Malformed trust store or invalid key operation."""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _decode_public_key(value: Any) -> bytes:
    if hasattr(value, "public_bytes_raw"):
        raw = value.public_bytes_raw()
    elif isinstance(value, (bytes, bytearray)):
        raw = bytes(value)
    elif isinstance(value, str):
        try:
            raw = base64.b64decode(value.encode("ascii"), validate=True)
        except Exception as exc:  # noqa: BLE001
            raise TrustStoreError("public_key is not valid base64") from exc
    else:
        raise TrustStoreError(
            "public_key must be raw 32 bytes, base64 text, or an Ed25519 public key"
        )
    if not isinstance(raw, (bytes, bytearray)) or len(raw) != 32:
        raise TrustStoreError("Ed25519 public_key must decode to exactly 32 bytes")
    return bytes(raw)


@dataclass(frozen=True)
class TrustedKey:
    key_id: str
    public_key: bytes
    algorithm: str = ALGORITHM_ED25519
    status: str = STATUS_ACTIVE
    not_before: str | None = None
    revoked_at: str | None = None
    revocation_reason: str | None = None

    @property
    def revoked(self) -> bool:
        return self.status == STATUS_REVOKED

    @property
    def public_key_base64(self) -> str:
        return base64.b64encode(self.public_key).decode("ascii")

    def to_dict(self) -> dict[str, Any]:
        data: dict[str, Any] = {
            "key_id": self.key_id,
            "algorithm": self.algorithm,
            "public_key": self.public_key_base64,
            "status": self.status,
        }
        if self.not_before is not None:
            data["not_before"] = self.not_before
        if self.revoked_at is not None:
            data["revoked_at"] = self.revoked_at
        if self.revocation_reason is not None:
            data["revocation_reason"] = self.revocation_reason
        return data

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> TrustedKey:
        if not isinstance(data, Mapping):
            raise TrustStoreError("trusted key entry must be an object")
        unknown = sorted(set(data) - set(_KEY_FIELDS))
        if unknown:
            raise TrustStoreError(f"unknown trusted key fields: {unknown}")
        missing = [name for name in _REQUIRED_KEY_FIELDS if name not in data]
        if missing:
            raise TrustStoreError(f"missing trusted key fields: {missing}")
        key_id = data["key_id"]
        if not isinstance(key_id, str) or not key_id.strip():
            raise TrustStoreError("key_id must be a non-empty string")
        algorithm = data["algorithm"]
        if algorithm != ALGORITHM_ED25519:
            raise TrustStoreError(f"unsupported key algorithm: {algorithm!r}")
        status = data["status"]
        if status not in (STATUS_ACTIVE, STATUS_REVOKED):
            raise TrustStoreError(f"unsupported key status: {status!r}")
        for optional in ("not_before", "revoked_at", "revocation_reason"):
            value = data.get(optional)
            if value is not None and not isinstance(value, str):
                raise TrustStoreError(f"{optional} must be a string or null")
        return cls(
            key_id=key_id,
            public_key=_decode_public_key(data["public_key"]),
            algorithm=algorithm,
            status=status,
            not_before=data.get("not_before"),
            revoked_at=data.get("revoked_at"),
            revocation_reason=data.get("revocation_reason"),
        )


class TrustStore:
    """Mutable trust store with key_id lookup and revocation."""

    def __init__(self, keys: list[TrustedKey] | None = None):
        self._keys: dict[str, TrustedKey] = {}
        for entry in keys or []:
            self._insert(entry)

    def _insert(self, entry: TrustedKey) -> None:
        if entry.key_id in self._keys:
            raise TrustStoreError(f"duplicate key_id: {entry.key_id}")
        for existing in self._keys.values():
            if existing.public_key == entry.public_key:
                raise TrustStoreError(
                    f"duplicate public key material under {existing.key_id!r} "
                    f"and {entry.key_id!r}"
                )
        self._keys[entry.key_id] = entry

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> TrustStore:
        if not isinstance(data, Mapping):
            raise TrustStoreError("trust store must be an object")
        unknown = sorted(set(data) - {"schema", "keys"})
        if unknown:
            raise TrustStoreError(f"unknown trust store fields: {unknown}")
        if data.get("schema") != TRUST_STORE_SCHEMA:
            raise TrustStoreError(
                f"unsupported trust store schema: {data.get('schema')!r}"
            )
        keys = data.get("keys")
        if not isinstance(keys, list):
            raise TrustStoreError("trust store keys must be a list")
        return cls([TrustedKey.from_dict(entry) for entry in keys])

    @classmethod
    def from_file(cls, path: str | Path) -> TrustStore:
        try:
            data = json.loads(Path(path).read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise TrustStoreError(f"cannot read trust store: {exc}") from exc
        return cls.from_dict(data)

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema": TRUST_STORE_SCHEMA,
            "keys": [entry.to_dict() for entry in self._keys.values()],
        }

    def save(self, path: str | Path) -> None:
        Path(path).write_text(
            json.dumps(self.to_dict(), indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )

    def add_key(
        self,
        key_id: str,
        public_key: Any,
        *,
        not_before: str | None = None,
    ) -> TrustedKey:
        entry = TrustedKey(
            key_id=key_id,
            public_key=_decode_public_key(public_key),
            not_before=not_before,
        )
        self._insert(entry)
        return entry

    def revoke(
        self,
        key_id: str,
        *,
        at: str | None = None,
        reason: str | None = None,
    ) -> TrustedKey:
        existing = self._keys.get(key_id)
        if existing is None:
            raise TrustStoreError(f"unknown key_id: {key_id}")
        updated = replace(
            existing,
            status=STATUS_REVOKED,
            revoked_at=at or _now(),
            revocation_reason=reason,
        )
        self._keys[key_id] = updated
        return updated

    def lookup(self, key_id: str) -> TrustedKey | None:
        return self._keys.get(key_id)

    def find_by_public_key(self, public_key: bytes) -> TrustedKey | None:
        raw = bytes(public_key)
        for entry in self._keys.values():
            if entry.public_key == raw:
                return entry
        return None

    def active_keys(self) -> list[TrustedKey]:
        return [entry for entry in self._keys.values() if entry.status == STATUS_ACTIVE]

    def revoked_keys(self) -> list[TrustedKey]:
        return [entry for entry in self._keys.values() if entry.status == STATUS_REVOKED]

    def key_ids(self) -> list[str]:
        return list(self._keys)

    def __contains__(self, key_id: str) -> bool:
        return key_id in self._keys

    def __len__(self) -> int:
        return len(self._keys)


__all__ = [
    "ALGORITHM_ED25519",
    "STATUS_ACTIVE",
    "STATUS_REVOKED",
    "TRUST_STORE_SCHEMA",
    "TrustStore",
    "TrustStoreError",
    "TrustedKey",
]
