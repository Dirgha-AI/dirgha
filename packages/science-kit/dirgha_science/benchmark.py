"""Offline research-replication benchmark adapter and report harness (SC5).

The adapter reads a small, pinned, in-repo research-replication task format
(``replication_task.json`` plus ``inputs/``, ``baseline/`` and ``broken/``),
scores a submission deterministically with explicit statuses
(``pass``/``fail``/``blocked``/``not_run``), and can convert a fixture into the
standard sealed-task layout (``task.md``, ``spec.json``, ``evaluate.py``,
``program_0/``, ``broken_program/``) so the existing conformance gate can run it.

The report harness combines the pinned corpus with the existing offline parity
gates and emits deterministic JSON and Markdown. Reports carry a date and git
commit, never include wall-clock timestamps, and state counts only for what was
executed in the report. A task or gate is counted ``passed`` only when it ran
and every check passed; ``blocked`` and ``not_run`` items are never passes.
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import subprocess
import tempfile
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path

__all__ = [
    "SCHEMA",
    "STATUSES",
    "ReplicationTaskError",
    "ReplicationTask",
    "load_replication_task",
    "verify_inputs",
    "score_submission",
    "adapt_replication_task",
    "run_corpus_gates",
    "find_false_clean_violations",
    "build_report",
    "render_report_json",
    "render_report_markdown",
    "write_report",
]

SCHEMA = "dirgha.replication-task.v1"
STATUSES = ("pass", "fail", "blocked", "not_run")

_TASK_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]*")
_SHA256_RE = re.compile(r"[0-9a-f]{64}")
_UNSET = object()


class ReplicationTaskError(ValueError):
    """Malformed or tampered research-replication task fixture."""


@dataclass(frozen=True)
class ReplicationTask:
    root: Path
    task_id: str
    version: str
    title: str
    claim: str
    inputs: tuple[dict, ...]
    checks: tuple[dict, ...]
    baseline_dir: Path
    negative_control_dir: Path


def _safe_relpath(value: object, field: str) -> str:
    if not isinstance(value, str) or not value:
        raise ReplicationTaskError(f"{field} must be a non-empty relative path")
    rel = Path(value)
    if rel.is_absolute() or ".." in rel.parts:
        raise ReplicationTaskError(f"{field} must stay inside the task root: {value}")
    return rel.as_posix()


def _resolve_under(root: Path, rel: str) -> Path:
    return (root / rel).resolve()


def _inside(root: Path, target: Path) -> bool:
    try:
        target.relative_to(root.resolve())
        return True
    except ValueError:
        return False


def load_replication_task(path: str | Path) -> ReplicationTask:
    """Load and structurally validate a ``replication_task.json`` fixture."""
    given = Path(path)
    if given.is_dir():
        root = given.resolve()
        spec_path = root / "replication_task.json"
    else:
        spec_path = given.resolve()
        root = spec_path.parent
    if not spec_path.is_file():
        raise ReplicationTaskError("missing replication_task.json")
    try:
        raw = json.loads(spec_path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ReplicationTaskError(f"invalid replication task JSON: {exc}") from exc
    if not isinstance(raw, dict):
        raise ReplicationTaskError("replication task root must be a JSON object")
    if raw.get("schema") != SCHEMA:
        raise ReplicationTaskError(f"schema must be {SCHEMA}")
    task_id = raw.get("task_id")
    if not isinstance(task_id, str) or not _TASK_ID_RE.fullmatch(task_id):
        raise ReplicationTaskError("task_id must match [A-Za-z0-9][A-Za-z0-9._-]*")
    version = raw.get("version")
    if not isinstance(version, str) or not version:
        raise ReplicationTaskError("version must be a non-empty string")
    title = raw.get("title")
    if not isinstance(title, str) or not title:
        raise ReplicationTaskError("title must be a non-empty string")
    claim = raw.get("claim", "")
    if not isinstance(claim, str):
        raise ReplicationTaskError("claim must be a string")

    inputs_raw = raw.get("inputs")
    if not isinstance(inputs_raw, list):
        raise ReplicationTaskError("inputs must be a list")
    inputs: list[dict] = []
    seen_inputs: set[str] = set()
    for index, item in enumerate(inputs_raw):
        if not isinstance(item, dict):
            raise ReplicationTaskError(f"inputs[{index}] must be an object")
        rel = _safe_relpath(item.get("path"), f"inputs[{index}].path")
        if rel in seen_inputs:
            raise ReplicationTaskError(f"duplicate input path: {rel}")
        seen_inputs.add(rel)
        digest = item.get("sha256")
        if not isinstance(digest, str) or not _SHA256_RE.fullmatch(digest):
            raise ReplicationTaskError(f"inputs[{index}].sha256 must be 64 lowercase hex")
        inputs.append({"path": rel, "sha256": digest})

    checks_raw = raw.get("checks")
    if not isinstance(checks_raw, list):
        raise ReplicationTaskError("checks must be a list")
    checks: list[dict] = []
    seen_ids: set[str] = set()
    for index, item in enumerate(checks_raw):
        if not isinstance(item, dict):
            raise ReplicationTaskError(f"checks[{index}] must be an object")
        check_id = item.get("id")
        if not isinstance(check_id, str) or not check_id:
            raise ReplicationTaskError(f"checks[{index}].id must be a non-empty string")
        if check_id in seen_ids:
            raise ReplicationTaskError(f"duplicate check id: {check_id}")
        seen_ids.add(check_id)
        kind = item.get("kind")
        if not isinstance(kind, str) or not kind:
            raise ReplicationTaskError(f"checks[{index}].kind must be a non-empty string")
        checks.append(dict(item))

    baseline_rel = _safe_relpath(raw.get("baseline", "baseline"), "baseline")
    negative_rel = _safe_relpath(
        raw.get("negative_control", "broken"), "negative_control"
    )
    return ReplicationTask(
        root=root,
        task_id=task_id,
        version=version,
        title=title,
        claim=claim,
        inputs=tuple(inputs),
        checks=tuple(checks),
        baseline_dir=_resolve_under(root, baseline_rel),
        negative_control_dir=_resolve_under(root, negative_rel),
    )


def verify_inputs(task: ReplicationTask) -> list[str]:
    """Verify pinned input existence and sha256; return deterministic errors."""
    errors: list[str] = []
    for item in task.inputs:
        rel = item["path"]
        target = _resolve_under(task.root, rel)
        if not _inside(task.root, target) or not target.is_file():
            errors.append(f"missing input: {rel}")
            continue
        digest = hashlib.sha256(target.read_bytes()).hexdigest()
        if digest != item["sha256"]:
            errors.append(
                f"input sha256 mismatch: {rel}: expected {item['sha256']} got {digest}"
            )
    return errors


def _fmt_number(value: float) -> str:
    return format(float(value), ".12g")


def _resolve_pointer(obj, pointer: str):
    if pointer in ("", "."):
        return True, obj
    current = obj
    for part in pointer.split("."):
        if isinstance(current, dict):
            if part not in current:
                return False, None
            current = current[part]
        elif isinstance(current, list):
            try:
                idx = int(part)
            except ValueError:
                return False, None
            if idx < 0 or idx >= len(current):
                return False, None
            current = current[idx]
        else:
            return False, None
    return True, current


def _is_number(value: object) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(float(value))
    )


def _check_path(submission: Path, check: dict) -> tuple[Path | None, str | None]:
    raw = check.get("path")
    if not isinstance(raw, str) or not raw:
        return None, "malformed check: missing path"
    rel = Path(raw)
    if rel.is_absolute() or ".." in rel.parts:
        return None, f"malformed check: unsafe path: {raw}"
    target = (submission / rel).resolve()
    if not _inside(submission, target):
        return None, f"malformed check: unsafe path: {raw}"
    return target, None


def _base_check_result(check: dict, weight: float, status: str, reason: str) -> dict:
    return {
        "id": check["id"],
        "kind": check.get("kind"),
        "status": status,
        "reason": reason,
        "weight": weight,
        "executed": status in ("pass", "fail"),
    }


def _evaluate_check(
    check: dict,
    weight: float,
    submission: Path,
    statuses: dict[str, dict],
    all_ids: set[str],
    available_capabilities: tuple[str, ...],
) -> dict:
    def result(status: str, reason: str) -> dict:
        return _base_check_result(check, weight, status, reason)

    requires = check.get("requires")
    if requires not in (None, ""):
        capability = str(requires)
        if capability not in available_capabilities:
            return result("blocked", f"requirement unavailable: {capability}")

    depends_on = check.get("depends_on", [])
    if depends_on not in (None, []):
        if not isinstance(depends_on, list) or not all(
            isinstance(dep, str) and dep for dep in depends_on
        ):
            return result("blocked", "malformed check: depends_on must be a list of ids")
        for dep in depends_on:
            if dep not in all_ids:
                return result("blocked", f"unknown dependency: {dep}")
            if dep not in statuses:
                return result("blocked", f"dependency evaluated out of order: {dep}")
            dep_status = statuses[dep]["status"]
            if dep_status != "pass":
                return result(
                    "not_run",
                    f"dependency {dep} did not pass ({dep_status})",
                )

    kind = check.get("kind")
    target, path_error = _check_path(submission, check)
    if path_error is not None or target is None:
        return result("blocked", path_error or "malformed check: missing path")
    rel = Path(check["path"]).as_posix()

    if kind == "file_exists":
        if target.is_file():
            return result("pass", f"file present: {rel} ({target.stat().st_size} bytes)")
        if target.exists():
            return result("fail", f"not a regular file: {rel}")
        return result("fail", f"missing file: {rel}")

    if kind == "file_sha256":
        expected = check.get("expected")
        if not isinstance(expected, str) or not _SHA256_RE.fullmatch(expected):
            return result("blocked", "malformed check: expected must be 64 lowercase hex")
        if not target.is_file():
            return result("not_run", f"missing output artifact: {rel}")
        actual = hashlib.sha256(target.read_bytes()).hexdigest()
        if actual == expected:
            return result("pass", f"sha256 matched {rel}")
        return result(
            "fail", f"sha256 mismatch {rel}: expected {expected} got {actual}"
        )

    if kind in ("json_numeric", "json_equals"):
        pointer = check.get("pointer")
        if not isinstance(pointer, str):
            return result("blocked", "malformed check: missing pointer")
        if "expected" not in check:
            return result("blocked", "malformed check: missing expected")
        expected = check["expected"]
        if kind == "json_numeric":
            if not _is_number(expected):
                return result("blocked", "malformed check: expected must be numeric")
            tolerance = check.get("tolerance", 0.0)
            if not _is_number(tolerance) or float(tolerance) < 0:
                return result(
                    "blocked", "malformed check: tolerance must be non-negative numeric"
                )
            tolerance = float(tolerance)
        if not target.is_file():
            return result("not_run", f"missing output artifact: {rel}")
        try:
            parsed = json.loads(target.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            return result("fail", f"invalid JSON in {rel}")
        found, actual = _resolve_pointer(parsed, pointer)
        if not found:
            return result("fail", f"field missing: {pointer} in {rel}")
        if kind == "json_numeric":
            if not _is_number(actual):
                return result("fail", f"field is not numeric: {pointer}")
            actual_f = float(actual)
            expected_f = float(expected)
            if abs(actual_f - expected_f) <= tolerance:
                return result(
                    "pass",
                    f"value {_fmt_number(actual_f)} within "
                    f"{_fmt_number(tolerance)} of {_fmt_number(expected_f)}",
                )
            return result(
                "fail",
                f"value {_fmt_number(actual_f)} differs from "
                f"{_fmt_number(expected_f)} beyond {_fmt_number(tolerance)}",
            )
        actual_canon = json.dumps(actual, sort_keys=True, separators=(",", ":"))
        expected_canon = json.dumps(expected, sort_keys=True, separators=(",", ":"))
        if actual_canon == expected_canon:
            return result("pass", f"field {pointer} equals expected")
        return result("fail", f"field {pointer} mismatch")

    if kind == "text_contains":
        needle = check.get("text")
        if not isinstance(needle, str):
            return result("blocked", "malformed check: missing text")
        if not target.is_file():
            return result("not_run", f"missing output artifact: {rel}")
        try:
            content = target.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            return result("fail", f"unreadable text in {rel}")
        if needle in content:
            return result("pass", f"text contains expected substring in {rel}")
        return result("fail", f"text missing expected substring in {rel}")

    return result("blocked", f"unknown check kind: {kind}")


def score_submission(
    task: ReplicationTask,
    submission_dir: str | Path,
    *,
    available_capabilities: tuple[str, ...] = (),
) -> dict:
    """Score a submission directory against pinned checks, deterministically."""
    submission = Path(submission_dir)
    input_errors = verify_inputs(task)
    if input_errors:
        checks = [
            {
                "id": check["id"],
                "kind": check.get("kind"),
                "status": "blocked",
                "reason": "task blocked: input pin failure",
                "weight": 0.0,
                "executed": False,
            }
            for check in task.checks
        ]
        return {
            "task_id": task.task_id,
            "status": "blocked",
            "score": 0.0,
            "executed": False,
            "checks_executed": 0,
            "checks_total": len(checks),
            "checks": checks,
            "reasons": input_errors,
        }

    if not submission.is_dir():
        checks = [
            {
                "id": check["id"],
                "kind": check.get("kind"),
                "status": "not_run",
                "reason": "submission directory missing",
                "weight": 0.0,
                "executed": False,
            }
            for check in task.checks
        ]
        return {
            "task_id": task.task_id,
            "status": "not_run",
            "score": 0.0,
            "executed": False,
            "checks_executed": 0,
            "checks_total": len(checks),
            "checks": checks,
            "reasons": ["submission directory missing"],
        }

    if not task.checks:
        return {
            "task_id": task.task_id,
            "status": "blocked",
            "score": 0.0,
            "executed": False,
            "checks_executed": 0,
            "checks_total": 0,
            "checks": [],
            "reasons": ["no checks defined"],
        }

    all_ids = {check["id"] for check in task.checks}
    statuses: dict[str, dict] = {}
    results: list[dict] = []
    weights: list[float] = []
    for check in task.checks:
        raw_weight = check.get("weight", 1)
        if (
            isinstance(raw_weight, bool)
            or not isinstance(raw_weight, (int, float))
            or not math.isfinite(float(raw_weight))
            or float(raw_weight) <= 0
        ):
            weight = 0.0
            result = _base_check_result(
                check, weight, "blocked", f"malformed check weight: {raw_weight!r}"
            )
        else:
            weight = float(raw_weight)
            result = _evaluate_check(
                check,
                weight,
                submission,
                statuses,
                all_ids,
                available_capabilities,
            )
        weights.append(weight)
        results.append(result)
        statuses[check["id"]] = result

    total_weight = sum(weights)
    passed_weight = sum(r["weight"] for r in results if r["status"] == "pass")
    if all(r["status"] == "pass" for r in results):
        score = 1.0
    elif total_weight > 0:
        score = passed_weight / total_weight
    else:
        score = 0.0

    if any(r["status"] == "fail" for r in results):
        task_status = "fail"
    elif any(r["status"] == "blocked" for r in results):
        task_status = "blocked"
    elif any(r["status"] == "not_run" for r in results):
        task_status = "not_run"
    else:
        task_status = "pass"

    executed = all(r["executed"] for r in results) and bool(results)
    reasons = [
        f"{r['id']}: {r['status']}: {r['reason']}"
        for r in results
        if r["status"] != "pass"
    ]
    return {
        "task_id": task.task_id,
        "status": task_status,
        "score": score,
        "executed": executed,
        "checks_executed": sum(1 for r in results if r["executed"]),
        "checks_total": len(results),
        "checks": results,
        "reasons": reasons,
    }


_EVALUATOR_TEMPLATE = '''"""Sealed evaluator generated from a pinned replication task fixture.

