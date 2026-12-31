import hashlib
import json
import os
import re
import subprocess
import tempfile
import time
import unicodedata
import uuid

from . import intents
from .db import fail, now_ms, write_tx

DECISION_SCHEMA = "dirgha.swarm-gate/v1"
DEFAULT_MAX_BYTES = 1048576

_SECRET_PATTERNS = [
    re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----"),
    re.compile(r"\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bsk-[A-Za-z0-9_-]{20,}\b"),
    re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b"),
]


def _glob_regex(pattern):
    out, i, n = [], 0, len(pattern)
    while i < n:
        ch = pattern[i]
        if ch == "*":
            j = i
            while j < n and pattern[j] == "*":
                j += 1
            if j - i >= 2:
                if j < n and pattern[j] == "/":
                    out.append("(?:.*/)?")
                    i = j + 1
                else:
                    out.append(".*")
                    i = j
            else:
                out.append("[^/]*")
                i += 1
        elif ch == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(ch))
            i += 1
    return "^" + "".join(out) + "$"


def glob_match(pattern, path):
    if not isinstance(pattern, str) or not isinstance(path, str):
        fail("validation_error", "glob_match requires string pattern and path")
    return re.match(_glob_regex(pattern), path) is not None


def _normalize_edit_path(path):
    if not isinstance(path, str) or path == "":
        return None
    value = unicodedata.normalize("NFC", path)
    if value.startswith("/") or "\\" in value:
        return None
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in value):
        return None
    parts = value.split("/")
    if any(part in ("", ".", "..") for part in parts):
        return None
    return value


def _within(target, root):
    root = root.rstrip("/") or "/"
    return target == root or target.startswith(root + "/")


def _symlink_escape(worktree_root, rel_path):
    real_root = os.path.realpath(str(worktree_root))
    current = real_root
    for part in rel_path.split("/"):
        current = os.path.join(current, part)
        if os.path.islink(current):
            return True
        if not os.path.exists(current):
            break
    target = os.path.join(real_root, *rel_path.split("/"))
    return not _within(os.path.realpath(target), real_root)


def _secret_in(content):
    return any(p.search(content) for p in _SECRET_PATTERNS)


def _require_str(name, value):
    if not isinstance(value, str) or not value:
        fail("validation_error", f"{name} must be a non-empty string")
    return value


def _require_str_list(name, value):
    if not isinstance(value, (list, tuple)) or any(not isinstance(v, str) for v in value):
        fail("validation_error", f"{name} must be a list of strings")
    return list(value)


def _check_args(root_dag_id, node_id, role, scope, deny_paths, max_bytes, content, new_bytes, secrets, worker, at_ms):
    _require_str("root_dag_id", root_dag_id)
    _require_str("node_id", node_id)
    _require_str("role", role)
    _require_str_list("scope", scope)
    _require_str_list("deny_paths", deny_paths)
    if isinstance(max_bytes, bool) or not isinstance(max_bytes, int) or max_bytes < 0:
        fail("validation_error", "max_bytes must be a non-negative integer")
    if content is not None and not isinstance(content, str):
        fail("validation_error", "content must be a string or null")
    if new_bytes is not None and (isinstance(new_bytes, bool) or not isinstance(new_bytes, int) or new_bytes < 0):
        fail("validation_error", "new_bytes must be a non-negative integer or null")
    if not isinstance(secrets, bool):
        fail("validation_error", "secrets must be a boolean")
    if worker is not None and not isinstance(worker, str):
        fail("validation_error", "worker must be a string or null")
    if at_ms is not None and (isinstance(at_ms, bool) or not isinstance(at_ms, int)):
        fail("validation_error", "at_ms must be an integer or null")


