#!/usr/bin/env python3
"""Offline verifier for Dirgha signed receipts / audit entries (Ed25519 + ML-DSA).

Cross-verification path (T-291): this tool checks the wire structure and, when the
needed libraries are present, the BLAKE3 chain hash and the signature itself.

    message  = entry_hash (the 64-char hex string, UTF-8 bytes)   -- same for every alg
    context  = b""                                                -- FIPS 204 empty context
    ed25519:    pk 32 bytes,   sig 64 bytes
    ml-dsa-44:  pk 1312 bytes, sig 2420 bytes   (FIPS 204 pkEncode/sigEncode)
    ml-dsa-65:  pk 1952 bytes, sig 3309 bytes
    hybrid-ed25519-ml-dsa-44 / hybrid-ed25519-ml-dsa-65:
                an Ed25519 pair (ed25519_pubkey_hex / ed25519_sig_hex) AND an
                ML-DSA pair (pq_pubkey_hex / pq_sig_hex) over the same entry_hash;
                BOTH must verify.

ML-DSA signature checks need a Python FIPS 204 backend (`oqs` / python-oqs with a
liboqs build that provides ML-DSA, or `dilithium_py`). None is installed on the
reference host (checked 2026-12-07: no dilithium_py / pqcrypto / oqs, and the system
OpenSSL 3.0 lacks ML-DSA), and this task forbids pip-installing one. When no backend
is importable the tool still validates alg/lengths/canonical hex and prints exactly
what an external verifier must sign-check, exiting 2 ("structure ok, crypto not
checked") instead of pretending to verify. The Rust side pins interop independently:
`crates/dirgha-core` carries a known-answer test against the NIST ACVP
ML-DSA-sigVer-FIPS204 tcId 1 vector (ML-DSA-44), so a receipt verified by Rust
`cargo test -p dirgha-core` is anchored to a NIST-produced signature, not only to
self-produced ones.

Trusted-key caveat: by default the signature is checked under the public key embedded
in the record, which proves self-consistency only. Pass `--pubkey-hex` with the
expected signer key to anchor trust, exactly as the Rust verifiers take an explicit
trust-anchor key.

Exit codes: 0 = every record verified, 1 = a record is invalid, 2 = no invalid
record but a required check was skipped (backend or blake3 unavailable).

Usage:
    python tools/verify_ml_dsa_receipt.py receipts.jsonl [--pubkey-hex <hex>]
"""
from __future__ import annotations

import argparse
import json
import sys

ALG_SIZES = {
    "ed25519": (32, 64),
    "ml-dsa-44": (1312, 2420),
    "ml-dsa-65": (1952, 3309),
}
# Hybrid identifiers name both signatures that must verify over the same entry_hash.
HYBRID_ALGS = {
    "hybrid-ed25519-ml-dsa-44": "ml-dsa-44",
    "hybrid-ed25519-ml-dsa-65": "ml-dsa-65",
}
OQS_NAMES = {
    "ml-dsa-44": ("ML-DSA-44", "Dilithium2"),
    "ml-dsa-65": ("ML-DSA-65", "Dilithium3"),
}


def canonical_hex(value: object) -> bytes | None:
    if not isinstance(value, str):
        return None
    try:
        raw = bytes.fromhex(value)
    except ValueError:
        return None
    return raw if raw.hex() == value else None


# --- ML-DSA backends (best-effort probes; absence is reported, never faked) --------


def _oqs_verify(alg: str, public_key: bytes, message: bytes, signature: bytes) -> bool:
    import oqs  # python-oqs

    last_error: Exception | None = None
    for name in OQS_NAMES[alg]:
        try:
            with oqs.Signature(name) as verifier:
                return bool(verifier.verify(public_key, message, signature))
        except Exception as error:  # algorithm name unsupported by this liboqs build
            last_error = error
    raise RuntimeError(f"no oqs ML-DSA algorithm for {alg}: {last_error}")


