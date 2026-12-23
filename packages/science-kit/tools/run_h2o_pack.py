"""Run the H2O evidence task through the investigation loop, Ed25519-signed."""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dirgha_science import signing
from dirgha_science.loop import run_loop


def main() -> int:
    ap = argparse.ArgumentParser(description="H2O evidence pack via sealed loop (Ed25519)")
    ap.add_argument("--out", default="../science-runs")
    ap.add_argument("--steps", type=int, default=5)
    ap.add_argument("--provider-log", default=None,
                    help="optional provider usage log (JSON lines); cross-checked vs worker claim")
    args = ap.parse_args()

    root = Path(__file__).resolve().parents[1]
    key_dir = root / ".tmp-test"
    key_dir.mkdir(exist_ok=True)
    priv_path, pub_path = key_dir / "h2o-signing-priv.pem", key_dir / "h2o-signing-pub.pem"
    if priv_path.is_file() and pub_path.is_file():
        priv_pem, pub_pem = priv_path.read_bytes(), pub_path.read_bytes()
    else:
        priv_pem, pub_pem = signing.generate_keypair()
        priv_path.write_bytes(priv_pem)
        pub_path.write_bytes(pub_pem)
        print(f"WARNING: wrote dev signing keys to {key_dir} (gitignored, throwaway)")
    provider_reading = None
    if args.provider_log:
        from dirgha_science.metering import parse_provider_usage

        provider_reading = parse_provider_usage(Path(args.provider_log).read_text(encoding="utf-8"))
    result = run_loop(root / "examples" / "h2o-evidence", "h2o-evidence", args.out,
                      ed25519_private=signing.load_private(priv_pem),
                      ed25519_public=signing.load_public(pub_pem),
                      max_steps=args.steps, provider_usage=provider_reading)
    print(json.dumps(result, indent=2))
    return 0 if result.get("verified") else 1


if __name__ == "__main__":
    raise SystemExit(main())
