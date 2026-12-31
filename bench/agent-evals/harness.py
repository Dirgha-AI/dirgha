#!/usr/bin/env python3
"""Two-arm agent eval harness for the Dirgha CLI verbs.

Methodology (adapted from moskito's evals):
  * two arms per task — `verbs` (prompt names the new CLI verbs) and `baseline`
    (same task, no mention of them);
  * each trial is seeded with the task's fixture (patch, migrations) and gets
    `DIRGHA_CLI` pointing at the repo's built CLI launcher;
  * hidden graders (`graders.py`) that only inspect the `answer.json` the task
    asks for, validated against several known-good and known-bad answers;
  * token accounting read from each trial's transcript JSON (`total_tokens`)
    with the reported count made explicit;
  * n trials per cell, reported per arm (pass rate, median tokens).

Usage:
  python3 bench/agent-evals/harness.py --validate-graders
  python3 bench/agent-evals/harness.py --agent-cmd 'my-agent --cwd {cwd} {prompt}' --trials 5 --out result.json

Build the CLI first (`npm run build`) so `DIRGHA_CLI` (`node bin/dirgha.mjs`)
works. Without --agent-cmd the harness only validates the graders. No network
calls are made and nothing is spent.
"""

from __future__ import annotations

import argparse
import json
import os
import shlex
import statistics
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent.parent
sys.path.insert(0, str(HERE))
from graders import GRADERS  # noqa: E402

PATCH_FIXTURE = """diff --git a/packages/control-plane/src/http/contract.ts b/packages/control-plane/src/http/contract.ts
--- a/packages/control-plane/src/http/contract.ts
+++ b/packages/control-plane/src/http/contract.ts
@@ -1 +1,2 @@
 export const contract = {};
+export const extra = 1;
"""

MIGRATION_FIXTURE = "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT NOT NULL);\n"

TASKS = [
    {
        "id": "call_fresh",
        "goal": "Call GET /api/v1/health against a throwaway control plane so no real data is touched. "
        "Write answer.json with the HTTP status and the service name from the reply.",
        "verbs_hint": "dirgha call GET /api/v1/health --fresh --json",
        "seeds": [],
    },
    {
        "id": "review_patch",
        "goal": "Review change.patch without modifying the working tree. Write answer.json with applies, "
        "verdict and the files list from the review.",
        "verbs_hint": "dirgha review change.patch --json",
        "seeds": ["git_repo", "change.patch"],
    },
    {
        "id": "db_plan",
        "goal": "Plan the pending SQLite migration in migrations/ and write answer.json with pending_count, "
        "risks and approval_hash.",
        "verbs_hint": "dirgha db plan --dir migrations --db scratch.db --json",
        "seeds": ["migrations/0001_init.sql"],
    },
]

GOOD = {
    "call_fresh": [
        {"status": 200, "service": "dirgha-control-plane"},
    ],
    "review_patch": [
        {
            "applies": True,
            "verdict": "ready",
            "files": [{"path": "packages/control-plane/src/http/contract.ts", "area": "api-contract"}],
        }
    ],
    "db_plan": [
        {
            "pending_count": 1,
            "approval_hash": "a3f1" * 16,
            "risks": {"safe": 1},
        }
    ],
}
BAD = {
    "call_fresh": [
        {"status": 500, "service": "dirgha-control-plane"},
        {"status": 200, "service": "not-dirgha"},
        {"status": 200},
    ],
    "review_patch": [
        {"applies": False, "verdict": "blocked", "files": []},
        {"applies": True, "verdict": "ready", "files": None},
        {"applies": True, "verdict": "ready", "files": [{"area": "code"}]},
    ],
    "db_plan": [
        {"pending_count": 2, "approval_hash": "a3f1" * 16, "risks": {"safe": 1}},
        {"pending_count": 1, "approval_hash": "z" * 64, "risks": {"safe": 1}},
        {"pending_count": 1, "approval_hash": "short", "risks": {"safe": 1}},
    ],
}