def _decide(*, root_dag_id, node_id, role, path, scope, deny_paths, max_bytes, content, new_bytes, worktree_root, secrets):
    if path is not None and not isinstance(path, str):
        fail("validation_error", "path must be a string")
    if worktree_root is not None and not isinstance(worktree_root, (str, os.PathLike)):
        fail("validation_error", "worktree_root must be a path string or null")
    if isinstance(content, str):
        raw = content.encode("utf-8")
        size = new_bytes if new_bytes is not None else len(raw)
        digest = "sha256:" + hashlib.sha256(raw).hexdigest()
    else:
        size = new_bytes if new_bytes is not None else 0
        digest = None

    def decision(verdict, reason, recorded_path):
        return {
            "schema": DECISION_SCHEMA, "decision": verdict, "reason": reason, "path": recorded_path,
            "bytes": size, "sha256": digest, "node_id": node_id, "role": role, "root_dag_id": root_dag_id,
        }

    normalized = _normalize_edit_path(path)
    if normalized is None:
        return decision("deny", "invalid_path", path if isinstance(path, str) else "")
    if worktree_root is not None and _symlink_escape(worktree_root, normalized):
        return decision("deny", "symlink_escape", normalized)
    if not any(glob_match(pat, normalized) for pat in scope):
        return decision("deny", "out_of_scope", normalized)
    if any(glob_match(pat, normalized) for pat in deny_paths):
        return decision("deny", "denied_path", normalized)
    if size > max_bytes:
        return decision("deny", "too_large", normalized)
    if secrets and content is not None and _secret_in(content):
        return decision("deny", "secret_detected", normalized)
    return decision("allow", "allowed", normalized)


def _record_decision(conn, decision, *, worker, at_ms):
    decision_id = "gate-" + uuid.uuid4().hex
    ts = at_ms if at_ms is not None else now_ms(conn)
    with write_tx(conn):
        conn.execute(
            "INSERT INTO swarm_gate_decisions(decision_id, root_dag_id, node_id, role, path, decision, reason, bytes, content_sha256, worker, at_ms)"
            " VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            (decision_id, decision["root_dag_id"], decision["node_id"], decision["role"], decision["path"],
             decision["decision"], decision["reason"], decision["bytes"], decision["sha256"], worker, ts),
        )
        receipt = intents.append_receipt(
            conn, decision["root_dag_id"], f"gate:{decision_id}",
            {"event": "swarm_gate_decision", "decision_id": decision_id, "node_id": decision["node_id"],
             "role": decision["role"], "path": decision["path"], "decision": decision["decision"],
             "reason": decision["reason"], "bytes": decision["bytes"], "content_sha256": decision["sha256"]},
        )
    return {**decision, "at_ms": ts, "decision_id": decision_id, "receipt_seq": receipt["seq"]}


def validate_edit(conn, root_dag_id, *, node_id, role, path, scope, deny_paths, max_bytes=DEFAULT_MAX_BYTES,
                  content=None, new_bytes=None, worktree_root=None, secrets=True, worker=None, at_ms=None):
    _check_args(root_dag_id, node_id, role, scope, deny_paths, max_bytes, content, new_bytes, secrets, worker, at_ms)
    decision = _decide(
        root_dag_id=root_dag_id, node_id=node_id, role=role, path=path, scope=scope, deny_paths=deny_paths,
        max_bytes=max_bytes, content=content, new_bytes=new_bytes, worktree_root=worktree_root, secrets=secrets,
    )
    return _record_decision(conn, decision, worker=worker, at_ms=at_ms)


def _atomic_write(worktree_root, rel_path, content):
    root = os.path.realpath(str(worktree_root))
    target = os.path.join(root, *rel_path.split("/"))
    if os.path.islink(target):
        return False
    parent = os.path.dirname(target)
    os.makedirs(parent, exist_ok=True)
    real_parent = os.path.realpath(parent)
    if not _within(real_parent, root):
        return False
    fd, tmp = tempfile.mkstemp(prefix=".dag-gate-", dir=real_parent)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(content.encode("utf-8"))
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, target)
    except BaseException:
        if os.path.exists(tmp):
            os.unlink(tmp)
        raise
    return True


