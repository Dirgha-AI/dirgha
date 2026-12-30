"""Sealed evaluator: deterministic 2D pipette simulation (stdlib only).

Physics: arm starts at origin, moves straight-line at SPEED_MM_PER_STEP,
one step per simulator tick. Landing error for a move of length d is a
hash-seeded jitter of magnitude up to ERROR_PER_MM * d (deterministic per
(target, step) pair). A target hits when the landing point is within the
well tolerance of any well centre. Score = hits / targets; targets that
cannot be reached within STEP_BUDGET score 0 for the remainder.
"""
import hashlib
import json
import math
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
SPEED_MM_PER_STEP = 20.0
STEP_BUDGET = 40
ERROR_PER_MM = 0.01


def _jitter(seed_text: str, magnitude: float) -> float:
    digest = hashlib.sha256(seed_text.encode()).digest()
    frac = int.from_bytes(digest[:4], "big") / 2**32
    return (frac * 2 - 1) * magnitude


def simulate(targets, wells, tolerance_mm):
    pos = (0.0, 0.0)
    steps_used = 0
    hits = 0
    for idx, (tx, ty) in enumerate(targets):
        dist = math.hypot(tx - pos[0], ty - pos[1])
        steps_needed = math.ceil(dist / SPEED_MM_PER_STEP) if dist > 0 else 1
        if steps_used + steps_needed > STEP_BUDGET:
            break
        steps_used += steps_needed
        err = ERROR_PER_MM * dist
        land = (tx + _jitter(f"{idx}:{tx}:{ty}:x", err), ty + _jitter(f"{idx}:{tx}:{ty}:y", err))
        if any(math.hypot(land[0] - w["x"], land[1] - w["y"]) <= tolerance_mm for w in wells):
            hits += 1
        pos = (float(tx), float(ty))
    return hits / len(targets) if targets else 0.0


def main() -> int:
    program = Path(sys.argv[1])
    proc = subprocess.run(
        [sys.executable, str(program / "main.py")],
        capture_output=True,
        text=True,
        timeout=30,
    )
    if proc.returncode != 0:
        print(json.dumps({"score": 0.0, "error": proc.stderr[-200:]}))
        return 2
    try:
        cfg = json.loads((HERE / "wells.json").read_text(encoding="utf-8"))
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
        targets = payload["targets"]
        value = simulate(targets, cfg["wells"], float(cfg["tolerance_mm"]))
    except Exception as exc:
        print(json.dumps({"score": 0.0, "error": f"unparseable output: {exc}"[:200]}))
        return 0
    print(json.dumps({"score": value}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
