"""Container runner option for sealed evaluators (M4 parity item).

Enabled via SCIENCE_SANDBOX=docker. Requires a Docker daemon and an image
containing the task's dependencies (default python:3.11-slim handles
stdlib-only evaluators). Network is disabled; task + program dirs are
mounted read-only. Falls back to a loud error — never silently downgrades.
"""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

from .task import EvalResult


def run_evaluator_docker(task, program_dir, timeout: int = 120,
                         image: str = "python:3.11-slim") -> EvalResult:
    if shutil.which("docker") is None:
        raise RuntimeError("SCIENCE_SANDBOX=docker but docker CLI not found")
    cmd = [
        "docker", "run", "--rm", "--network", "none",
        "-v", f"{task.root.resolve()}:/task:ro",
        "-v", f"{Path(program_dir).resolve()}:/prog:ro",
        image, "python", "/task/evaluate.py", "/prog",
    ]
    proc = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout + 30)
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