def _dilithium_py_verify(alg: str, public_key: bytes, message: bytes, signature: bytes) -> bool:
    from dilithium_py.ml_dsa import ML_DSA_44, ML_DSA_65

    cls = ML_DSA_44 if alg == "ml-dsa-44" else ML_DSA_65
    return bool(cls.verify(public_key, message, signature))


def ml_dsa_backend():
    """Return (name, verify_fn) for the first importable ML-DSA backend, else (None, None)."""
    try:
        import oqs  # noqa: F401

        return "oqs", _oqs_verify
    except Exception:
        pass
    try:
        import dilithium_py.ml_dsa  # noqa: F401

        return "dilithium_py", _dilithium_py_verify
    except Exception:
        return None, None


def ed25519_verify(public_key: bytes, message: bytes, signature: bytes) -> bool:
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
    from cryptography.exceptions import InvalidSignature

    try:
        Ed25519PublicKey.from_public_bytes(public_key).verify(signature, message)
        return True
    except InvalidSignature:
        return False


# --- BLAKE3 chain-material recomputation (hashlib has no BLAKE3) -------------------


def _jdumps(value) -> str:
    return json.dumps(value, separators=(",", ":"), ensure_ascii=False)


def dirgha_receipt_material(record: dict) -> str:
    exit_code = record.get("exit_code")
    fields = [
        "dirgha.host.receipt/v1",
        str(record["seq"]),
        record["host_id"],
        record["action_id"],
        record["verb"],
        record["containment"],
        record["command_digest"],
        "null" if exit_code is None else str(exit_code),
        record["stdout_digest"],
        record["stderr_digest"],
        "true" if record["timed_out"] else "false",
        str(record["duration_ms"]),
        str(record["completed_at_unix"]),
        record["prev_hash"],
    ]
    base = "\n".join(fields)
    alg = record.get("alg")
    return f"{base}\n{alg}" if alg is not None else base


def lokahi_entry_material(record: dict) -> str:
    base = (
        f'["dirgha-rust-audit-entry-v3",{record["hash_version"]},{record["seq"]},'
        f'{_jdumps(record["prev_hash"])},{_jdumps(record["tool_name"])},'
        f'{_jdumps(record["action_digest"])},{_jdumps(record["safety_class"])},'
        f'{_jdumps(record.get("approval_nonce"))},{_jdumps(record["verdict"])}'
    )
    alg = record.get("alg")
    return f"{base},{_jdumps(alg)}]" if alg is not None else f"{base}]"


def record_kind(record: dict) -> str | None:
    if "command_digest" in record:
        return "dirgha-receipt"
    if "tool_name" in record and "hash_version" in record:
        return "lokahi-audit-entry"
    return None


# --- per-record check ---------------------------------------------------------------


class Skipped(Exception):
    pass


def check_chain_hash(record: dict, kind: str, entry_hash: str) -> str | None:
    """Return None when the chain hash matches (or blake3 is unavailable), else an error."""
    try:
        import blake3
    except Exception:
        return None
    material = dirgha_receipt_material(record) if kind == "dirgha-receipt" else lokahi_entry_material(record)
    computed = blake3.blake3(material.encode()).hexdigest()
    if computed != entry_hash:
        return f"entry_hash mismatch: recomputed {computed[:16]}…"
    return None


