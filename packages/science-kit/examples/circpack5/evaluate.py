"""Sealed evaluator: score = circle area - 10 * (overlap + out-of-bounds excess)."""
import json
import math
import subprocess
import sys
from pathlib import Path


def score(circles):
    total = sum(math.pi * r * r for _, _, r in circles)
    penalty = 0.0
    for x, y, r in circles:
        penalty += max(0.0, r - x) + max(0.0, r - y) + max(0.0, x + r - 1) + max(0.0, y + r - 1)
    for i in range(len(circles)):
        for j in range(i + 1, len(circles)):
            x1, y1, r1 = circles[i]
            x2, y2, r2 = circles[j]
            dist = math.hypot(x1 - x2, y1 - y2)
            penalty += max(0.0, (r1 + r2) - dist)
    return total - 10.0 * penalty


def main() -> int:
    program = Path(sys.argv[1])
    proc = subprocess.run([sys.executable, str(program / "main.py")],
                          capture_output=True, text=True, timeout=30)
    if proc.returncode != 0:
        print(json.dumps({"score": 0.0, "error": proc.stderr[-200:]}))
        return 2
    circles = json.loads(proc.stdout.strip().splitlines()[-1])["circles"]
    print(json.dumps({"score": score(circles)}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
