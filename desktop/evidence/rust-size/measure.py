"""Measure release binary sizes (raw + gzip -9) for evidence/rust-size."""
import gzip
import hashlib
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
DESKTOP = HERE.parent.parent
RELEASE = DESKTOP / "src-tauri" / "target" / "release"

targets = {
    "dirgha-desktop.exe": RELEASE / "dirgha-desktop.exe",
    "dirgha_desktop_lib.dll": RELEASE / "dirgha_desktop_lib.dll",
    "libdirgha_desktop_lib.a": RELEASE / "libdirgha_desktop_lib.a",
    "libdirgha_desktop_lib.rlib": RELEASE / "libdirgha_desktop_lib.rlib",
}

out = {}
for name, path in targets.items():
    if not path.exists():
        out[name] = {"exists": False}
        continue
    data = path.read_bytes()
    gz = gzip.compress(data, compresslevel=9, mtime=0)
    out[name] = {
        "exists": True,
        "raw_bytes": len(data),
        "raw_mib": round(len(data) / (1024 * 1024), 3),
        "gzip9_bytes": len(gz),
        "gzip9_mib": round(len(gz) / (1024 * 1024), 3),
        "sha256": hashlib.sha256(data).hexdigest(),
    }

(HERE / "size-metrics.json").write_text(json.dumps(out, indent=2) + "\n", encoding="utf-8")
print(json.dumps(out, indent=2))