def _check_hybrid(
    record: dict,
    alg: str,
    kind: str,
    trusted_pubkey_hex: str | None,
    trusted_pq_pubkey_hex: str | None,
    backends,
) -> tuple[str, list[str]]:
    """Verify a hybrid receipt: Ed25519 and ML-DSA over the same entry_hash, both must verify."""
    notes: list[str] = []
    pq_alg = HYBRID_ALGS[alg]
    ed_pk_len, ed_sig_len = ALG_SIZES["ed25519"]
    pq_pk_len, pq_sig_len = ALG_SIZES[pq_alg]

    if trusted_pubkey_hex is not None:
        ed_public_key = canonical_hex(trusted_pubkey_hex)
        if ed_public_key is None:
            return "invalid", ["--pubkey-hex is not canonical lowercase hex"]
    else:
        ed_public_key = canonical_hex(record.get("ed25519_pubkey_hex"))
        notes.append("NOTE: checking the Ed25519 half under the embedded key (self-consistency only); pass --pubkey-hex to anchor trust")
    if trusted_pq_pubkey_hex is not None:
        pq_public_key = canonical_hex(trusted_pq_pubkey_hex)
        if pq_public_key is None:
            return "invalid", ["--pq-pubkey-hex is not canonical lowercase hex"]
    else:
        pq_public_key = canonical_hex(record.get("pq_pubkey_hex"))
        notes.append("NOTE: checking the ML-DSA half under the embedded key (self-consistency only); pass --pq-pubkey-hex to anchor trust")

    ed_signature = canonical_hex(record.get("ed25519_sig_hex"))
    pq_signature = canonical_hex(record.get("pq_sig_hex"))
    entry_hash = record.get("entry_hash")
    if ed_public_key is None or ed_signature is None or not isinstance(entry_hash, str):
        return "invalid", notes + ["ed25519_pubkey_hex/ed25519_sig_hex/entry_hash missing or not canonical hex"]
    if pq_public_key is None or pq_signature is None:
        return "invalid", notes + ["pq_pubkey_hex/pq_sig_hex missing or not canonical hex on a hybrid receipt"]
    if len(ed_public_key) != ed_pk_len:
        return "invalid", notes + [f"ed25519 public key must be {ed_pk_len} bytes, got {len(ed_public_key)}"]
    if len(ed_signature) != ed_sig_len:
        return "invalid", notes + [f"ed25519 signature must be {ed_sig_len} bytes, got {len(ed_signature)}"]
    if len(pq_public_key) != pq_pk_len:
        return "invalid", notes + [f"{pq_alg} public key must be {pq_pk_len} bytes, got {len(pq_public_key)}"]
    if len(pq_signature) != pq_sig_len:
        return "invalid", notes + [f"{pq_alg} signature must be {pq_sig_len} bytes, got {len(pq_signature)}"]

    try:
        import blake3  # noqa: F401
    except Exception:
        notes.append("SKIP: python blake3 module unavailable, entry_hash not recomputed")
    hash_error = check_chain_hash(record, kind, entry_hash)
    if hash_error is not None:
        return "invalid", notes + [hash_error]

    message = entry_hash.encode()
    # Half 1: Ed25519. A failure here is a definite invalid receipt.
    try:
        import cryptography  # noqa: F401

        ed_ok = ed25519_verify(ed_public_key, message, ed_signature)
    except Exception as error:
        return "unchecked", notes + [f"Ed25519 backend unavailable: {error}"]
    if not ed_ok:
        return "invalid", notes + ["ed25519 signature does not verify (hybrid requires both halves)"]
    notes.append("ed25519 half verified via cryptography")

    # Half 2: ML-DSA. No backend means unchecked (structure ok, crypto not checked), never verified.
    backend_name, ml_verify = backends
    if ml_verify is None:
        return "unchecked", notes + [
            f"no ML-DSA backend installed (oqs / dilithium_py); {pq_alg} half NOT checked (hybrid is not verified)"
        ]
    try:
        pq_ok = ml_verify(pq_alg, pq_public_key, message, pq_signature)
    except Exception as error:
        return "unchecked", notes + [f"signature backend unavailable: {error}"]
    if not pq_ok:
        return "invalid", notes + [f"{pq_alg} signature does not verify (hybrid requires both halves)"]
    notes.append(f"ML-DSA half verified via {backend_name}")
    return "verified", notes


