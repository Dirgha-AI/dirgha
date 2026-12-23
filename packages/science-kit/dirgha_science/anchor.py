"""Unified offline anchor layer built on a small proof-format registry.

Two anchor families share one registry so proof shapes can't drift into two
parallel designs:

* SC7 ELN fixtures — structural offline proofs that bind a bundle hash and can
  be HMAC-signed: ``rfc3161-fixture`` and ``ots-fixture``.
* SC8 release anchors — pluggable provider proofs over a canonical bundle:
  ``ots-style-v1``, ``transparency-log-style-v1``, and ``rfc3161-style-v1``.

Every format is a registered :class:`ProofFormat` handler with a unique
``name``, a ``verify(...)`` method that returns a list of error strings (empty
means verified), and a ``describe()`` summary. :class:`FormatRegistry` rejects a
second registration of an already-known name, so two handlers cannot collide.

The legacy public helpers are preserved as thin wrappers over the registry so
existing callers (``eln.py`` and its tests, the CLI) keep working unchanged:
:func:`verify_anchor_proof`, :func:`make_rfc3161_fixture`,
:func:`make_ots_fixture`, :func:`make_fixture_anchor`,
:func:`create_anchor`, :func:`verify_anchor`, :func:`verify_anchor_file`.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

from .task import canonical_json, sha256_bytes

# --- format names -------------------------------------------------------------

SCHEME_RFC3161 = "rfc3161-fixture"
SCHEME_OTS = "ots-fixture"
ANCHOR_FORMAT = "dirgha-anchor-v1"
HEX_LEN = 64


def bundle_hash(bundle) -> str:
    """Deterministic SHA-256 over a canonical JSON bundle."""
    return sha256_bytes(canonical_json(bundle))


def _is_hex64(value) -> bool:
    return (
        isinstance(value, str)
        and len(value) == HEX_LEN
        and all(ch in "0123456789abcdef" for ch in value)
    )


# --- format registry ----------------------------------------------------------

class ProofFormat:
    """A registered proof/anchor format.

    ``name`` is the canonical unique identifier enforced by
    :class:`FormatRegistry`. ``verify`` returns a list of human-readable error
    strings (an empty list means the proof verified). ``describe`` returns a
    one-line summary. ``create`` (when provided) builds a proof document.
    """

    name: str = ""
    aliases: tuple[str, ...] = ()

    def describe(self) -> str:
        return (getattr(type(self), "__doc__", "") or self.name).strip().splitlines()[0]

    def create(self, *args: Any, **kwargs: Any) -> dict:
        raise NotImplementedError

    def verify(self, *args: Any, **kwargs: Any) -> list[str]:
        raise NotImplementedError


class FormatRegistry:
    """Name-keyed registry of :class:`ProofFormat` handlers.

    Registration is idempotent per handler but rejects a *different* handler
    claiming an already-registered ``name``, so two formats can never share a
    name.
    """

    def __init__(self) -> None:
        self._formats: dict[str, ProofFormat] = {}

    def register(self, fmt: ProofFormat) -> ProofFormat:
        name = fmt.name
        if not name:
            raise ValueError("proof format must declare a non-empty name")
        existing = self._formats.get(name)
        if existing is not None and existing is not fmt:
            raise ValueError(f"duplicate anchor format name: {name!r}")
        self._formats[name] = fmt
        return fmt

    def get(self, name: str) -> ProofFormat:
        try:
            return self._formats[name]
        except KeyError:
            raise ValueError(f"unknown anchor format: {name!r}") from None

    def __contains__(self, name: str) -> bool:
        return name in self._formats

    def names(self) -> list[str]:
        return list(self._formats)

    def handlers(self) -> list[ProofFormat]:
        return list(self._formats.values())


ANCHOR_PROOF_FORMATS = FormatRegistry()


# --- SC7 ELN fixtures ---------------------------------------------------------

_HEX64_RE = re.compile(r"^[a-f0-9]{64}$")
_FIXTURE_GEN_TIME = "2026-01-01T00:00:00Z"
_OTS_DEFAULT_OPS = [
    {"op": "sha256"},
    {"op": "append", "value": "4f5453"},
    {"op": "sha256"},
]


def normalize_scheme(scheme: str) -> str:
    aliases = {
        "rfc3161": SCHEME_RFC3161,
        "rfc3161-fixture": SCHEME_RFC3161,
        "ots": SCHEME_OTS,
        "ots-fixture": SCHEME_OTS,
    }
    key = str(scheme or "").strip().lower()
    if key not in aliases:
        raise ValueError(f"unknown anchor scheme: {scheme!r}")
    return aliases[key]


def _require_hex64(value: Any, name: str) -> str:
    if not isinstance(value, str) or not _HEX64_RE.match(value):
        raise ValueError(f"{name} must be 64 lowercase hex characters")
    return value


def _proof_body(proof: dict) -> dict:
    return {k: v for k, v in proof.items() if k not in ("proof_sha256", "signature")}


def _proof_digest(proof: dict) -> str:
    return sha256_bytes(canonical_json(_proof_body(proof)))


def _finalize_proof(proof: dict, hmac_key: bytes | None) -> dict:
    proof["proof_sha256"] = _proof_digest(proof)
    if hmac_key:
        proof["signature"] = hmac.new(
            hmac_key, canonical_json(_proof_body(proof)), hashlib.sha256
        ).hexdigest()
    return proof


def _imprint(bundle_sha256: str) -> str:
    return sha256_bytes(bundle_sha256.encode("ascii"))


def _apply_ops(start_hex: str, ops: list[dict]) -> str:
    if not isinstance(ops, list) or not ops:
        raise ValueError("ots ops must be a non-empty list")
    data = bytes.fromhex(start_hex)
    for i, op in enumerate(ops):
        if not isinstance(op, dict):
            raise ValueError(f"ots ops[{i}] must be an object")
        kind = op.get("op")
        if kind == "sha256":
            data = hashlib.sha256(data).digest()
        elif kind in ("append", "prepend"):
            value = op.get("value")
            if not isinstance(value, str):
                raise ValueError(f"ots ops[{i}].value must be hex")
            try:
                extra = bytes.fromhex(value)
            except ValueError as exc:
                raise ValueError(f"ots ops[{i}].value is not valid hex") from exc
            data = data + extra if kind == "append" else extra + data
        else:
            raise ValueError(f"ots ops[{i}] unsupported op: {kind!r}")
    return data.hex()


@dataclass
class AnchorVerifyResult:
    ok: bool
    errors: list[str] = field(default_factory=list)
    scheme: str | None = None
    bundle_sha256: str | None = None
    verified_by: str = "none"  # none | fixture-integrity | hmac-verified

    def to_dict(self) -> dict:
        return {
            "ok": self.ok,
            "errors": list(self.errors),
            "scheme": self.scheme,
            "bundle_sha256": self.bundle_sha256,
            "verified_by": self.verified_by,
        }


class _FixtureFormat(ProofFormat):
    """Shared base for the structural HMAC-optional SC7 fixture formats."""

    def verify(self, proof: dict, expected_bundle_sha256: str,
               hmac_key: bytes | None = None) -> list[str]:
        raise NotImplementedError


class Rfc3161FixtureFormat(_FixtureFormat):
    name = SCHEME_RFC3161
    aliases = ("rfc3161",)

    def describe(self) -> str:
        return "RFC 3161-shaped offline timestamp-token fixture (optional HMAC)"

    def create(self, bundle_sha256: str, *, hmac_key: bytes | None = None,
               tsa: str = "offline-fixture-tsa",
               gen_time: str = _FIXTURE_GEN_TIME,
               serial: str = "0001",
               policy: str = "offline-fixture-policy") -> dict:
        bundle = _require_hex64(bundle_sha256, "bundle_sha256")
        proof = {
            "scheme": SCHEME_RFC3161,
            "version": 1,
            "bundle_sha256": bundle,
            "hash_algorithm": "sha256",
            "message_imprint": _imprint(bundle),
            "tsa": tsa,
            "gen_time": gen_time,
            "serial": serial,
            "policy": policy,
            "fixture": True,
            "note": "offline structural fixture; not a cryptographic TSA signature",
        }
        return _finalize_proof(proof, hmac_key)

    def verify(self, proof: dict, expected_bundle_sha256: str,
               hmac_key: bytes | None = None) -> list[str]:
        del hmac_key
        errors: list[str] = []
        if proof.get("hash_algorithm") != "sha256":
            errors.append("rfc3161 proof hash_algorithm must be sha256")
        if proof.get("message_imprint") != _imprint(expected_bundle_sha256):
            errors.append("rfc3161 message_imprint does not bind the bundle hash")
        for field_name in ("tsa", "gen_time", "serial"):
            if not isinstance(proof.get(field_name), str) or not proof.get(field_name):
                errors.append(f"rfc3161 proof missing {field_name}")
        return errors


class OtsFixtureFormat(_FixtureFormat):
    name = SCHEME_OTS
    aliases = ("ots",)

    def describe(self) -> str:
        return "OTS-shaped ops-chain / Merkle-root fixture (optional HMAC)"

    def create(self, bundle_sha256: str, *, hmac_key: bytes | None = None,
               ops: list[dict] | None = None,
               calendar: str = "offline-fixture-calendar",
               anchor_label: str = "offline-fixture") -> dict:
        bundle = _require_hex64(bundle_sha256, "bundle_sha256")
        chosen_ops = [dict(op) for op in (ops if ops is not None else _OTS_DEFAULT_OPS)]
        start = _imprint(bundle)
        root = _apply_ops(start, chosen_ops)
        proof = {
            "scheme": SCHEME_OTS,
            "version": 1,
            "bundle_sha256": bundle,
            "hash_algorithm": "sha256",
            "message_sha256": start,
            "ops": chosen_ops,
            "merkle_root": root,
            "calendar": calendar,
            "anchor": {"kind": "fixture", "label": anchor_label},
            "fixture": True,
            "note": "offline structural fixture; not a calendar-attested timestamp",
        }
        return _finalize_proof(proof, hmac_key)

    def verify(self, proof: dict, expected_bundle_sha256: str,
               hmac_key: bytes | None = None) -> list[str]:
        del hmac_key
        errors: list[str] = []
        if proof.get("hash_algorithm") != "sha256":
            errors.append("ots proof hash_algorithm must be sha256")
        if proof.get("message_sha256") != _imprint(expected_bundle_sha256):
            errors.append("ots message_sha256 does not bind the bundle hash")
        ops = proof.get("ops")
        root = proof.get("merkle_root")
        try:
            computed_root = _apply_ops(_imprint(expected_bundle_sha256), ops) \
                if isinstance(ops, list) else ""
        except (ValueError, TypeError) as exc:
            computed_root = ""
            errors.append(f"ots proof ops invalid: {exc}")
        if not isinstance(root, str) or root != computed_root:
            errors.append("ots merkle_root does not match recomputed ops chain")
        return errors


ANCHOR_PROOF_FORMATS.register(Rfc3161FixtureFormat())
ANCHOR_PROOF_FORMATS.register(OtsFixtureFormat())


def verify_anchor_proof(
    proof: dict | None,
    expected_bundle_sha256: str,
    *,
    hmac_key: bytes | None = None,
) -> AnchorVerifyResult:
    """Verify an offline anchor proof binds ``expected_bundle_sha256``.

    Legacy SC7 entry point. Fails closed when the proof is absent, malformed,
    has a mismatched bundle hash, has a tampered integrity digest or scheme
    body, or when HMAC signing was used and the key is missing or wrong.
    """
    errors: list[str] = []
    try:
        expected = _require_hex64(expected_bundle_sha256, "expected bundle_sha256")
    except ValueError as exc:
        return AnchorVerifyResult(False, [str(exc)])
    if proof is None:
        return AnchorVerifyResult(False, ["anchor proof absent"], bundle_sha256=expected)
    if not isinstance(proof, dict):
        return AnchorVerifyResult(False, ["anchor proof must be a JSON object"],
                                  bundle_sha256=expected)

    raw_scheme = proof.get("scheme")
    try:
        scheme = normalize_scheme(raw_scheme)
    except ValueError as exc:
        return AnchorVerifyResult(False, [str(exc)], scheme=str(raw_scheme),
                                  bundle_sha256=expected)

    stored_bundle = proof.get("bundle_sha256")
    if stored_bundle != expected:
        errors.append("anchor proof bundle_sha256 does not match expected bundle hash")

    stored_digest = proof.get("proof_sha256")
    try:
        computed_digest = _proof_digest(proof)
    except (TypeError, ValueError) as exc:
        computed_digest = ""
        errors.append(f"anchor proof body is not canonical JSON: {exc}")
    if stored_digest != computed_digest:
        errors.append("anchor proof_sha256 mismatch (tampered)")

    verified_by = "fixture-integrity"
    signature = proof.get("signature")
    if signature is not None or hmac_key is not None:
        if hmac_key is None:
            errors.append("anchor proof is signed but no hmac_key was supplied")
        elif signature is None:
            errors.append("anchor proof is missing signature for supplied hmac_key")
        else:
            expected_sig = hmac.new(
                hmac_key, canonical_json(_proof_body(proof)), hashlib.sha256
            ).hexdigest()
            if not isinstance(signature, str) or not hmac.compare_digest(expected_sig, signature):
                errors.append("anchor proof signature invalid")
            else:
                verified_by = "hmac-verified"

    handler = ANCHOR_PROOF_FORMATS.get(scheme)
    if not isinstance(handler, _FixtureFormat):
        errors.append(f"anchor scheme {scheme!r} is not a fixture format")
    else:
        errors.extend(handler.verify(proof, expected, hmac_key=hmac_key))

    return AnchorVerifyResult(
        ok=not errors,
        errors=errors,
        scheme=scheme,
        bundle_sha256=expected,
        verified_by=verified_by if not errors else "none",
    )


def make_rfc3161_fixture(
    bundle_sha256: str,
    *,
    hmac_key: bytes | None = None,
    tsa: str = "offline-fixture-tsa",
    gen_time: str = _FIXTURE_GEN_TIME,
    serial: str = "0001",
    policy: str = "offline-fixture-policy",
) -> dict:
    """Build a deterministic RFC 3161-shaped offline fixture proof."""
    handler = ANCHOR_PROOF_FORMATS.get(SCHEME_RFC3161)
    return handler.create(bundle_sha256, hmac_key=hmac_key, tsa=tsa,
                          gen_time=gen_time, serial=serial, policy=policy)


def make_ots_fixture(
    bundle_sha256: str,
    *,
    hmac_key: bytes | None = None,
    ops: list[dict] | None = None,
    calendar: str = "offline-fixture-calendar",
    anchor_label: str = "offline-fixture",
) -> dict:
    """Build a deterministic OTS-shaped offline fixture proof."""
    handler = ANCHOR_PROOF_FORMATS.get(SCHEME_OTS)
    return handler.create(bundle_sha256, hmac_key=hmac_key, ops=ops,
                          calendar=calendar, anchor_label=anchor_label)


@runtime_checkable
class AnchorProvider(Protocol):
    """Hook interface for anchoring a bundle hash and verifying its proof."""

    scheme: str

    def create(self, bundle_sha256: str) -> dict: ...

    def verify(self, proof: dict | None, expected_bundle_sha256: str) -> AnchorVerifyResult: ...


class FixtureAnchorProvider:
    """Deterministic offline anchor provider for tests and dry runs."""

    def __init__(
        self,
        scheme: str = SCHEME_RFC3161,
        *,
        hmac_key: bytes | None = None,
        **kwargs: Any,
    ) -> None:
        self.scheme = normalize_scheme(scheme)
        self.hmac_key = hmac_key
        self.kwargs = dict(kwargs)

    def create(self, bundle_sha256: str) -> dict:
        handler = ANCHOR_PROOF_FORMATS.get(self.scheme)
        return handler.create(bundle_sha256, hmac_key=self.hmac_key, **self.kwargs)

    def verify(self, proof: dict | None, expected_bundle_sha256: str) -> AnchorVerifyResult:
        return verify_anchor_proof(proof, expected_bundle_sha256, hmac_key=self.hmac_key)


def make_fixture_anchor(scheme: str = SCHEME_RFC3161, **kwargs: Any) -> FixtureAnchorProvider:
    """Factory for an offline fixture provider (``rfc3161`` or ``ots``)."""
    return FixtureAnchorProvider(scheme, **kwargs)


# --- SC8 release anchors ------------------------------------------------------

@dataclass
class AnchorVerifyReport:
    ok: bool
    errors: list[str] = field(default_factory=list)
    provider: str | None = None
    bundle_hash: str | None = None

    def to_dict(self) -> dict:
        return {
            "ok": self.ok,
            "errors": list(self.errors),
            "provider": self.provider,
            "bundle_hash": self.bundle_hash,
        }


class OtsStyleProvider(ProofFormat):
    name = "ots-style-v1"
    aliases = ("ots-style",)
    provider_id = "ots-style-v1"
    scheme = "hash-commitment-v1"

    def describe(self) -> str:
        return "hash-commitment anchor (nonce + commitment over canonical bundle hash)"

    def create(self, bundle, nonce: str | None = None) -> dict:
        h = bundle_hash(bundle)
        if nonce is None:
            nonce = sha256_bytes(canonical_json({"provider": self.provider_id, "bundle_hash": h}))
        commitment = sha256_bytes(canonical_json({
            "provider": self.provider_id,
            "scheme": self.scheme,
            "bundle_hash": h,
            "nonce": nonce,
            "kind": "hash-commitment",
        }))
        return {
            "provider": self.provider_id,
            "scheme": self.scheme,
            "bundle_hash": h,
            "nonce": nonce,
            "commitment": commitment,
        }

    def verify(self, proof: dict, expected_hash: str, public_key=None) -> list[str]:
        del public_key
        errors: list[str] = []
        if proof.get("provider") != self.provider_id:
            errors.append("proof provider mismatch")
        if proof.get("scheme") != self.scheme:
            errors.append("proof scheme mismatch")
        if proof.get("bundle_hash") != expected_hash:
            errors.append("proof bundle_hash does not match expected bundle hash")
        nonce = proof.get("nonce")
        commitment = proof.get("commitment")
        if not isinstance(nonce, str) or not nonce:
            errors.append("proof nonce missing")
        if not _is_hex64(commitment):
            errors.append("proof commitment missing or malformed")
        if not errors:
            recomputed = sha256_bytes(canonical_json({
                "provider": self.provider_id,
                "scheme": self.scheme,
                "bundle_hash": expected_hash,
                "nonce": nonce,
                "kind": "hash-commitment",
            }))
            if recomputed != commitment:
                errors.append("proof commitment mismatch")
        return errors


def _merkle_node(left: bytes, right: bytes) -> bytes:
    return hashlib.sha256(b"\x01" + left + right).digest()


def _largest_pow2_less(n: int) -> int:
    k = 1
    while k * 2 < n:
        k *= 2
    return k


def _merkle_root(leaves: list[bytes]) -> bytes:
    if not leaves:
        return hashlib.sha256(b"").digest()
    if len(leaves) == 1:
        return leaves[0]
    k = _largest_pow2_less(len(leaves))
    return _merkle_node(_merkle_root(leaves[:k]), _merkle_root(leaves[k:]))


def _inclusion_path(leaves: list[bytes], index: int) -> list[bytes]:
    if len(leaves) == 1:
        return []
    k = _largest_pow2_less(len(leaves))
    if index < k:
        return _inclusion_path(leaves[:k], index) + [_merkle_root(leaves[k:])]
    return _inclusion_path(leaves[k:], index - k) + [_merkle_root(leaves[:k])]


def _tree_head(root: bytes, size: int) -> bytes:
    """Bind tree size into the published root so tree_size tamper fails."""
    return hashlib.sha256(b"\x01root-v1:" + size.to_bytes(8, "big") + root).digest()


def _root_from_inclusion(leaf: bytes, index: int, size: int, path: list[bytes]) -> bytes | None:
    if size < 1 or index < 0 or index >= size:
        return None
    h = leaf
    idx = index
    n = size
    pos = 0
    while n > 1:
        if pos >= len(path):
            return None
        sibling = path[pos]
        pos += 1
        k = _largest_pow2_less(n)
        if idx < k:
            h = _merkle_node(h, sibling)
            n = k
        else:
            h = _merkle_node(sibling, h)
            idx -= k
            n -= k
    if pos != len(path):
        return None
    return h


def _leaf_hash(bundle_digest: str) -> bytes:
    return hashlib.sha256(b"\x00" + bundle_digest.encode("utf-8")).digest()


class TransparencyLogStyleProvider(ProofFormat):
    name = "transparency-log-style-v1"
    aliases = ("transparency-log",)
    provider_id = "transparency-log-style-v1"
    scheme = "merkle-inclusion-v1"

    def describe(self) -> str:
        return "Merkle inclusion proof in a fixture transparency log (size-bound root)"

    def create(self, bundle, log_entries: list | None = None, index: int | None = None) -> dict:
        h = bundle_hash(bundle)
        if log_entries is None:
            log_entries = [h]
            index = 0
        if not isinstance(log_entries, list) or not log_entries:
            raise ValueError("log_entries must be a non-empty list")
        digests = [bundle_hash(e) if not isinstance(e, str) else e for e in log_entries]
        if index is None:
            index = 0
        if not isinstance(index, int) or index < 0 or index >= len(digests):
            raise ValueError("index out of range for log_entries")
        if digests[index] != h:
            raise ValueError("bundle hash is not present at the selected log index")
        leaves = [_leaf_hash(d) for d in digests]
        path = _inclusion_path(leaves, index)
        return {
            "provider": self.provider_id,
            "scheme": self.scheme,
            "bundle_hash": h,
            "leaf_hash": leaves[index].hex(),
            "log_index": index,
            "tree_size": len(leaves),
            "root_hash": _tree_head(_merkle_root(leaves), len(leaves)).hex(),
            "inclusion_path": [p.hex() for p in path],
        }

    def verify(self, proof: dict, expected_hash: str, public_key=None) -> list[str]:
        del public_key
        errors: list[str] = []
        if proof.get("provider") != self.provider_id:
            errors.append("proof provider mismatch")
        if proof.get("scheme") != self.scheme:
            errors.append("proof scheme mismatch")
        if proof.get("bundle_hash") != expected_hash:
            errors.append("proof bundle_hash does not match expected bundle hash")
        leaf_hex = proof.get("leaf_hash")
        root_hex = proof.get("root_hash")
        index = proof.get("log_index")
        size = proof.get("tree_size")
        path = proof.get("inclusion_path")
        if not _is_hex64(leaf_hex):
            errors.append("proof leaf_hash missing or malformed")
        if not _is_hex64(root_hex):
            errors.append("proof root_hash missing or malformed")
        if not isinstance(index, int) or isinstance(index, bool) or index < 0:
            errors.append("proof log_index missing or malformed")
        if not isinstance(size, int) or isinstance(size, bool) or size < 1:
            errors.append("proof tree_size missing or malformed")
        if not isinstance(path, list) or not all(_is_hex64(p) for p in path):
            errors.append("proof inclusion_path missing or malformed")
        if errors:
            return errors
        if index >= size:
            errors.append("proof log_index out of range")
            return errors
        if leaf_hex != _leaf_hash(expected_hash).hex():
            errors.append("proof leaf_hash does not bind bundle hash")
            return errors
        try:
            path_bytes = [bytes.fromhex(p) for p in path]
        except ValueError:
            errors.append("proof inclusion_path malformed hex")
            return errors
        root = _root_from_inclusion(bytes.fromhex(leaf_hex), index, size, path_bytes)
        if root is None:
            errors.append("proof inclusion_path does not match tree shape")
        elif _tree_head(root, size).hex() != root_hex:
            errors.append("proof Merkle root mismatch")
        return errors


class Rfc3161StyleProvider(ProofFormat):
    name = "rfc3161-style-v1"
    aliases = ("rfc3161-style",)
    provider_id = "rfc3161-style-v1"
    scheme = "timestamp-token-v1"

    def describe(self) -> str:
        return "signed timestamp token (Ed25519 over the token body)"

    def create(self, bundle, private_key=None, gen_time: str = "2026-01-01T00:00:00Z",
               serial: str | None = None) -> dict:
        if private_key is None:
            raise ValueError("private_key required for rfc3161-style anchor")
        from . import signing

        h = bundle_hash(bundle)
        if serial is None:
            serial = sha256_bytes(canonical_json({
                "provider": self.provider_id,
                "bundle_hash": h,
                "gen_time": gen_time,
            }))[:16]
        tst_info = {
            "version": 1,
            "hash_algorithm": "sha256",
            "message_imprint": h,
            "gen_time": gen_time,
            "serial": serial,
        }
        signature = signing.sign(private_key, canonical_json(tst_info)).hex()
        return {
            "provider": self.provider_id,
            "scheme": self.scheme,
            "bundle_hash": h,
            "tst_info": tst_info,
            "signature": signature,
        }

    def verify(self, proof: dict, expected_hash: str, public_key=None) -> list[str]:
        errors: list[str] = []
        if proof.get("provider") != self.provider_id:
            errors.append("proof provider mismatch")
        if proof.get("scheme") != self.scheme:
            errors.append("proof scheme mismatch")
        if proof.get("bundle_hash") != expected_hash:
            errors.append("proof bundle_hash does not match expected bundle hash")
        tst_info = proof.get("tst_info")
        signature = proof.get("signature")
        if not isinstance(tst_info, dict):
            errors.append("proof tst_info missing")
        else:
            if tst_info.get("version") != 1:
                errors.append("tst_info version mismatch")
            if tst_info.get("hash_algorithm") != "sha256":
                errors.append("tst_info hash_algorithm must be sha256")
            if tst_info.get("message_imprint") != expected_hash:
                errors.append("tst_info message_imprint does not bind bundle hash")
            for field_name in ("gen_time", "serial"):
                if not isinstance(tst_info.get(field_name), str) or not tst_info.get(field_name):
                    errors.append(f"tst_info {field_name} missing")
        if not isinstance(signature, str) or not signature:
            errors.append("proof signature missing")
        if public_key is None:
            errors.append("public key required to verify timestamp token")
        if errors:
            return errors
        from . import signing

        if isinstance(public_key, (bytes, bytearray)):
            public_key = signing.load_public(bytes(public_key))
        try:
            sig_bytes = bytes.fromhex(signature)
        except ValueError:
            errors.append("proof signature malformed hex")
            return errors
        if not signing.verify(public_key, canonical_json(tst_info), sig_bytes):
            errors.append("timestamp token signature verification failed")
        return errors


ANCHOR_PROOF_FORMATS.register(OtsStyleProvider())
ANCHOR_PROOF_FORMATS.register(TransparencyLogStyleProvider())
ANCHOR_PROOF_FORMATS.register(Rfc3161StyleProvider())

# Backwards-compatible provider name maps (SC8).
PROVIDERS = {
    OtsStyleProvider.provider_id: OtsStyleProvider,
    TransparencyLogStyleProvider.provider_id: TransparencyLogStyleProvider,
    Rfc3161StyleProvider.provider_id: Rfc3161StyleProvider,
}

PROVIDER_ALIASES = {
    "ots": OtsStyleProvider.provider_id,
    "ots-style": OtsStyleProvider.provider_id,
    "transparency-log": TransparencyLogStyleProvider.provider_id,
    "rfc3161": Rfc3161StyleProvider.provider_id,
}


def resolve_provider(name: str):
    """Resolve a provider alias/name to a :class:`ProofFormat` handler instance."""
    key = PROVIDER_ALIASES.get(name, name)
    handler = ANCHOR_PROOF_FORMATS.get(key)
    if handler.name not in PROVIDERS:
        raise ValueError(f"unknown anchor provider: {name}")
    return handler


def create_anchor(bundle, provider: str = "ots-style-v1", **kwargs) -> dict:
    """Create a portable anchor document binding ``bundle``'s hash."""
    prov = resolve_provider(provider)
    proof = prov.create(bundle, **kwargs)
    return {
        "format": ANCHOR_FORMAT,
        "provider": prov.name,
        "bundle_hash": bundle_hash(bundle),
        "proof": proof,
    }