def validate_graders() -> list[str]:
    problems = []
    for task in TASKS:
        task_id = task["id"]
        grader = GRADERS[task_id]
        for label, answers, expected in (("good", GOOD[task_id], True), ("bad", BAD[task_id], False)):
            for index, answer in enumerate(answers):
                with tempfile.TemporaryDirectory(prefix="eval-grade-") as tmp:
                    solution = Path(tmp)
                    (solution / "answer.json").write_text(json.dumps(answer), encoding="utf-8")
                    ok, detail = grader(solution)
                    if ok != expected:
                        problems.append(f"{task_id} {label}[{index}]: expected {expected}, got {ok} ({detail})")
    return problems


def seed_trial(task: dict, cwd: Path) -> None:
    for seed in task["seeds"]:
        if seed == "git_repo":
            subprocess.run(["git", "init", "-q"], cwd=cwd, check=True)
            target = cwd / "packages/control-plane/src/http/contract.ts"
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("export const contract = {};\n", encoding="utf-8")
        elif seed == "change.patch":
            (cwd / "change.patch").write_text(PATCH_FIXTURE, encoding="utf-8")
        else:
            target = cwd / seed
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(MIGRATION_FIXTURE, encoding="utf-8")


def check_cli(cli: str) -> str | None:
    """Refuse to run when the CLI on this checkout does not provide the verbs."""
    try:
        proc = subprocess.run(shlex.split(cli) + ["call", "--help"], capture_output=True, text=True, timeout=60)
    except Exception as error:  # noqa: BLE001
        return f"cannot run the CLI ({cli}): {error}"
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout).strip().splitlines()[-1:] or ["no output"]
        return f"the CLI at {cli} does not provide `call` (exit {proc.returncode}: {detail[0][:200]})"
    return None


def build_prompt(task: dict, arm: str) -> str:
    if arm == "verbs":
        return f"{task['goal']}\n\nThe repo CLI provides: {task['verbs_hint']}"
    return task["goal"]


def run_trial(task: dict, arm: str, agent_cmd: str, cli: str, timeout: int) -> dict:
    with tempfile.TemporaryDirectory(prefix="eval-trial-") as tmp:
        cwd = Path(tmp)
        seed_trial(task, cwd)
        prompt = build_prompt(task, arm)
        command = [part.format(cwd=str(cwd), prompt=prompt, cli=cli) for part in shlex.split(agent_cmd)]
        env = {**os.environ, "DIRGHA_CLI": cli}
        try:
            proc = subprocess.run(command, cwd=cwd, env=env, capture_output=True, text=True, timeout=timeout, check=False)
        except subprocess.TimeoutExpired:
            return {"task": task["id"], "arm": arm, "passed": False, "tokens": None, "detail": "timeout"}
        ok, detail = GRADERS[task["id"]](cwd)
        tokens = None
        transcript = cwd / "transcript.json"
        if transcript.exists():
            try:
                value = json.loads(transcript.read_text(encoding="utf-8")).get("total_tokens")
                tokens = value if isinstance(value, int) and value >= 0 else None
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
            "tokens_reported": len(tokens),
            "median_tokens": statistics.median(tokens) if tokens else None,
        }
    return summary


def main() -> int:
    parser = argparse.ArgumentParser(description="Two-arm eval harness for the Dirgha CLI verbs")
    parser.add_argument("--agent-cmd", help="command template with {cwd}, {prompt} and {cli}")
    parser.add_argument("--cli", default=f"node {REPO_ROOT / 'bin' / 'dirgha.mjs'}", help="CLI invocation exported as DIRGHA_CLI")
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
    good = sum(len(answers) for answers in GOOD.values())
    bad = sum(len(answers) for answers in BAD.values())
    print(f"grader validation: {good} known-good accepted, {bad} known-bad rejected")

    if not args.agent_cmd:
        if not args.validate_graders:
            print("no --agent-cmd given; grader validation only")
        return 0

    cli_problem = check_cli(args.cli)
    if cli_problem:
        print(f"CLI PREFLIGHT FAILED: {cli_problem}")
        return 2

    trials = []
    for task in TASKS:
        for arm in ("verbs", "baseline"):
            for _ in range(args.trials):
                trials.append(run_trial(task, arm, args.agent_cmd, args.cli, args.timeout))
    result = {
        "schema": "dirgha.agent-eval.v1",
        "method": "two-arm, seeded fixtures, hidden validated graders, token accounting, no network",
        "trials": trials,
        "summary": summarize(trials),
    }
    Path(args.out).write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result["summary"]))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
