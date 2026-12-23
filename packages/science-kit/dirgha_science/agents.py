"""Worker interface for the investigation loop (M1).

A worker proposes one candidate program per step. Deterministic workers
ship today; coding-agent adapters (headless CLIs, provider-routed agents)
implement the same `propose(step) -> (program_dir, meta)` protocol in M1+
and ledger their token spend into the envelope budget event.
"""
from __future__ import annotations

import json
import math
import random
import subprocess
import sys
from pathlib import Path


def _circpack_score(circles) -> float:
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


class CircpackWorker:
    """Stateful hill-climb over circle placements (replica scoring)."""

    name = "circpack5-hillclimb"

    def __init__(self, task, workdir: Path):
        self.task = task
        self.workdir = Path(workdir)
        proc = subprocess.run([sys.executable, str(task.root / "program_0" / "main.py")],
                              capture_output=True, text=True, timeout=30)
        self.best = [list(map(float, c)) for c in
                     json.loads(proc.stdout.strip().splitlines()[-1])["circles"]]
        self.best_score = _circpack_score(self.best)
        seed = task.spec.seeds[0] if task.spec.seeds else 1
        self.rng = random.Random(seed)
        self.step_size = 0.05

    def propose(self, step: int):
        cand = [c[:] for c in self.best]
        i = self.rng.randrange(len(cand))
        cand[i][0] += self.rng.gauss(0, self.step_size)
        cand[i][1] += self.rng.gauss(0, self.step_size)
        cand[i][2] = max(0.01, cand[i][2] + self.rng.gauss(0, self.step_size / 2))
        score = _circpack_score(cand)
        if score > self.best_score:
            self.best, self.best_score = cand, score
        self.step_size *= 0.9995
        prog = self.workdir / f"cand_{step:04d}"
        prog.mkdir(parents=True, exist_ok=True)
        rounded = [[round(v, 6) for v in c] for c in cand]
        (prog / "main.py").write_text(
            f"import json\nprint(json.dumps({{'circles': {rounded!r}}}))\n", encoding="utf-8")
        return prog, {"replica_score": score, "kind": "circpack5"}

    def ablate(self, workdir: Path):
        prog = Path(workdir) / "ablate_half_radii"
        prog.mkdir(parents=True, exist_ok=True)
        halved = [[round(x, 6), round(y, 6), round(r * 0.5, 6)] for x, y, r in self.best]
        (prog / "main.py").write_text(
            f"import json\nprint(json.dumps({{'circles': {halved!r}}}))\n", encoding="utf-8")
        return [("half_radii", prog)]


class GroverWorker:
    """Enumerates Grover iteration counts k=0,1,2,... (replica = exact formula)."""

    name = "grover-enumeration"

    def __init__(self, task, workdir: Path):
        self.workdir = Path(workdir)
        self.theta = math.asin(1.0 / math.sqrt(16))

    def propose(self, step: int):
        k = step
        p = math.sin((2 * k + 1) * self.theta) ** 2
        prog = self.workdir / f"cand_{step:04d}"
        prog.mkdir(parents=True, exist_ok=True)
        (prog / "main.py").write_text(
            f"import json\nprint(json.dumps({{'k': {k}}}))\n", encoding="utf-8")
        return prog, {"replica_score": p, "k": k, "kind": "grover"}

    def ablate(self, workdir: Path):
        prog = Path(workdir) / "ablate_k0"
        prog.mkdir(parents=True, exist_ok=True)
        (prog / "main.py").write_text("import json\nprint(json.dumps({'k': 0}))\n",
                                      encoding="utf-8")
        return [("k0_no_iterations", prog)]


class CommandWorker:
    """External coding-agent adapter (opencode/mlai/headless CLI).

    Runs a configured shell command per step inside the candidate dir.
    Template placeholders: {step} {cand_dir} {task_dir}. The command must
    write the program into cand_dir. If its stdout's last JSON line carries
    {"tokens": N, "usd": X}, the loop ledgers them into the budget event.
    """

    name = "command-agent"

    def __init__(self, task, workdir: Path, command: str | None = None):
        import os

        self.task = task
        self.workdir = Path(workdir)
        self.command = command or os.environ.get("SCIENCE_AGENT_CMD", "")
        if not self.command:
            raise ValueError("command worker needs --agent-command or SCIENCE_AGENT_CMD")

    def propose(self, step: int):
        prog = self.workdir / f"cand_{step:04d}"
        prog.mkdir(parents=True, exist_ok=True)
        cmd = self.command.format(step=step, cand_dir=str(prog), task_dir=str(self.task.root))
        proc = subprocess.run(cmd, shell=True, cwd=str(prog),
                              capture_output=True, text=True, timeout=900)
        meta = {"kind": "command-agent", "exit_code": proc.returncode}
        for line in reversed(proc.stdout.strip().splitlines()):
            try:
                parsed = json.loads(line)
                if isinstance(parsed, dict):
                    meta["tokens"] = int(parsed.get("tokens", 0))
                    meta["usd"] = float(parsed.get("usd", 0.0))
                    break
            except (ValueError, TypeError):
                continue
        return prog, meta


class H2OEvidenceWorker:
    """Enumerates (epsilon, state-prep-bits) settings for the H2O evidence task.

    Replica math uses committed reference constants (lambda, walk T/query from
    examples/quantum-pack artifacts); the sealed evaluator is authoritative.
    """

    name = "h2o-evidence-grid"
    LAMBDA = 72.00187599653972
    WALK_T = 2090
    REF_TOTAL_T = 94054180
    REF_PHYSICAL = 508800
    GRID = [(1e-2, 12), (1.6e-3, 12), (1e-4, 12), (1.6e-3, 8), (1.6e-3, 16)]

    def __init__(self, task, workdir: Path):
        self.workdir = Path(workdir)

    def propose(self, step: int):
        epsilon, bits = self.GRID[step % len(self.GRID)]
        n_calls = math.ceil(self.LAMBDA / epsilon)
        total_t = self.WALK_T * n_calls
        physical = round(self.REF_PHYSICAL * total_t / self.REF_TOTAL_T)
        payload = {
            "e_ccsd": -75.01213991708319,
            "jw_terms": 1086,
            "walk_t_count_per_query": self.WALK_T,
            "lambda_hartree": self.LAMBDA,
            "epsilon_hartree": epsilon,
            "estimated_walk_calls": n_calls,
            "total_t": total_t,
            "physical_qubits": physical,
            "state_prep_bits": bits,
        }
        prog = self.workdir / f"cand_{step:04d}"
        prog.mkdir(parents=True, exist_ok=True)
        (prog / "main.py").write_text(
            f"import json\nprint(json.dumps({payload!r}))\n", encoding="utf-8")
        return prog, {"kind": "h2o-evidence", "epsilon": epsilon, "bits": bits,
                      "replica_total_t": total_t}


WORKERS = {"circpack5": CircpackWorker, "grover": GroverWorker, "h2o-evidence": H2OEvidenceWorker}


def make_worker(name: str, task, workdir: Path, command: str | None = None):
    if name == "command":
        return CommandWorker(task, workdir, command=command)
    if name not in WORKERS:
        raise KeyError(f"unknown worker {name!r}; available: {sorted(WORKERS)} + command")
    return WORKERS[name](task, workdir)
