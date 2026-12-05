"""Real Qualtran resource counts: QFT phase-gradient T-complexity by size.

Output JSON is a committed artifact (examples/quantum-pack/qualtran-qft.json)
so the number is reproducible from the repo, not from chat. Requires qualtran.
"""
from __future__ import annotations

import argparse
import importlib.metadata
import json


def main() -> int:
    ap = argparse.ArgumentParser(description="Qualtran QFT T-counts")
    ap.add_argument("--sizes", default="3,5,8")
    ap.add_argument("--out", default=None)
    args = ap.parse_args()

    from qualtran.bloqs.qft.qft_phase_gradient import QFTPhaseGradient

    rows = []
    for n in [int(s) for s in args.sizes.split(",") if s.strip()]:
        tc = QFTPhaseGradient(n).t_complexity()
        rows.append({
            "bloq": f"QFTPhaseGradient({n})",
            "n_qubits": n,
            "t_count": getattr(tc, "t", None),
            "cliffords": getattr(tc, "cliffords", None),
            "rotations": getattr(tc, "rotations", None),
            "repr": str(tc).replace("\n", " "),
        })
    result = {
        "tool": "qualtran",
        "qualtran_version": importlib.metadata.version("qualtran"),
        "bloq": "qualtran.bloqs.qft.qft_phase_gradient.QFTPhaseGradient",
        "counts": rows,
        "note": "Logical-layer T counts for the QFT phase-gradient bloq; "
                "chemistry qubitization counts for H2O are a follow-on (M1).",
    }
    text = json.dumps(result, indent=2, sort_keys=True)
    print(text)
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(text + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
