"""Sealed evaluator: closeness to pinned H2O reference evidence values.

References come from committed artifacts (examples/quantum-pack/):
CCSD total energy, JW term count, walk T/query, total T and physical qubits
under the documented epsilon/bits assumptions. Score in [.., 1.0].
"""
import json
import math
import subprocess
import sys
from pathlib import Path

REF_E_CCSD = -75.01213991708319
REF_JW_TERMS = 1086
REF_WALK_T = 2090
REF_TOTAL_T = 94054180
REF_PHYSICAL = 508800


def score(payload: dict) -> float:
    penalty = 0.0
    penalty += 0.4 * min(1.0, abs(payload.get("e_ccsd", 0.0) - REF_E_CCSD) / 0.01)
    if payload.get("jw_terms") != REF_JW_TERMS:
        penalty += 0.3
    total_t = float(payload.get("total_t", 0) or 0)
    if total_t > 0:
        penalty += 0.2 * min(1.0, abs(math.log10(total_t / REF_TOTAL_T)))
    else:
        penalty += 0.2
    if payload.get("walk_t_count_per_query") != REF_WALK_T:
        penalty += 0.1
    return 1.0 - penalty


def main() -> int:
    program = Path(sys.argv[1])
    proc = subprocess.run([sys.executable, str(program / "main.py")],
                          capture_output=True, text=True, timeout=30)
    if proc.returncode != 0:
        print(json.dumps({"score": 0.0, "error": proc.stderr[-200:]}))
        return 2
    payload = json.loads(proc.stdout.strip().splitlines()[-1])
    print(json.dumps({"score": score(payload), "payload": payload}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