def apply_edit(conn, root_dag_id, *, node_id, role, path, content, scope, deny_paths, max_bytes=DEFAULT_MAX_BYTES,
               worktree_root=None, secrets=True, worker=None, at_ms=None):
    _check_args(root_dag_id, node_id, role, scope, deny_paths, max_bytes, content, None, secrets, worker, at_ms)
    if not isinstance(content, str):
        fail("validation_error", "content must be a string")
    if worktree_root is None or not isinstance(worktree_root, (str, os.PathLike)):
        fail("validation_error", "worktree_root is required for apply_edit")
    decision = _decide(
        root_dag_id=root_dag_id, node_id=node_id, role=role, path=path, scope=scope, deny_paths=deny_paths,
        max_bytes=max_bytes, content=content, new_bytes=None, worktree_root=worktree_root, secrets=secrets,
    )
    if decision["decision"] == "deny":
        _record_decision(conn, decision, worker=worker, at_ms=at_ms)
        fail("edit_denied", f"edit denied: {decision['reason']}", reason=decision["reason"], path=decision["path"])
    try:
        written = _atomic_write(worktree_root, decision["path"], content)
    except OSError as exc:
        fail("edit_write_failed", f"could not write {decision['path']}: {exc}", path=decision["path"])
    if not written:
        decision = {**decision, "decision": "deny", "reason": "symlink_escape"}
        _record_decision(conn, decision, worker=worker, at_ms=at_ms)
        fail("edit_denied", "edit denied: symlink_escape", reason="symlink_escape", path=decision["path"])
    recorded = _record_decision(conn, decision, worker=worker, at_ms=at_ms)
    return {**recorded, "written": True}


def _run_check(argv, cwd, timeout_s):
    try:
        proc = subprocess.run(argv, cwd=str(cwd), capture_output=True, timeout=timeout_s, shell=False)
    except subprocess.TimeoutExpired:
        return None, None, "check_timeout"
    except (OSError, ValueError):
        return None, None, "exec_error"
    output = (proc.stdout or b"") + (proc.stderr or b"")
    return proc.returncode, "sha256:" + hashlib.sha256(output).hexdigest(), None


def red_green(conn, root_dag_id, *, node_id, argv, base_dir, head_dir, timeout_s=60, worker=None, at_ms=None):
    _require_str("root_dag_id", root_dag_id)
    _require_str("node_id", node_id)
    if not isinstance(argv, (list, tuple)) or not argv or any(not isinstance(a, str) for a in argv):
        fail("validation_error", "argv must be a non-empty list of strings")
    if not isinstance(base_dir, (str, os.PathLike)) or not isinstance(head_dir, (str, os.PathLike)):
        fail("validation_error", "base_dir and head_dir must be paths")
    if isinstance(timeout_s, bool) or not isinstance(timeout_s, (int, float)) or timeout_s <= 0:
        fail("validation_error", "timeout_s must be a positive number")
    if worker is not None and not isinstance(worker, str):
        fail("validation_error", "worker must be a string or null")

    started = time.monotonic()
    base_exit, base_sha, err = _run_check(list(argv), base_dir, timeout_s)
    head_exit, head_sha = None, None
    if err is None:
        head_exit, head_sha, err = _run_check(list(argv), head_dir, timeout_s)
    if err is not None:
        reason = err
    elif base_exit == 0:
        reason = "green_on_base"
    elif head_exit != 0:
        reason = "red_on_head"
    else:
        reason = "pass"
    passed = reason == "pass"
    duration_ms = int((time.monotonic() - started) * 1000)
    result = {
        "check": "red_green", "passed": passed, "reason": reason, "base_exit": base_exit, "head_exit": head_exit,
        "base_output_sha256": base_sha, "head_output_sha256": head_sha, "duration_ms": duration_ms,
    }
    check_id = "chk-" + uuid.uuid4().hex
    ts = at_ms if at_ms is not None else now_ms(conn)
    with write_tx(conn):
        conn.execute(
            "INSERT INTO swarm_checks(check_id, root_dag_id, node_id, check_type, verdict, detail_json, at_ms) VALUES (?,?,?,?,?,?,?)",
            (check_id, root_dag_id, node_id, "red_green", "pass" if passed else "fail", json.dumps(result, sort_keys=True), ts),
        )
        receipt = intents.append_receipt(
            conn, root_dag_id, f"check:{check_id}",
            {"event": "swarm_check", "check_id": check_id, "node_id": node_id, "check_type": "red_green",
             "passed": passed, "reason": reason, "base_exit": base_exit, "head_exit": head_exit},
        )
    return {**result, "check_id": check_id, "node_id": node_id, "verdict": "pass" if passed else "fail",
            "at_ms": ts, "receipt_seq": receipt["seq"]}
