"""Hidden graders for the CLI-verb agent eval.

Each grader receives the solution directory the agent worked in and returns
(ok, detail). Graders only read files the task asked the agent to write, so a
correct answer in any format that satisfies the task passes.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

HEX64 = re.compile(r"[0-9a-f]{64}")
SERVICE = "dirgha-control-plane"


def _load_json(path: Path) -> dict | None:
    try:
        value = json.loads(path.read_text(encoding="utf-8"))
    except Exception:
        return None
    return value if isinstance(value, dict) else None


def grade_call_fresh(solution: Path) -> tuple[bool, str]:
    answer = _load_json(solution / "answer.json")
    if answer is None:
        return False, "missing or invalid answer.json"
    status = answer.get("status")
    service = answer.get("service")
    if status != 200:
        return False, f"expected status 200, got {status!r}"
    if service != SERVICE:
        return False, f"expected service {SERVICE!r}, got {service!r}"
    return True, "health 200 from the throwaway control plane"


def grade_review_patch(solution: Path) -> tuple[bool, str]:
    answer = _load_json(solution / "answer.json")
    if answer is None:
        return False, "missing or invalid answer.json"
    if answer.get("applies") is not True or answer.get("verdict") != "ready":
        return False, f"expected applies=true and verdict=ready, got {answer.get('applies')!r}/{answer.get('verdict')!r}"
    files = answer.get("files")
    if not isinstance(files, list) or not all(isinstance(entry, dict) for entry in files):
        return False, "files must be a list of objects"
    areas = {entry.get("area") for entry in files}
    if "api-contract" not in areas:
        return False, f"expected api-contract area in files, got {sorted(str(a) for a in areas)}"
    return True, "patch reviewed cleanly with the contract gate"


def grade_db_plan(solution: Path) -> tuple[bool, str]:
    answer = _load_json(solution / "answer.json")
    if answer is None:
        return False, "missing or invalid answer.json"
    if answer.get("pending_count") != 1:
        return False, f"expected pending_count 1, got {answer.get('pending_count')!r}"
    hash_value = answer.get("approval_hash")
    if not isinstance(hash_value, str) or not HEX64.fullmatch(hash_value):
        return False, f"expected a 64-char lowercase hex approval hash, got {hash_value!r}"
    risks = answer.get("risks")
    if not isinstance(risks, dict) or risks.get("safe") != 1:
        return False, f"expected one safe statement, got risks {risks!r}"
    return True, "plan reports one pending safe migration with an approval hash"


GRADERS = {
    "call_fresh": grade_call_fresh,
    "review_patch": grade_review_patch,
    "db_plan": grade_db_plan,
}
