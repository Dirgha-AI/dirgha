#!/usr/bin/env python3
"""Tests for tools/verify_ml_dsa_receipt.py (hybrid receipt verification).

Run: python3 -m unittest tools/test_verify_ml_dsa_receipt.py -v

A hybrid receipt carries an Ed25519 pair and an ML-DSA pair over the same entry_hash and
BOTH must verify. With no ML-DSA backend installed (as on the reference host) the tool must
report `unchecked`, never `verified`; a broken Ed25519 half is `invalid` regardless.
"""
from __future__ import annotations

import importlib.util
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("verify_ml_dsa_receipt", ROOT / "tools" / "verify_ml_dsa_receipt.py")
verifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verifier)

try:
    import blake3
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
except Exception:  # pragma: no cover - reported as a skip below
    blake3 = None
    Ed25519PrivateKey = None


def hybrid_receipt(ed_private, pq_sig_hex: str, alg: str = "hybrid-ed25519-ml-dsa-44") -> dict:
    ed_public = ed_private.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
    record = {
        "schema": "dirgha.host.receipt/v1",
        "seq": 0,
        "host_id": "loopback-1",
        "action_id": "a0",
        "verb": "run",
        "containment": "none",
        "command_digest": blake3.blake3(b"echo one").hexdigest(),
        "exit_code": 0,
        "stdout_digest": blake3.blake3(b"one").hexdigest(),
        "stderr_digest": blake3.blake3(b"").hexdigest(),
        "timed_out": False,
        "duration_ms": 1,
        "completed_at_unix": 10,
        "prev_hash": "0" * 64,
        "entry_hash": "",
        "alg": alg,
        "ed25519_pubkey_hex": ed_public.hex(),
        "ed25519_sig_hex": "",
        "pq_pubkey_hex": "11" * 1312,
        "pq_sig_hex": pq_sig_hex,
    }
    record["entry_hash"] = blake3.blake3(verifier.dirgha_receipt_material(record).encode()).hexdigest()
    record["ed25519_sig_hex"] = ed_private.sign(record["entry_hash"].encode()).hex()
    return record


@unittest.skipIf(blake3 is None or Ed25519PrivateKey is None, "blake3 and cryptography are required")
class HybridReceiptVerifierTests(unittest.TestCase):
    def setUp(self) -> None:
        self.key = Ed25519PrivateKey.generate()
        self.pq_sig = "22" * 2420

    def test_verified_only_when_both_halves_verify(self) -> None:
        record = hybrid_receipt(self.key, self.pq_sig)
        status, notes = verifier.check_record(record, None, verifier.ml_dsa_backend())
        joined = "\n".join(notes)
        if verifier.ml_dsa_backend()[0] is None:
            # No ML-DSA backend here: the Ed25519 half passed but the receipt is NOT verified.
            self.assertEqual(status, "unchecked")
            self.assertIn("ed25519 half verified", joined)
            self.assertIn("NOT checked", joined)
        else:
            self.assertEqual(status, "invalid", "a dummy ML-DSA signature must never verify")

    def test_broken_ed25519_half_is_invalid(self) -> None:
        record = hybrid_receipt(self.key, self.pq_sig)
        record["ed25519_sig_hex"] = ("0" if record["ed25519_sig_hex"][0] != "0" else "1") + record["ed25519_sig_hex"][1:]
        status, notes = verifier.check_record(record, None, verifier.ml_dsa_backend())
        self.assertEqual(status, "invalid")
        self.assertIn("ed25519 signature does not verify", "\n".join(notes))

    def test_missing_ml_dsa_half_is_invalid(self) -> None:
        record = hybrid_receipt(self.key, self.pq_sig)
        del record["pq_sig_hex"]
        status, notes = verifier.check_record(record, None, verifier.ml_dsa_backend())
        self.assertEqual(status, "invalid")
        self.assertIn("pq_pubkey_hex/pq_sig_hex missing", "\n".join(notes))

    def test_wrong_lengths_are_invalid(self) -> None:
        record = hybrid_receipt(self.key, "22" * 10)
        status, _ = verifier.check_record(record, None, verifier.ml_dsa_backend())
        self.assertEqual(status, "invalid")

    def test_unknown_hybrid_parameter_set_is_invalid(self) -> None:
        record = hybrid_receipt(self.key, self.pq_sig, alg="hybrid-ed25519-ml-dsa-87")
        status, notes = verifier.check_record(record, None, verifier.ml_dsa_backend())
        self.assertEqual(status, "invalid")
        self.assertIn("unknown alg", "\n".join(notes))

    def test_alg_swap_breaks_the_chain_hash(self) -> None:
        record = hybrid_receipt(self.key, "22" * 2420)
        record["alg"] = "hybrid-ed25519-ml-dsa-65"
        record["pq_sig_hex"] = "22" * 3309
        record["pq_pubkey_hex"] = "11" * 1952
        status, notes = verifier.check_record(record, None, verifier.ml_dsa_backend())
        self.assertEqual(status, "invalid")
        self.assertIn("entry_hash mismatch", "\n".join(notes))

    def test_anchored_pubkeys_override_the_embedded_ones(self) -> None:
        record = hybrid_receipt(self.key, self.pq_sig)
        other_ed = Ed25519PrivateKey.generate()
        other_pub = other_ed.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw).hex()
        status, notes = verifier.check_record(record, other_pub, verifier.ml_dsa_backend())
        self.assertEqual(status, "invalid")
        self.assertIn("ed25519 signature does not verify", "\n".join(notes))

        record2 = hybrid_receipt(self.key, self.pq_sig)
        status2, notes2 = verifier.check_record(record2, None, verifier.ml_dsa_backend(), "33" * 1312)
        self.assertIn(status2, ("unchecked", "invalid"))
        self.assertNotIn("NOTE: checking the ML-DSA half under the embedded key", "\n".join(notes2))


if __name__ == "__main__":
    unittest.main()
