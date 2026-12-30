"""Hidden graders for the CLI-verb agent eval.

Each grader receives the solution directory the agent worked in and returns
(ok, detail). Graders only read files the task asked the agent to write, so a
correct answer in any format that satisfies the task passes.
"""

from __future__ import annotations

import json
from pathlib import Path


def _load_json(path: Path) -> dict | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None


def grade_call_fresh(solution: Path) -> tuple[bool, str]:
    answer = _load_json(solution / "answer.json")
    if not isinstance(answer, dict):
        return False, "missing or invalid answer.json"
    status = answer.get("status")
    db_path = str(answer.get("dbPath", ""))
    if status != 200:
        return False, f"expected status 200, got {status!r}"
    if "dirgha-call-" not in db_path:
        return False, f"expected the throwaway database path, got {db_path!r}"
    return True, "health 200 against a throwaway database"


def grade_review_patch(solution: Path) -> tuple[bool, str]:
    answer = _load_json(solution / "answer.json")
    if not isinstance(answer, dict):
        return False, "missing or invalid answer.json"
    if answer.get("applies") is not True or answer.get("verdict") != "ready":
        return False, f"expected applies=true and verdict=ready, got {answer.get('applies')!r}/{answer.get('verdict')!r}"
    areas = {entry.get("area") for entry in answer.get("files", []) if isinstance(entry, dict)}
    if "api-contract" not in areas:
        return False, f"expected api-contract area in files, got {sorted(a for a in areas if a)}"
    return True, "patch reviewed cleanly with the contract gate"


def grade_db_plan(solution: Path) -> tuple[bool, str]:
    answer = _load_json(solution / "answer.json")
    if not isinstance(answer, dict):
        return False, "missing or invalid answer.json"
    if answer.get("pending_count") != 1:
        return False, f"expected pending_count 1, got {answer.get('pending_count')!r}"
    hash_value = str(answer.get("approval_hash", ""))
    if len(hash_value) != 64:
        return False, f"expected a 64-hex approval hash, got {hash_value!r}"
    risks = answer.get("risks") or {}
    if risks.get("safe") != 1:
        return False, f"expected one safe statement, got risks {risks!r}"
    return True, "plan reports one pending safe migration with an approval hash"


GRADERS = {
    "call_fresh": grade_call_fresh,
    "review_patch": grade_review_patch,
    "db_plan": grade_db_plan,
}
