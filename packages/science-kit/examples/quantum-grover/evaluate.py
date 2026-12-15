"""Sealed evaluator: exact Grover success probability for N=16, one marked item."""
import json
import math
import subprocess
import sys
from pathlib import Path

THETA = math.asin(1.0 / math.sqrt(16))


def success_probability(k: int) -> float:
    return math.sin((2 * k + 1) * THETA) ** 2


def main() -> int:
    program = Path(sys.argv[1])
    proc = subprocess.run([sys.executable, str(program / "main.py")],
                          capture_output=True, text=True, timeout=30)
    if proc.returncode != 0:
        print(json.dumps({"score": 0.0, "error": proc.stderr[-200:]}))
        return 2
    k = int(json.loads(proc.stdout.strip().splitlines()[-1])["k"])
    print(json.dumps({"score": success_probability(k), "k": k}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
