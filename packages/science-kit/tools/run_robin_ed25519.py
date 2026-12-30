"""Re-ingest real Robin celiac output with Ed25519 signing (parity with Sakana proof)."""
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dirgha_science import signing
from dirgha_science.interop import ingest_robin_output

SRC = Path("../robin-tmp/examples/example_outputs/celiac_disease_2025-05-15_13-27")
key_dir = Path(".tmp-test")
priv_path, pub_path = key_dir / "robin-signing-priv.pem", key_dir / "robin-signing-pub.pem"
if priv_path.is_file() and pub_path.is_file():
    priv_pem, pub_pem = priv_path.read_bytes(), pub_path.read_bytes()
else:
    priv_pem, pub_pem = signing.generate_keypair()
    key_dir.mkdir(exist_ok=True)
    priv_path.write_bytes(priv_pem)
    pub_path.write_bytes(pub_pem)
    print(f"WARNING: wrote dev Ed25519 keys to {key_dir} (gitignored, throwaway)")

result = ingest_robin_output(
    SRC, "../science-runs/robin-import-ed25519",
    ed25519_private=signing.load_private(priv_pem),
    ed25519_public=signing.load_public(pub_pem))
shutil.copyfile(pub_path, Path(result["run_dir"]) / "evidence" / "pubkey.pem")
print(json.dumps(result, indent=2))
