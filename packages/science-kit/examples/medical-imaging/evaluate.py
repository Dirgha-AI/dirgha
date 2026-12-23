"""Sealed evaluator: score = Dice coefficient of predicted mask vs ground truth.

Stdlib + numpy. Loads ground_truth_mask.npy beside this file (task root),
runs the program, and scores its {"mask": [[0/1, ...], ...]} output:
Dice = 2*|pred ∩ truth| / (|pred| + |truth|) over the 32x32 mask.
"""
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent


def load_ground_truth() -> np.ndarray:
    return np.load(HERE / "ground_truth_mask.npy").astype(bool)


def dice(pred: np.ndarray, truth: np.ndarray) -> float:
    if pred.shape != truth.shape:
        return 0.0
    denom = int(pred.sum()) + int(truth.sum())
    if denom == 0:
        return 1.0
    intersection = int(np.logical_and(pred, truth).sum())
    return 2.0 * intersection / denom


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
        payload = json.loads(proc.stdout.strip().splitlines()[-1])
        mask = np.asarray(payload.get("mask"), dtype=float).astype(bool)
        value = dice(mask, load_ground_truth())
    except Exception as exc:  # malformed program output scores zero, never crashes the suite
        print(json.dumps({"score": 0.0, "error": f"unparseable output: {exc}"[:200]}))
        return 0
    print(json.dumps({"score": value}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
