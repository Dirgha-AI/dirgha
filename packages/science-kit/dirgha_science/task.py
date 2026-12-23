"""Task contract: loading, hashing, sealed evaluation, conformance.

A task directory contains:
  task.md        goal + rubric (read by agents)
  evaluate.py    SEALED evaluator (hash-pinned; immutable to agents)
  spec.json      budgets, metric, direction, seeds
  program_0/     baseline program (must pass conformance)
  broken_program/ must FAIL conformance (worse score or nonzero exit)

Evaluator contract: `python evaluate.py <program_dir>` prints a JSON line
containing {"score": <float>} on stdout. Exit 0 = ran; nonzero = failed.
"""
from __future__ import annotations

import hashlib
import json
import re
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path


def canonical_json(obj) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("utf-8")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    return sha256_bytes(path.read_bytes())


@dataclass
class TaskSpec:
    task_id: str
    version: str
    metric: str
    direction: str  # "maximize" | "minimize"
    budgets: dict = field(default_factory=dict)
    seeds: list = field(default_factory=list)
    policy_ref: str | None = None
    trusted: bool = False  # explicit trust marker; imported tasks default False

    @classmethod
    def from_dict(cls, d: dict) -> "TaskSpec":
        return cls(
            task_id=d["task_id"],
            version=str(d.get("version", "0.1.0")),
            metric=d["metric"],
            direction=d.get("direction", "maximize"),
            budgets=dict(d.get("budgets", {})),
            seeds=list(d.get("seeds", [])),
            policy_ref=d.get("policy_ref"),
            trusted=bool(d.get("trusted", False)),
        )

    def to_dict(self) -> dict:
        return {
            "task_id": self.task_id,
            "version": self.version,
            "metric": self.metric,
            "direction": self.direction,
            "budgets": self.budgets,
            "seeds": self.seeds,
            "policy_ref": self.policy_ref,
            "trusted": self.trusted,
        }


@dataclass
class Task:
    root: Path
    spec: TaskSpec
    task_hash: str        # sha256(task.md)
    evaluator_hash: str   # sha256(evaluate.py) — the seal
    spec_hash: str        # sha256(canonical spec.json contents)

    def hashes(self) -> dict:
        return {"task_sha256": self.task_hash, "evaluator_sha256": self.evaluator_hash,
                "spec_sha256": self.spec_hash}


def validate_spec(spec: TaskSpec) -> list[str]:
    errors: list[str] = []
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", spec.task_id or ""):
        errors.append("spec.task_id must match [A-Za-z0-9][A-Za-z0-9._-]*")
    if spec.direction not in ("maximize", "minimize"):
        errors.append("spec.direction must be 'maximize' or 'minimize'")
    for k, v in spec.budgets.items():
        if not isinstance(v, (int, float)) or v < 0:
            errors.append(f"spec.budgets.{k} must be a non-negative number")
    return errors


def load_task(task_dir: str | Path) -> Task:
    # Resolve to an absolute path: the evaluator subprocess runs with
    # cwd=task root, so a relative root would mis-resolve evaluate.py.
    root = Path(task_dir).resolve()
    for required in ("task.md", "evaluate.py", "spec.json"):
        if not (root / required).is_file():
            raise FileNotFoundError(f"task dir missing {required}: {root}")
    spec_dict = json.loads((root / "spec.json").read_text(encoding="utf-8"))
    spec = TaskSpec.from_dict(spec_dict)
    errors = validate_spec(spec)
    if errors:
        raise ValueError("invalid task spec: " + "; ".join(errors))
    return Task(
        root=root,
        spec=spec,
        task_hash=sha256_file(root / "task.md"),
        evaluator_hash=sha256_file(root / "evaluate.py"),
        spec_hash=sha256_bytes(canonical_json(spec_dict)),
    )


@dataclass
class EvalResult:
    score: float | None
    exit_code: int
    stdout_tail: str


_SAFE_ENV_EXACT = {"PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "TMPDIR",
                   "LANG", "HOME", "USERPROFILE", "COMSPEC", "NUMBER_OF_PROCESSORS"}
_SAFE_ENV_PREFIXES = ("LC_", "XDG_")


def _clean_env() -> dict:
    """Evaluator subprocess env: allowlist only (inverted denylist, M3 hardening).

    Everything not explicitly safe is dropped — secret-named variables
    (TOKEN/SECRET/PRIVATE_KEY/CREDENTIAL/...) cannot leak into evaluators.
    """
    import os

    return {k: v for k, v in os.environ.items()
            if k.upper() in _SAFE_ENV_EXACT or k.upper().startswith(_SAFE_ENV_PREFIXES)}


def run_evaluator(task: Task, program_dir: str | Path, timeout: int = 120) -> EvalResult:
    import os

    if os.environ.get("SCIENCE_SANDBOX") == "docker":
        from .sandbox import run_evaluator_docker

        return run_evaluator_docker(task, program_dir, timeout=timeout)
    proc = subprocess.run(
        [sys.executable, str((task.root / "evaluate.py").resolve()),
         str(Path(program_dir).resolve())],
        capture_output=True, text=True, timeout=timeout, env=_clean_env(),
        cwd=str(task.root.resolve()),
    )
    score = None
    for line in reversed(proc.stdout.strip().splitlines()):
        try:
            parsed = json.loads(line)
            if "score" in parsed:
                score = float(parsed["score"])
                break
        except (ValueError, TypeError):
            continue
    tail = "\n".join(proc.stdout.strip().splitlines()[-3:])
    return EvalResult(score=score, exit_code=proc.returncode, stdout_tail=tail)


def _worse(score: float, reference: float, direction: str) -> bool:
    return score < reference if direction == "maximize" else score > reference


@dataclass
class ConformanceReport:
    passed: bool
    baseline_score: float | None
    broken_score: float | None
    errors: list = field(default_factory=list)

    def to_dict(self) -> dict:
        return {"passed": self.passed, "baseline_score": self.baseline_score,
                "broken_score": self.broken_score, "errors": self.errors}


def check_conformance(task: Task) -> ConformanceReport:
    """Baseline must run and score; broken program must fail or score worse."""
    errors: list[str] = []
    base_dir = task.root / "program_0"
    broken_dir = task.root / "broken_program"
    if not base_dir.is_dir():
        return ConformanceReport(False, None, None, ["missing program_0/ baseline"])
    if not broken_dir.is_dir():
        return ConformanceReport(False, None, None, ["missing broken_program/ (negative control)"])

    base = run_evaluator(task, base_dir)
    if base.exit_code != 0 or base.score is None:
        errors.append(f"baseline failed (exit={base.exit_code}, score={base.score})")
    broken = run_evaluator(task, broken_dir)
    broken_fails = broken.exit_code != 0 or broken.score is None
    if not broken_fails and base.score is not None:
        if not _worse(broken.score, base.score, task.spec.direction):
            errors.append("broken_program did not fail or score worse than baseline "
                          "(evaluator cannot distinguish good from bad)")
    return ConformanceReport(passed=not errors, baseline_score=base.score,
                              broken_score=broken.score, errors=errors)