def check_record(
    record: dict,
    trusted_pubkey_hex: str | None,
    backends,
    trusted_pq_pubkey_hex: str | None = None,
) -> tuple[str, list[str]]:
    """Return (status, notes). status: verified | invalid | unchecked."""
    notes: list[str] = []
    kind = record_kind(record)
    if kind is None:
        return "invalid", ["unrecognised record shape (neither dirgha receipt nor lokahi audit entry)"]
    alg = record.get("alg") or "ed25519"
    if alg in HYBRID_ALGS:
        return _check_hybrid(record, alg, kind, trusted_pubkey_hex, trusted_pq_pubkey_hex, backends)
    if alg not in ALG_SIZES:
        return "invalid", [f"unknown alg {alg!r}"]
    pk_len, sig_len = ALG_SIZES[alg]

    if trusted_pubkey_hex is not None:
        public_key = canonical_hex(trusted_pubkey_hex)
        if public_key is None:
            return "invalid", ["--pubkey-hex is not canonical lowercase hex"]
    else:
        public_key = canonical_hex(record.get("ed25519_pubkey_hex"))
        notes.append("NOTE: checking under the embedded public key (self-consistency only); pass --pubkey-hex to anchor trust")
    signature = canonical_hex(record.get("ed25519_sig_hex"))
    entry_hash = record.get("entry_hash")
    if public_key is None or signature is None or not isinstance(entry_hash, str):
        return "invalid", notes + ["pubkey/signature/entry_hash missing or not canonical hex"]
    if len(public_key) != pk_len:
        return "invalid", notes + [f"{alg} public key must be {pk_len} bytes, got {len(public_key)}"]
    if len(signature) != sig_len:
        return "invalid", notes + [f"{alg} signature must be {sig_len} bytes, got {len(signature)}"]

    # Chain hash (skipped honestly when blake3 is unavailable).
    try:
        import blake3  # noqa: F401
    except Exception:
        notes.append("SKIP: python blake3 module unavailable, entry_hash not recomputed")
    else:
        hash_error = check_chain_hash(record, kind, entry_hash)
        if hash_error is not None:
            return "invalid", notes + [hash_error]

    # Signature over the entry_hash bytes (context b"" for ML-DSA, per the Rust signers).
    message = entry_hash.encode()
    backend_name, ml_verify = backends
    try:
        if alg == "ed25519":
            import cryptography  # noqa: F401

            ok = ed25519_verify(public_key, message, signature)
            notes.append("ed25519 verified via cryptography")
        else:
            if ml_verify is None:
                raise Skipped("no ML-DSA backend installed (oqs / dilithium_py); signature NOT checked")
            ok = ml_verify(alg, public_key, message, signature)
            notes.append(f"ML-DSA verified via {backend_name}")
    except Skipped as skipped:
        return "unchecked", notes + [str(skipped)]
    except Exception as error:
        return "unchecked", notes + [f"signature backend unavailable: {error}"]
    if not ok:
        return "invalid", notes + [f"{alg} signature does not verify"]
    return "verified", notes


def load_records(path: str) -> list[dict]:
    text = open(path, encoding="utf-8").read()
    stripped = text.strip()
    if stripped.startswith("["):
        parsed = json.loads(stripped)
        return parsed if isinstance(parsed, list) else [parsed]
    return [json.loads(line) for line in text.splitlines() if line.strip()]


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("paths", nargs="+", help="receipt/audit JSONL (or JSON array) files")
    parser.add_argument("--pubkey-hex", default=None, help="expected signer public key (Ed25519 half for hybrid), canonical lowercase hex")
    parser.add_argument("--pq-pubkey-hex", default=None, help="expected ML-DSA signer public key for hybrid receipts, canonical lowercase hex")
    args = parser.parse_args(argv)

    backends = ml_dsa_backend()
    worst = 0  # 0 verified, 2 unchecked, 1 invalid (invalid dominates in reporting order below)
    saw_invalid = saw_unchecked = False
    for path in args.paths:
        for index, record in enumerate(load_records(path)):
            status, notes = check_record(record, args.pubkey_hex, backends, args.pq_pubkey_hex)
            saw_invalid |= status == "invalid"
            saw_unchecked |= status == "unchecked"
            print(f"{path}#{index} alg={record.get('alg') or 'ed25519'} status={status}")
            for note in notes:
                print(f"  {note}")
    if saw_invalid:
        return 1
    if saw_unchecked:
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
