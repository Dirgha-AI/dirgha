"""Autonomous driver (P0 workers): solve a task, record a signed envelope.

Workers are deterministic CPU programs (no LLM tokens — budget ledger says so).
Replica scoring guides search; the SEALED evaluator is authoritative at the end.
Usage: python tools/autonomous_run.py <task_dir> --solver circpack5|grover [--out runs]
"""
from __future__ import annotations

import argparse
import json
import math
import os
import random
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from dirgha_science.envelope import RunEnvelope, verify_run
from dirgha_science.task import check_conformance, load_task, run_evaluator


def circpack_score(circles):
    total = sum(math.pi * r * r for _, _, r in circles)
    penalty = 0.0
    for x, y, r in circles:
        penalty += max(0.0, r - x) + max(0.0, r - y) + max(0.0, x + r - 1) + max(0.0, y + r - 1)
    for i in range(len(circles)):
        for j in range(i + 1, len(circles)):
            x1, y1, r1 = circles[i]
            x2, y2, r2 = circles[j]
            penalty += max(0.0, (r1 + r2) - math.hypot(x1 - x2, y1 - y2))
    return total - 10.0 * penalty


def solve_circpack5(task, env: RunEnvelope, iterations: int = 4000):
    proc = subprocess.run([sys.executable, str(task.root / "program_0" / "main.py")],
                          capture_output=True, text=True, timeout=30)
    best = [list(map(float, c)) for c in json.loads(proc.stdout.strip().splitlines()[-1])["circles"]]
    best_score = circpack_score(best)
    rng = random.Random(task.spec.seeds[0] if task.spec.seeds else 1)
    env.record("solver_started", {"solver": "circpack5-hillclimb", "iterations": iterations,
                                  "seed": task.spec.seeds[0] if task.spec.seeds else 1,
                                  "start_score": best_score})
    step = 0.05
    for it in range(iterations):
        cand = [c[:] for c in best]
        i = rng.randrange(len(cand))
        cand[i][0] += rng.gauss(0, step)
        cand[i][1] += rng.gauss(0, step)
        cand[i][2] = max(0.01, cand[i][2] + rng.gauss(0, step / 2))
        s = circpack_score(cand)
        if s > best_score:
            best, best_score = cand, s
            env.record("solver_improved", {"iteration": it, "replica_score": best_score})
        step *= 0.9995
    prog_dir = env.dir / "attempts" / "best_program"
    prog_dir.mkdir(parents=True, exist_ok=True)
    rounded = [[round(v, 6) for v in c] for c in best]
    (prog_dir / "main.py").write_text(
        f"import json\nprint(json.dumps({{'circles': {rounded!r}}}))\n", encoding="utf-8")
    return {"iterations": iterations, "replica_best_score": best_score, "program": "attempts/best_program"}


def solve_grover(task, env: RunEnvelope):
    theta = math.asin(1.0 / math.sqrt(16))
    env.record("solver_started", {"solver": "grover-bruteforce", "search_space": "k in 0..32"})
    best_k, best_p = max(((k, math.sin((2 * k + 1) * theta) ** 2) for k in range(33)),
                         key=lambda t: t[1])
    env.record("solver_best", {"k": best_k, "replica_probability": best_p})
    prog_dir = env.dir / "attempts" / "best_program"
    prog_dir.mkdir(parents=True, exist_ok=True)
    (prog_dir / "main.py").write_text(
        f"import json\nprint(json.dumps({{'k': {best_k}}}))\n", encoding="utf-8")
    return {"best_k": best_k, "replica_probability": best_p, "program": "attempts/best_program"}


SOLVERS = {"circpack5": solve_circpack5, "grover": solve_grover}


def load_or_create_key(path: Path) -> bytes:
    if path.is_file():
        return path.read_bytes()
    path.parent.mkdir(parents=True, exist_ok=True)
    key = os.urandom(32)
    path.write_bytes(key)
    print(f"WARNING: created dev key at {path} (HMAC dev scheme only; not for production)")
    return key


def main() -> int:
    ap = argparse.ArgumentParser(description="Autonomous science-kit driver (P0 workers)")
    ap.add_argument("task_dir")
    ap.add_argument("--solver", required=True, choices=sorted(SOLVERS))
    ap.add_argument("--out", default="runs")
    ap.add_argument("--key-file", default=None)
    args = ap.parse_args()

    start = time.perf_counter()
    task = load_task(args.task_dir)
    report = check_conformance(task)
    if not report.passed:
        print(json.dumps({"error": "conformance failed", **report.to_dict()}, indent=2))
        return 1
    run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S") + "-" + task.evaluator_hash[:6]
    env = RunEnvelope(Path(args.out) / task.spec.task_id / run_id, task,
                      agent="science-kit/autonomous-driver", model="deterministic-worker-v1")
    env.record("task_loaded", task.hashes())
    env.record("conformance_checked", {"baseline_score": report.baseline_score,
                                       "broken_score": report.broken_score})
    baseline = run_evaluator(task, task.root / "program_0")
    env.record("baseline_evaluated", {"score": baseline.score, "exit_code": baseline.exit_code})

    solver_result = SOLVERS[args.solver](task, env)
    sealed = run_evaluator(task, env.dir / "attempts" / "best_program")
    env.record("sealed_evaluation_best", {"score": sealed.score, "exit_code": sealed.exit_code,
                                          "sealed": True})

    result = {"task_id": task.spec.task_id, "baseline_score": baseline.score,
              "sealed_best_score": sealed.score, "solver": solver_result,
              "worker": "deterministic-cpu (no LLM tokens)"}
    (env.dir / "evidence").mkdir(exist_ok=True)
    (env.dir / "evidence" / "solver-result.json").write_text(
        json.dumps(result, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    env.record_evidence("evidence/solver-result.json")
    env.record("budget", {"tokens": 0, "usd": 0.0,
                          "wallclock_s": round(time.perf_counter() - start, 3),
                          "worker": "deterministic-cpu"})
    key_path = Path(args.key_file) if args.key_file else Path(__file__).resolve().parents[2] / ".science-kit-dev.key"
    key = load_or_create_key(key_path)
    receipt = env.write_receipt(key)
    verified = verify_run(env.dir, key=key, task_dir=task.root)
    (env.dir / "paper").mkdir(exist_ok=True)
    (env.dir / "paper" / "paper.md").write_text(
        f"# {task.spec.task_id} — autonomous run report\n\n"
        f"- baseline (sealed): {baseline.score}\n"
        f"- best (sealed): {sealed.score}\n"
        f"- solver: {args.solver}\n"
        f"- receipt head: `{receipt['head_hash']}`\n"
        f"- verified offline: {verified.ok}\n\n"
        "## Limitations\n"
        "- Search used replica scoring; sealed evaluator score above is authoritative.\n"
        "- Worker is deterministic CPU code; no LLM tokens were spent (budget ledger in envelope).\n",
        encoding="utf-8")
    print(json.dumps({"run_dir": str(env.dir), "baseline_score": baseline.score,
                      "sealed_best_score": sealed.score, "head_hash": receipt["head_hash"],
                      "verified": verified.ok}, indent=2))
    return 0 if verified.ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
