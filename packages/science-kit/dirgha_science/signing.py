"""Ed25519 signing for run receipts (M1). Falls back to a clear error if the
`cryptography` package is absent — HMAC dev scheme remains available.
Keys are PEM bytes; receipts carry only signatures + scheme name, never key material.
"""
from __future__ import annotations


def _crypto():
    try:
        from cryptography.hazmat.primitives.asymmetric.ed25519 import (
            Ed25519PrivateKey,
            Ed25519PublicKey,
        )
        from cryptography.hazmat.primitives.serialization import (
            Encoding,
            NoEncryption,
            PrivateFormat,
            PublicFormat,
        )
    except ImportError as exc:  # pragma: no cover
        raise RuntimeError("cryptography package required for Ed25519: pip install cryptography") from exc
    return Ed25519PrivateKey, Ed25519PublicKey, Encoding, NoEncryption, PrivateFormat, PublicFormat


def generate_keypair() -> tuple[bytes, bytes]:
    priv_cls, _, enc, noenc, priv_fmt, pub_fmt = _crypto()
    key = priv_cls.generate()
    priv_pem = key.private_bytes(enc.PEM, priv_fmt.PKCS8, noenc())
    pub_pem = key.public_key().public_bytes(enc.PEM, pub_fmt.SubjectPublicKeyInfo)
    return priv_pem, pub_pem


def load_private(pem: bytes):
    priv_cls, _, enc, noenc, priv_fmt, pub_fmt = _crypto()
    from cryptography.hazmat.primitives.serialization import load_pem_private_key

    return load_pem_private_key(pem, password=None)


def load_public(pem: bytes):
    from cryptography.hazmat.primitives.serialization import load_pem_public_key

    return load_pem_public_key(pem)


def sign(private_key, message: bytes) -> bytes:
    return private_key.sign(message)


def verify(public_key, message: bytes, signature: bytes) -> bool:
    try:
        public_key.verify(signature, message)
        return True
    except Exception:
        return False
