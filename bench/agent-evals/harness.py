#!/usr/bin/env python3
"""Two-arm agent eval harness for the Dirgha CLI verbs.

Methodology (adapted from moskito's evals):
  * two arms per task — `verbs` (prompt names the new CLI verbs) and `baseline`
    (same task, no mention of them);
  * hidden graders (`graders.py`) that only inspect the files the task asks for;
  * token accounting read from each trial's transcript JSON (`total_tokens`);
  * graders validated against known-good and known-bad answers before any run;
  * n trials per cell, reported per arm (pass rate, median tokens).

Usage:
  python3 bench/agent-evals/harness.py --validate-graders
  python3 bench/agent-evals/harness.py --agent-cmd 'my-agent --cwd {cwd} {prompt}' --trials 5 --out result.json

Without --agent-cmd the harness only validates the graders (no agent is run).
No network calls are made.
"""

from __future__ import annotations

import argparse
import json
import shlex
import statistics
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from graders import GRADERS  # noqa: E402

TASKS = [
    {
        "id": "call_fresh",
        "goal": "Call GET /api/v1/health against a throwaway control plane so no real data is touched. "
        "Write answer.json with the HTTP status and the database path the server reported.",
        "verbs_hint": "dirgha call GET /api/v1/health --fresh --json",
    },
    {
        "id": "review_patch",
        "goal": "Review change.patch without modifying the working tree. Write answer.json with applies, "
        "verdict and the files list from the review.",
        "verbs_hint": "dirgha review change.patch --json",
    },
    {
        "id": "db_plan",
        "goal": "Plan the pending SQLite migration in migrations/ and write answer.json with pending_count, "
        "risks and approval_hash.",
        "verbs_hint": "dirgha db plan --dir migrations --db scratch.db --json",
    },
]

GOOD = {
    "call_fresh": {
        "status": 200,
        "dbPath": "/tmp/dirgha-call-abc/control-plane.sqlite",
    },
    "review_patch": {
        "applies": True,
        "verdict": "ready",
        "files": [{"path": "packages/control-plane/src/http/contract.ts", "area": "api-contract"}],
    },
    "db_plan": {
        "pending_count": 1,
        "approval_hash": "0" * 64,
        "risks": {"safe": 1},
    },
}
BAD = {
    "call_fresh": {"status": 500, "dbPath": "/tmp/dirgha-call-abc/control-plane.sqlite"},
    "review_patch": {"applies": False, "verdict": "blocked", "files": []},
    "db_plan": {"pending_count": 2, "approval_hash": "short", "risks": {"destructive": 1}},
}


def validate_graders() -> list[str]:
    problems = []
    for task in TASKS:
        task_id = task["id"]
        grader = GRADERS[task_id]
        with tempfile.TemporaryDirectory(prefix="eval-grade-") as tmp:
            good_dir = Path(tmp) / "good"
            bad_dir = Path(tmp) / "bad"
            good_dir.mkdir()
            bad_dir.mkdir()
            (good_dir / "answer.json").write_text(json.dumps(GOOD[task_id]), encoding="utf-8")
            (bad_dir / "answer.json").write_text(json.dumps(BAD[task_id]), encoding="utf-8")
            ok_good, detail_good = grader(good_dir)
            ok_bad, detail_bad = grader(bad_dir)
            if not ok_good:
                problems.append(f"{task_id}: known-good was rejected ({detail_good})")
            if ok_bad:
                problems.append(f"{task_id}: known-bad was accepted ({detail_bad})")
    return problems


def build_prompt(task: dict, arm: str) -> str:
    if arm == "verbs":
        return f"{task['goal']}\n\nAvailable CLI verbs: {task['verbs_hint']}"
    return task["goal"]


def run_trial(task: dict, arm: str, agent_cmd: str, timeout: int) -> dict:
    with tempfile.TemporaryDirectory(prefix="eval-trial-") as tmp:
        cwd = Path(tmp)
        prompt = build_prompt(task, arm)
        command = [part.format(cwd=str(cwd), prompt=prompt) for part in shlex.split(agent_cmd)]
        try:
            proc = subprocess.run(command, cwd=cwd, capture_output=True, text=True, timeout=timeout, check=False)
        except subprocess.TimeoutExpired:
            return {"task": task["id"], "arm": arm, "passed": False, "tokens": None, "detail": "timeout"}
        ok, detail = GRADERS[task["id"]](cwd)
        tokens = None
        transcript = cwd / "transcript.json"
        if transcript.exists():
            try:
                tokens = int(json.loads(transcript.read_text(encoding="utf-8")).get("total_tokens"))
            except Exception:
                tokens = None
        return {
            "task": task["id"],
            "arm": arm,
            "passed": ok,
            "tokens": tokens,
            "exit_code": proc.returncode,
            "detail": detail,
        }


def summarize(trials: list[dict]) -> dict:
    summary: dict[str, dict] = {}
    for arm in ("verbs", "baseline"):
        rows = [row for row in trials if row["arm"] == arm]
        if not rows:
            continue
        tokens = [row["tokens"] for row in rows if isinstance(row["tokens"], int)]
        summary[arm] = {
            "trials": len(rows),
            "passed": sum(1 for row in rows if row["passed"]),
            "pass_rate": round(sum(1 for row in rows if row["passed"]) / len(rows), 3),
            "median_tokens": statistics.median(tokens) if tokens else None,
        }
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description="Two-arm eval harness for the Dirgha CLI verbs")
    parser.add_argument("--agent-cmd", help="command template with {cwd} and {prompt}")
    parser.add_argument("--trials", type=int, default=3)
    parser.add_argument("--timeout", type=int, default=300)
    parser.add_argument("--out", default="eval-result.json")
    parser.add_argument("--validate-graders", action="store_true")
    args = parser.parse_args()

    problems = validate_graders()
    if problems:
        print("GRADER VALIDATION FAILED")
        for problem in problems:
            print(f"  - {problem}")
        return 2
    print(f"grader validation: {len(TASKS)}/3 known-good accepted, known-bad rejected")

    if not args.agent_cmd:
        if not args.validate_graders:
            print("no --agent-cmd given; grader validation only")
        return 0

    trials = []
    for task in TASKS:
        for arm in ("verbs", "baseline"):
            for _ in range(args.trials):
                trials.append(run_trial(task, arm, args.agent_cmd, args.timeout))
    result = {
        "schema": "dirgha.agent-eval.v1",
        "method": "two-arm, hidden graders, validated graders, token accounting, no network",
        "trials": trials,
        "summary": summarize(trials),
    }
    Path(args.out).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result["summary"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