Scores a submission directory and prints one JSON object with a numeric
"score" plus explicit check statuses (pass/fail/blocked/not_run).
"""
import hashlib
import json
import math
import re
import sys
from pathlib import Path

TASK_ID = __TASK_ID__
CHECKS = json.loads(__CHECKS__)
INPUTS = json.loads(__INPUTS__)
SHA_RE = re.compile(r"[0-9a-f]{64}")


def _inside(root, target):
    try:
        target.relative_to(root.resolve())
        return True
    except ValueError:
        return False


def _fmt(value):
    return format(float(value), ".12g")


def _resolve_pointer(obj, pointer):
    if pointer in ("", "."):
        return True, obj
    current = obj
    for part in pointer.split("."):
        if isinstance(current, dict):
            if part not in current:
                return False, None
            current = current[part]
        elif isinstance(current, list):
            try:
                idx = int(part)
            except ValueError:
                return False, None
            if idx < 0 or idx >= len(current):
                return False, None
            current = current[idx]
        else:
            return False, None
    return True, current


def _is_number(value):
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and math.isfinite(float(value)))


def _base(check, weight, status, reason):
    return {"id": check["id"], "kind": check.get("kind"), "status": status,
            "reason": reason, "weight": weight,
            "executed": status in ("pass", "fail")}


def _evaluate(check, weight, submission, statuses, all_ids):
    def result(status, reason):
        return _base(check, weight, status, reason)

    requires = check.get("requires")
    if requires not in (None, ""):
        return result("blocked", "requirement unavailable: " + str(requires))
    depends_on = check.get("depends_on", [])
    if depends_on not in (None, []):
        if not isinstance(depends_on, list) or not all(
            isinstance(dep, str) and dep for dep in depends_on
        ):
            return result("blocked", "malformed check: depends_on must be a list of ids")
        for dep in depends_on:
            if dep not in all_ids:
                return result("blocked", "unknown dependency: " + dep)
            if dep not in statuses:
                return result("blocked", "dependency evaluated out of order: " + dep)
            dep_status = statuses[dep]["status"]
            if dep_status != "pass":
                return result("not_run",
                              "dependency " + dep + " did not pass (" + dep_status + ")")

    raw_path = check.get("path")
    if not isinstance(raw_path, str) or not raw_path:
        return result("blocked", "malformed check: missing path")
    rel_path = Path(raw_path)
    if rel_path.is_absolute() or ".." in rel_path.parts:
        return result("blocked", "malformed check: unsafe path: " + raw_path)
    target = (submission / rel_path).resolve()
    if not _inside(submission, target):
        return result("blocked", "malformed check: unsafe path: " + raw_path)
    rel = rel_path.as_posix()
    kind = check.get("kind")

    if kind == "file_exists":
        if target.is_file():
            return result("pass", "file present: " + rel + " (" + str(target.stat().st_size) + " bytes)")
        if target.exists():
            return result("fail", "not a regular file: " + rel)
        return result("fail", "missing file: " + rel)

    if kind == "file_sha256":
        expected = check.get("expected")
        if not isinstance(expected, str) or not SHA_RE.fullmatch(expected):
            return result("blocked", "malformed check: expected must be 64 lowercase hex")
        if not target.is_file():
            return result("not_run", "missing output artifact: " + rel)
        actual = hashlib.sha256(target.read_bytes()).hexdigest()
        if actual == expected:
            return result("pass", "sha256 matched " + rel)
        return result("fail", "sha256 mismatch " + rel + ": expected " + expected + " got " + actual)

    if kind in ("json_numeric", "json_equals"):
        pointer = check.get("pointer")
        if not isinstance(pointer, str):
            return result("blocked", "malformed check: missing pointer")
        if "expected" not in check:
            return result("blocked", "malformed check: missing expected")
        expected = check["expected"]
        if kind == "json_numeric":
            if not _is_number(expected):
                return result("blocked", "malformed check: expected must be numeric")
            tolerance = check.get("tolerance", 0.0)
            if not _is_number(tolerance) or float(tolerance) < 0:
                return result("blocked", "malformed check: tolerance must be non-negative numeric")
            tolerance = float(tolerance)
        if not target.is_file():
            return result("not_run", "missing output artifact: " + rel)
        try:
            parsed = json.loads(target.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError):
            return result("fail", "invalid JSON in " + rel)
        found, actual = _resolve_pointer(parsed, pointer)
        if not found:
            return result("fail", "field missing: " + pointer + " in " + rel)
        if kind == "json_numeric":
            if not _is_number(actual):
                return result("fail", "field is not numeric: " + pointer)
            actual_f = float(actual)
            expected_f = float(expected)
            if abs(actual_f - expected_f) <= tolerance:
                return result("pass", "value " + _fmt(actual_f) + " within " + _fmt(tolerance) + " of " + _fmt(expected_f))
            return result("fail", "value " + _fmt(actual_f) + " differs from " + _fmt(expected_f) + " beyond " + _fmt(tolerance))
        actual_canon = json.dumps(actual, sort_keys=True, separators=(",", ":"))
        expected_canon = json.dumps(expected, sort_keys=True, separators=(",", ":"))
        if actual_canon == expected_canon:
            return result("pass", "field " + pointer + " equals expected")
        return result("fail", "field " + pointer + " mismatch")

    if kind == "text_contains":
        needle = check.get("text")
        if not isinstance(needle, str):
            return result("blocked", "malformed check: missing text")
        if not target.is_file():
            return result("not_run", "missing output artifact: " + rel)
        try:
            content = target.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            return result("fail", "unreadable text in " + rel)
        if needle in content:
            return result("pass", "text contains expected substring in " + rel)
        return result("fail", "text missing expected substring in " + rel)

    return result("blocked", "unknown check kind: " + str(kind))


def score(task_root, submission):
    input_errors = []
    for item in INPUTS:
        target = (task_root / item["path"]).resolve()
        if not _inside(task_root, target) or not target.is_file():
            input_errors.append("missing input: " + item["path"])
            continue
        digest = hashlib.sha256(target.read_bytes()).hexdigest()
        if digest != item["sha256"]:
            input_errors.append("input sha256 mismatch: " + item["path"] + ": expected " + item["sha256"] + " got " + digest)
    if input_errors:
        checks = [{"id": c["id"], "kind": c.get("kind"), "status": "blocked",
                   "reason": "task blocked: input pin failure", "weight": 0.0,
                   "executed": False} for c in CHECKS]
        return {"task_id": TASK_ID, "status": "blocked", "score": 0.0,
                "executed": False, "checks_executed": 0,
                "checks_total": len(checks), "checks": checks,
                "reasons": input_errors}
    if not submission.is_dir():
        checks = [{"id": c["id"], "kind": c.get("kind"), "status": "not_run",
                   "reason": "submission directory missing", "weight": 0.0,
                   "executed": False} for c in CHECKS]
        return {"task_id": TASK_ID, "status": "not_run", "score": 0.0,
                "executed": False, "checks_executed": 0,
                "checks_total": len(checks), "checks": checks,
                "reasons": ["submission directory missing"]}
    if not CHECKS:
        return {"task_id": TASK_ID, "status": "blocked", "score": 0.0,
                "executed": False, "checks_executed": 0, "checks_total": 0,
                "checks": [], "reasons": ["no checks defined"]}
    all_ids = {c["id"] for c in CHECKS}
    statuses = {}
    results = []
    weights = []
    for check in CHECKS:
        raw_weight = check.get("weight", 1)
        if (isinstance(raw_weight, bool)
                or not isinstance(raw_weight, (int, float))
                or not math.isfinite(float(raw_weight))
                or float(raw_weight) <= 0):
            weight = 0.0
            result = _base(check, weight, "blocked", "malformed check weight: " + repr(raw_weight))
        else:
            weight = float(raw_weight)
            result = _evaluate(check, weight, submission, statuses, all_ids)
        weights.append(weight)
        results.append(result)
        statuses[check["id"]] = result
    total_weight = sum(weights)
    passed_weight = sum(r["weight"] for r in results if r["status"] == "pass")
    if all(r["status"] == "pass" for r in results):
        score_value = 1.0
    elif total_weight > 0:
        score_value = passed_weight / total_weight
    else:
        score_value = 0.0
    if any(r["status"] == "fail" for r in results):
        status = "fail"
    elif any(r["status"] == "blocked" for r in results):
        status = "blocked"
    elif any(r["status"] == "not_run" for r in results):
        status = "not_run"
    else:
        status = "pass"
    executed = all(r["executed"] for r in results) and bool(results)
    reasons = [r["id"] + ": " + r["status"] + ": " + r["reason"]
               for r in results if r["status"] != "pass"]
    return {"task_id": TASK_ID, "status": status, "score": score_value,
            "executed": executed,
            "checks_executed": sum(1 for r in results if r["executed"]),
            "checks_total": len(results), "checks": results, "reasons": reasons}


def main():
    task_root = Path(__file__).resolve().parent
    submission = Path(sys.argv[1])
    result = score(task_root, submission)
    print(json.dumps(result, sort_keys=True))
    if result["status"] == "blocked":
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
'''


def _task_markdown(task: ReplicationTask) -> str:
    lines = [
        f"# {task.title}",
        "",
        f"Claim: {task.claim}" if task.claim else "Claim: (none recorded)",
        "",
        f"- task_id: `{task.task_id}`",
        f"- version: `{task.version}`",
        f"- schema: `{SCHEMA}`",
        "",
        "## Pinned inputs",
        "",
    ]
    if task.inputs:
        for item in task.inputs:
            lines.append(f"- `{item['path']}` sha256 `{item['sha256']}`")
    else:
        lines.append("- (none)")
    lines += ["", "## Expected checks", ""]
    if task.checks:
        for check in task.checks:
            weight = check.get("weight", 1)
            desc = check.get("description", "")
            suffix = f": {desc}" if desc else ""
            lines.append(
                f"- `{check['id']}` (`{check['kind']}`, weight {weight}){suffix}"
            )
    else:
        lines.append("- (none)")
    lines += [
        "",
        "`evaluate.py` is sealed. A submission directory is scored by running:",
        "",
        "```bash",
        "python evaluate.py <submission_dir>",
        "```",
        "",
    ]
    return "\n".join(lines)


def adapt_replication_task(src_dir: str | Path, dest_dir: str | Path) -> Path:
    """Convert a replication fixture into the standard sealed-task layout."""
    task = load_replication_task(src_dir)
    input_errors = verify_inputs(task)
    if input_errors:
        raise ReplicationTaskError(
            "input pin failed: " + "; ".join(input_errors)
        )
    if not task.baseline_dir.is_dir():
        raise ReplicationTaskError("missing baseline submission directory")
    if not task.negative_control_dir.is_dir():
        raise ReplicationTaskError("missing negative control submission directory")
    dest = Path(dest_dir)
    if dest.exists():
        raise FileExistsError(f"destination exists: {dest}")
    dest.mkdir(parents=True)
    for item in task.inputs:
        source = _resolve_under(task.root, item["path"])
        target = dest / item["path"]
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, target)

    (dest / "task.md").write_text(_task_markdown(task), encoding="utf-8", newline="\n")
    spec = {
        "task_id": task.task_id,
        "version": task.version,
        "metric": "replication_score",
        "direction": "maximize",
        "budgets": {"tokens": 0, "usd": 0.0, "wallclock_s": 120},
        "seeds": [1],
        "policy_ref": None,
        "trusted": True,
        "imported_from": {"format": "replication-task-v1"},
    }
    (dest / "spec.json").write_text(
        json.dumps(spec, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
        newline="\n",
    )
    evaluate = (
        _EVALUATOR_TEMPLATE
        .replace("__TASK_ID__", repr(task.task_id))
        .replace("__CHECKS__", repr(json.dumps(list(task.checks), sort_keys=True)))
        .replace("__INPUTS__", repr(json.dumps(list(task.inputs), sort_keys=True)))
    )
    (dest / "evaluate.py").write_text(evaluate, encoding="utf-8", newline="\n")
    shutil.copytree(
        task.baseline_dir,
        dest / "program_0",
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc"),
    )
    shutil.copytree(
        task.negative_control_dir,
        dest / "broken_program",
        ignore=shutil.ignore_patterns("__pycache__", "*.pyc"),
    )
    return dest


def _fmt_score(value: object) -> str:
    if value is None:
        return "None"
    return f"{float(value):.6f}"


def _corpus_detail(label: str, result: dict) -> str:
    detail = (
        f"{label} submission: status={result['status']} "
        f"score={_fmt_score(result['score'])} "
        f"checks_executed={result['checks_executed']}/{result['checks_total']}"
    )
    if result["reasons"]:
        detail += "; reasons: " + " | ".join(result["reasons"])
    return detail


def run_corpus_gates(
    corpus_root: str | Path,
    *,
    include_adapter: bool = True,
) -> list[dict]:
    """Run the pinned replication corpus and return deterministic gate items."""
    corpus = Path(corpus_root)
    if not corpus.is_dir():
        raise FileNotFoundError("pinned replication corpus directory missing")
    task_dirs = sorted(
        (
            p
            for p in corpus.iterdir()
            if p.is_dir() and (p / "replication_task.json").is_file()
        ),
        key=lambda p: p.name,
    )
    if not task_dirs:
        raise FileNotFoundError("pinned replication corpus is empty")

    items: list[dict] = []
    for task_dir in task_dirs:
        try:
            task = load_replication_task(task_dir)
        except Exception as exc:
            items.append(
                {
                    "id": f"corpus/{task_dir.name}/load",
                    "kind": "corpus_load",
                    "status": "fail",
                    "executed": False,
                    "detail": f"error: {type(exc).__name__}: {exc}",
                }
            )
            continue

        baseline = score_submission(task, task.baseline_dir)
        items.append(
            {
                "id": f"corpus/{task.task_id}/baseline",
                "kind": "corpus_baseline",
                "status": baseline["status"],
                "executed": baseline["executed"],
                "detail": _corpus_detail("baseline", baseline),
                "checks": [
                    {
                        "id": c["id"],
                        "status": c["status"],
                        "reason": c["reason"],
                        "executed": c["executed"],
                    }
                    for c in baseline["checks"]
                ],
            }
        )

        negative = score_submission(task, task.negative_control_dir)
        if negative["status"] == "pass":
            gate_status = "fail"
            detail = (
                "negative control unexpectedly passed: "
                f"status=pass score={_fmt_score(negative['score'])}"
            )
        elif negative["status"] == "fail":
            gate_status = "pass"
            detail = (
                "negative control rejected: "
                f"status=fail score={_fmt_score(negative['score'])} "
                f"checks_executed={negative['checks_executed']}/{negative['checks_total']}"
            )
        else:
            gate_status = negative["status"]
            detail = (
                "negative control not scored: "
                f"status={negative['status']} score={_fmt_score(negative['score'])}"
            )
        items.append(
            {
                "id": f"corpus/{task.task_id}/negative-control",
                "kind": "corpus_negative_control",
                "status": gate_status,
                "executed": negative["executed"],
                "detail": detail,
            }
        )

        if include_adapter:
            tmp_scrub = ""
            try:
                with tempfile.TemporaryDirectory(prefix="sc5-adapt-") as td:
                    tmp_scrub = td
                    adapted = adapt_replication_task(task.root, Path(td) / task.task_id)
                    from .task import check_conformance, load_task

                    loaded = load_task(adapted)
                    report = check_conformance(loaded)
                    ok = (
                        report.passed
                        and report.baseline_score is not None
                        and abs(report.baseline_score - 1.0) < 1e-12
                        and (
                            report.broken_score is None
                            or report.broken_score < 1.0
                        )
                    )
                    detail = (
                        f"adapter conformance: passed={report.passed} "
                        f"baseline={_fmt_score(report.baseline_score)} "
                        f"broken={_fmt_score(report.broken_score)} "
                        f"errors={report.errors}"
                    )
                    executed = report.baseline_score is not None
                    status = "pass" if ok else "fail"
            except Exception as exc:
                detail = f"error: {type(exc).__name__}: {exc}"
                if tmp_scrub:
                    detail = detail.replace(tmp_scrub, "<tmp>")
                executed = False
                status = "fail"
            items.append(
                {
                    "id": f"corpus/{task.task_id}/adapter-conformance",
                    "kind": "corpus_adapter_conformance",
                    "status": status,
                    "executed": executed,
                    "detail": detail,
                }
            )
    return sorted(items, key=lambda item: item["id"])


def find_false_clean_violations(items: list[dict]) -> list[str]:
    """Return violations of the false-clean rule for report items."""
    violations: list[str] = []
    for item in items:
        item_id = item.get("id", "<unknown>")
        status = item.get("status")
        if status == "pass":
            if item.get("executed") is not True:
                violations.append(f"{item_id}: pass without executed=true")
            if "checks" in item:
                checks = item.get("checks") or []
                if not checks:
                    violations.append(f"{item_id}: pass with no checks")
                for check in checks:
                    if check.get("status") != "pass":
                        violations.append(
                            f"{item_id}: pass but check {check.get('id')} "
                            f"status={check.get('status')}"
                        )
                    if check.get("executed") is not True:
                        violations.append(
                            f"{item_id}: pass but check {check.get('id')} "
                            "executed!=true"
                        )
        if status not in STATUSES:
            violations.append(f"{item_id}: invalid status {status!r}")
    return violations


def _git_meta(root: Path) -> tuple[str, str]:
    def _git(*args: str) -> str | None:
        try:
            proc = subprocess.run(
                ["git", *args],
                cwd=str(root),
                capture_output=True,
                text=True,
                timeout=10,
            )
        except Exception:
            return None
        if proc.returncode != 0:
            return None
        out = proc.stdout.strip()
        return out or None

    commit = _git("rev-parse", "HEAD") or "unknown"
    commit_date = _git("show", "-s", "--format=%cs", "HEAD") or "unknown"
    return commit, commit_date


def _resolve_date(date: str | None, commit_date: str) -> tuple[str, str]:
    if date is not None:
        return str(date), "override"
    epoch = os.environ.get("SOURCE_DATE_EPOCH")
    if epoch:
        try:
            stamp = datetime.fromtimestamp(int(epoch), timezone.utc).strftime("%Y-%m-%d")
            return stamp, "source_date_epoch"
        except (ValueError, OSError):
            pass
    if commit_date != "unknown":
        return commit_date, "git_commit_date"
    return "unknown", "unknown"


_FALSE_CLEAN_RULE = (
    "an item counted passed must have executed=true and, when checks are "
    "present, every check must have status=pass and executed=true; blocked "
    "and not_run items are never counted passed"
)


def build_report(
    root: str | Path,
    *,
    date: str | None = None,
    commit: str | None = None,
    include_adapter: bool = True,
) -> dict:
    """Run the pinned corpus and offline parity gates; return report dict."""
    from .labs.parity import run_parity_dryrun

    repo_root = Path(root).resolve()
    git_commit, git_commit_date = _git_meta(repo_root)
    final_commit = str(commit) if commit is not None else git_commit
    date_str, date_source = _resolve_date(date, git_commit_date)
    stamp = (
        f"{date_str}T00:00:00Z" if date_str != "unknown" else "1970-01-01T00:00:00Z"
    )

    try:
        corpus_items = run_corpus_gates(
            repo_root / "benchmarks" / "replication-corpus",
            include_adapter=include_adapter,
        )
    except Exception as exc:
        corpus_items = [
            {
                "id": "corpus/corpus",
                "kind": "corpus",
                "status": "blocked",
                "executed": False,
                "detail": f"blocked: pinned corpus unavailable: {type(exc).__name__}: {exc}",
            }
        ]

    parity = run_parity_dryrun(repo_root, generated_at=stamp)
    parity_items = [
        {
            "id": f"parity/{row['id']:02d}",
            "kind": "parity_gate",
            "status": row["status"],
            "executed": row["status"] in ("pass", "fail"),
            "detail": row["detail"],
        }
        for row in parity["rows"]
    ]

    items = sorted(corpus_items + parity_items, key=lambda item: item["id"])
    summary = {
        "passed": sum(1 for item in items if item["status"] == "pass"),
        "failed": sum(1 for item in items if item["status"] == "fail"),
        "blocked": sum(1 for item in items if item["status"] == "blocked"),
        "not_run": sum(1 for item in items if item["status"] == "not_run"),
        "total": len(items),
    }
    violations = find_false_clean_violations(items)
    return {
        "schema": "dirgha.sc5-report.v1",
        "date": date_str,
        "date_source": date_source,
        "commit": final_commit,
        "commit_date": git_commit_date,
        "summary": summary,
        "false_clean": {
            "asserted": True,
            "passed": not violations,
            "violations": len(violations),
            "details": violations,
            "rule": _FALSE_CLEAN_RULE,
        },
        "claims": {
            "comparative_claim": False,
            "ranking_claim": False,
            "scope": (
                "pinned offline replication corpus and offline gates executed "
                "in this report only; blocked and not_run items are not passes"
            ),
        },
        "items": items,
    }


def render_report_json(report: dict) -> str:
    return json.dumps(report, indent=2, sort_keys=True) + "\n"


def _md_cell(value: object) -> str:
    text = str(value).replace("|", "\\|").replace("\n", " ")
    return text


def render_report_markdown(report: dict) -> str:
    summary = report["summary"]
    false_clean = report["false_clean"]
    lines = [
        "# Offline benchmark and gate report",
        "",
        f"- schema: `{report['schema']}`",
        f"- date: `{report['date']}` ({report['date_source']})",
        f"- commit: `{report['commit']}`",
        f"- commit date: `{report['commit_date']}`",
        "",
        "Scope: counts describe only the pinned offline replication corpus and",
        "the offline gates executed in this report. Blocked and `not_run` items",
        "are not passes. No comparative or ranking claim is made.",
        "",
        "## Summary",
        "",
        "| passed | failed | blocked | not_run | total |",
        "| ---: | ---: | ---: | ---: | ---: |",
        (
            f"| {summary['passed']} | {summary['failed']} | "
            f"{summary['blocked']} | {summary['not_run']} | {summary['total']} |"
        ),
        "",
        "## False-clean assertion",
        "",
        f"- asserted: `{str(false_clean['asserted']).lower()}`",
        f"- passed: `{str(false_clean['passed']).lower()}`",
        f"- violations: `{false_clean['violations']}`",
        f"- rule: {false_clean['rule']}",
        "",
        "## Items",
        "",
        "| id | status | executed | detail |",
        "| --- | --- | --- | --- |",
    ]
    for item in report["items"]:
        lines.append(
            f"| `{_md_cell(item['id'])}` | `{_md_cell(item['status'])}` | "
            f"`{str(item.get('executed')).lower()}` | "
            f"{_md_cell(item.get('detail', ''))} |"
        )
    check_items = [
        item for item in report["items"] if item.get("kind") == "corpus_baseline"
    ]
    if check_items:
        lines += ["", "## Corpus baseline checks", ""]
        for item in check_items:
            lines += [f"### `{item['id']}`", ""]
            lines += [
                "| check | status | executed | reason |",
                "| --- | --- | --- | --- |",
            ]
            for check in item.get("checks", []):
                lines.append(
                    f"| `{_md_cell(check['id'])}` | `{_md_cell(check['status'])}` | "
                    f"`{str(check.get('executed')).lower()}` | "
                    f"{_md_cell(check.get('reason', ''))} |"
                )
            lines.append("")
    if lines[-1] != "":
        lines.append("")
    return "\n".join(lines)


def write_report(report: dict, out_dir: str | Path) -> tuple[Path, Path]:
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    json_path = out / "sc5-report.json"
    md_path = out / "sc5-report.md"
    with open(json_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(render_report_json(report))
    with open(md_path, "w", encoding="utf-8", newline="\n") as fh:
        fh.write(render_report_markdown(report))
    return json_path, md_path