def verify_anchor(anchor, bundle=None, expected_hash: str | None = None,
                  public_key=None) -> AnchorVerifyReport:
    """Independently verify an anchor document against a bundle or hash.

    Fails closed: an absent/malformed document, unknown provider, missing key,
    or any hash/signature mismatch returns ``ok=False`` with reasons.
    """
    errors: list[str] = []
    if anchor is None:
        return AnchorVerifyReport(False, ["anchor document missing"])
    if not isinstance(anchor, dict):
        return AnchorVerifyReport(False, ["anchor document must be a JSON object"])
    provider_id = anchor.get("provider")
    doc_hash = anchor.get("bundle_hash")
    if anchor.get("format") != ANCHOR_FORMAT:
        errors.append(f"anchor format must be {ANCHOR_FORMAT}")
    if provider_id not in PROVIDERS:
        errors.append(f"unknown anchor provider: {provider_id!r}")
    if not _is_hex64(doc_hash):
        errors.append("anchor bundle_hash missing or malformed")
    proof = anchor.get("proof")
    if not isinstance(proof, dict):
        errors.append("anchor proof missing")

    bound_hash: str | None = None
    if bundle is not None:
        bound_hash = bundle_hash(bundle)
    if expected_hash is not None:
        if not _is_hex64(expected_hash):
            errors.append("expected_hash malformed")
        elif bound_hash is not None and expected_hash != bound_hash:
            errors.append("expected_hash does not match supplied bundle")
        else:
            bound_hash = expected_hash
    if bound_hash is None:
        errors.append("no bundle or expected_hash supplied for independent binding")
    elif _is_hex64(doc_hash) and bound_hash != doc_hash:
        errors.append("anchor bundle_hash does not match bundle hash")

    if errors:
        return AnchorVerifyReport(False, errors, provider_id, bound_hash or doc_hash)

    if proof.get("provider") != provider_id:
        errors.append("proof provider does not match anchor provider")
    if proof.get("bundle_hash") != bound_hash:
        errors.append("proof bundle_hash does not match bound hash")

    prov = PROVIDERS[provider_id]()
    if isinstance(prov, Rfc3161StyleProvider):
        errors.extend(prov.verify(proof, bound_hash, public_key=public_key))
    else:
        errors.extend(prov.verify(proof, bound_hash))
    return AnchorVerifyReport(not errors, errors, provider_id, bound_hash)


def write_anchor(path: str | Path, anchor: dict) -> Path:
    dest = Path(path)
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(json.dumps(anchor, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    return dest


def verify_anchor_file(anchor_path: str | Path, bundle=None,
                       expected_hash: str | None = None,
                       public_key=None) -> AnchorVerifyReport:
    p = Path(anchor_path)
    if not p.is_file():
        return AnchorVerifyReport(False, [f"anchor file missing: {p.name}"])
    try:
        anchor = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return AnchorVerifyReport(False, [f"anchor file unreadable: {exc}"])
    return verify_anchor(anchor, bundle=bundle, expected_hash=expected_hash,
                         public_key=public_key)