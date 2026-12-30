"""Re-seal the Sakana circpack proof run with Ed25519 (closes HMAC-dev caveat).

Imports the real Sakana task (sparse clone in .tmp-test/sakana), runs the
loop with a command worker, signs the receipt Ed25519, and copies the
public key into the envelope evidence/ dir (post-hoc file, not chained).
"""
from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dirgha_science import signing
from dirgha_science.interop import import_sakana_task
from dirgha_science.loop import run_loop

SRC = Path(".tmp-test/sakana/examples/circpack")
DEST = Path(".tmp-test/sakana-imported")
if not DEST.exists():
    import_sakana_task(SRC, DEST)

key_dir = Path(".tmp-test")
priv_path, pub_path = key_dir / "sakana-signing-priv.pem", key_dir / "sakana-signing-pub.pem"
if priv_path.is_file() and pub_path.is_file():
    priv_pem, pub_pem = priv_path.read_bytes(), pub_path.read_bytes()
else:
    priv_pem, pub_pem = signing.generate_keypair()
    priv_path.write_bytes(priv_pem)
    pub_path.write_bytes(pub_pem)
    print(f"WARNING: wrote dev Ed25519 keys to {key_dir} (gitignored, throwaway)")

cmd = (
    f'{sys.executable} -c "import shutil; '
    f"shutil.copytree('{DEST}/program_0/src', 'src', dirs_exist_ok=True); "
    f"shutil.copy('{DEST}/program_0/program_spec.toml', 'program_spec.toml')\""
)
result = run_loop(DEST, "command", ".tmp-test/sakana-runs-ed",
                  ed25519_private=signing.load_private(priv_pem),
                  ed25519_public=signing.load_public(pub_pem),
                  max_steps=2, agent_command=cmd)
run_dir = Path(result["run_dir"])
shutil.copyfile(pub_path, run_dir / "evidence" / "pubkey.pem")
print(json.dumps(result, indent=2))
