import hashlib
import json
import os
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from . import db, swarm_gate, swarm_messages, swarm_routes, swarm_spec, swarm_store
from .db import DagError, fail, now_ms, session, write_tx

DEFAULT_EXEC_TIMEOUT_S = 60
POLL_INTERVAL_S = 0.1


def _is_git_repo(repo_dir):
    if repo_dir is None:
        return False
    try:
        proc = subprocess.run(["git", "-C", str(repo_dir), "rev-parse", "--git-dir"], capture_output=True)
    except OSError:
        return False
    return proc.returncode == 0


def _prepare_worker_dir(workdir, worker, *, git_repo, repo_dir):
    target = Path(workdir) / "workers" / worker
    if git_repo:
        subprocess.run(["git", "-C", str(repo_dir), "worktree", "prune"], capture_output=True)
        if not target.exists():
            target.parent.mkdir(parents=True, exist_ok=True)
            proc = subprocess.run(
                ["git", "-C", str(repo_dir), "worktree", "add", "--detach", str(target), "HEAD"],
                capture_output=True, text=True,
            )
            if proc.returncode != 0:
                fail("worktree_failed", f"could not create git worktree at {target}: {proc.stderr.strip()}", path=str(target))
    else:
        target.mkdir(parents=True, exist_ok=True)
    return target


def _terminate(proc):
    if proc.poll() is not None:
        return
    proc.terminate()
    try:
        proc.wait(timeout=2)
    except subprocess.TimeoutExpired:
        proc.kill()
        try:
            proc.wait(timeout=2)
        except subprocess.TimeoutExpired:
            pass


def run_swarm(state_dir, spec_path, *, adapter="shared-host", workers=None, workdir=None, repo_dir=None,
              ttl_s=30, timeout_s=120, at_ms=None):
    if adapter not in ("local", "shared-host"):
        fail("validation_error", "adapter must be local or shared-host", field="adapter")
    if workers is not None and (isinstance(workers, bool) or not isinstance(workers, int) or workers < 1):
        fail("validation_error", "workers must be an integer >= 1", field="workers")
    if isinstance(ttl_s, bool) or not isinstance(ttl_s, int) or ttl_s < 1:
        fail("validation_error", "ttl_s must be an integer >= 1", field="ttl_s")
    if isinstance(timeout_s, bool) or not isinstance(timeout_s, (int, float)) or timeout_s <= 0:
        fail("validation_error", "timeout_s must be a positive number", field="timeout_s")
    if at_ms is not None and (isinstance(at_ms, bool) or not isinstance(at_ms, int)):
        fail("validation_error", "at_ms must be an integer or null", field="at_ms")

    db.migrate(state_dir)
    spec = swarm_spec.validate_spec(swarm_spec.load_spec(spec_path))
    swarm_spec.plan_spec(spec)
    root = spec["root_dag_id"]

    with session(state_dir) as conn:
        run = swarm_store.create_run(conn, spec, adapter=adapter, at_ms=at_ms)
        swarm_messages.register_from_spec(conn, root, spec["comms"])
        swarm_routes.register_from_spec(conn, root, spec["routes"])

    workdir = Path(workdir) if workdir else Path(state_dir) / "work"
    workdir.mkdir(parents=True, exist_ok=True)
    logs_dir = workdir / "logs"
    logs_dir.mkdir(parents=True, exist_ok=True)
    worker_count = workers if workers is not None else (1 if adapter == "local" else 2)
    worker_names = [f"w{i}" for i in range(1, worker_count + 1)]
    git_repo = _is_git_repo(repo_dir)

    env = os.environ.copy()
    src_dir = str(Path(__file__).resolve().parents[1])
    env["PYTHONPATH"] = src_dir + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")

    procs, handles = [], []
    reassigned, orphans = [], []
    timed_out = False
    try:
        for name in worker_names:
            target = _prepare_worker_dir(workdir, name, git_repo=git_repo, repo_dir=repo_dir)
            handle = open(logs_dir / f"{name}.log", "ab")
            handles.append(handle)
            proc = subprocess.Popen(
                [sys.executable, "-m", "dag_ctl", "--state-dir", str(state_dir), "--json", "swarm", "worker",
                 "--root", root, "--worker", name, "--workdir", str(target), "--ttl-s", str(ttl_s),
                 "--idle-exit-s", "5"],
                stdout=handle, stderr=subprocess.STDOUT, env=env,
            )
            procs.append(proc)
        with session(state_dir) as conn:
            deadline = time.monotonic() + timeout_s

            def collect(reaped):
                for node_id in reaped["reassigned"]:
                    if node_id not in reassigned:
                        reassigned.append(node_id)
                for node_id in reaped["orphans"]:
                    if node_id not in orphans:
                        orphans.append(node_id)

            while True:
                collect(swarm_store.reap_expired(conn, root))
                if swarm_store.run_complete(conn, root):
                    break
                if time.monotonic() >= deadline:
                    timed_out = True
                    break
                if procs and all(proc.poll() is not None for proc in procs):
                    collect(swarm_store.reap_expired(conn, root))
                    break
                time.sleep(POLL_INTERVAL_S)
    finally:
        for proc in procs:
            _terminate(proc)
        for handle in handles:
            handle.close()

    with session(state_dir) as conn:
        status = swarm_store.run_status(conn, root)
        nodes = status["nodes"]
        final_state = "completed" if nodes["done"] == nodes["total"] and nodes["total"] > 0 else "failed"
        with write_tx(conn):
            conn.execute("UPDATE swarm_runs SET state=?, updated_at_ms=? WHERE root_dag_id=?", (final_state, now_ms(conn), root))
        status = swarm_store.run_status(conn, root)
    result = {
        "run_id": run["run_id"], "root_dag_id": root, "state": status["state"], "nodes": status["nodes"],
        "reassigned": reassigned, "orphans": orphans, "receipt_count": status["receipt_count"],
        "workers": worker_count,
    }
    if timed_out:
        result["timed_out"] = True
    return result


def _heartbeat(conn, root, lease_id, fence, ttl_s, at_ms=None):
    try:
        swarm_store.renew_lease(conn, root, lease_id, fence_token=fence, ttl_s=ttl_s, at_ms=at_ms)
        return True
    except DagError:
        return False


def _renew_interval(ttl_s):
    return max(ttl_s / 2.0, 0.1)


def _exec_action(action, workdir, *, heartbeat=None, ttl_s=30):
    timeout_s = action.get("timeout_s", DEFAULT_EXEC_TIMEOUT_S)
    interval = _renew_interval(ttl_s)
    out_file, err_file = tempfile.TemporaryFile(), tempfile.TemporaryFile()
    try:
        try:
            proc = subprocess.Popen(action["argv"], cwd=str(workdir), stdout=out_file, stderr=err_file, shell=False)
        except (OSError, ValueError) as exc:
            return "failed", {"error": "exec_error", "reason": str(exc)}
        start = last = time.monotonic()
        while proc.poll() is None:
            now = time.monotonic()
            if now - start >= timeout_s:
                proc.kill()
                proc.wait()
                out_file.seek(0)
                err_file.seek(0)
                output = out_file.read() + err_file.read()
                return "failed", {"error": "exec_timeout", "output_sha256": "sha256:" + hashlib.sha256(output).hexdigest()}
            if heartbeat is not None and now - last >= interval:
                if not heartbeat():
                    proc.kill()
                    proc.wait()
                    raise DagError("stale_fence", "lease was lost while an exec action was running")
                last = now
            time.sleep(0.02)
        out_file.seek(0)
        err_file.seek(0)
        output = out_file.read() + err_file.read()
    finally:
        out_file.close()
        err_file.close()
    if proc.returncode != 0:
        return "failed", {"exit_code": proc.returncode, "output_sha256": "sha256:" + hashlib.sha256(output).hexdigest()}
    return "succeeded", None


def _sleep_action(seconds, *, heartbeat=None, ttl_s=30):
    interval = _renew_interval(ttl_s)
    deadline = time.monotonic() + seconds
    last = time.monotonic()
    while True:
        now = time.monotonic()
        if now >= deadline:
            return
        if heartbeat is not None and now - last >= interval:
            if not heartbeat():
                raise DagError("stale_fence", "lease was lost while a sleep action was running")
            last = now
        time.sleep(min(0.05, max(0.0, deadline - time.monotonic())))


def _select_slot(conn, root, node, attempt_id, routes, ttl_s, at_ms, *, heartbeat=None, slot_ttl=None):
    slot_ttl = max(slot_ttl or 0, ttl_s, 60)
    interval = _renew_interval(ttl_s)
    last = time.monotonic()
    while True:
        try:
            return swarm_routes.select_route(
                conn, root, role=node["role"], attempt_id=attempt_id,
                role_routes=routes["role_routes"], allowed_models=routes.get("allowed_models"),
                ttl_s=slot_ttl, at_ms=at_ms,
            )
        except DagError as exc:
            if exc.code != "route_cap_exceeded":
                raise
        now = time.monotonic()
        if heartbeat is not None and now - last >= interval:
            if not heartbeat():
                raise DagError("stale_fence", "lease was lost while waiting for a route slot")
            last = now
        time.sleep(0.05)


def _complete_with_gate_failure(conn, root, claim, worker, *, outcome, detail, at_ms):
    node = claim["node"]
    digest = swarm_messages.message_log_digest(conn, root)
    body = {
        "event": "swarm_attempt_completed", "node_id": node["id"], "attempt_id": claim["attempt_id"],
        "role": node["role"], "worker": worker, "route": node["route"], "replica": None,
        "outcome": outcome, "edits": [], "gate": None, "message_count": digest["message_count"],
        "message_seq": digest["last_seq"], "message_log_digest": digest["digest"], "detail": detail,
    }
    return swarm_store.complete_node(
        conn, root, claim["lease_id"], fence_token=claim["fence_token"], outcome=outcome, edits=[],
        gate=None, message_digest=digest, detail=detail, receipt_body=body, at_ms=at_ms,
    )


def _execute_claim(conn, root, claim, *, worker, workdir, ttl_s, at_ms):
    node = claim["node"]
    node_id = node["id"]
    lease_id = claim["lease_id"]
    fence = claim["fence_token"]
    attempt_id = claim["attempt_id"]
    row = conn.execute("SELECT spec_json FROM swarm_runs WHERE root_dag_id=?", (root,)).fetchone()
    spec = json.loads(row["spec_json"])
    routes, gates, comms = spec["routes"], spec["gates"], spec["comms"]

    slot = None
    action = node.get("action")
    slot_ttl = max(ttl_s, 60)
    if isinstance(action, dict) and action.get("kind") == "exec":
        slot_ttl = max(slot_ttl, int(action.get("timeout_s", DEFAULT_EXEC_TIMEOUT_S)) + 30)
    elif isinstance(action, dict) and action.get("kind") == "sleep":
        seconds = action.get("seconds", 0)
        if isinstance(seconds, (int, float)) and seconds > 0:
            slot_ttl = max(slot_ttl, int(seconds) + 30)
    try:
        try:
            slot = _select_slot(conn, root, node, attempt_id, routes, ttl_s, at_ms, heartbeat=lambda: _heartbeat(conn, root, lease_id, fence, ttl_s, at_ms), slot_ttl=slot_ttl)
        except DagError as exc:
            if exc.code != "stale_fence":
                try:
                    _complete_with_gate_failure(conn, root, claim, worker, outcome="failed", detail={"error": exc.code}, at_ms=at_ms)
                except DagError:
                    pass
            return
        edits, gate, detail, outcome = [], None, None, "succeeded"
        try:
            swarm_store.renew_lease(conn, root, lease_id, fence_token=fence, ttl_s=ttl_s, at_ms=at_ms)
        except DagError:
            pass

        try:
            if isinstance(action, dict):
                kind = action.get("kind")
                if kind == "write":
                    try:
                        decision = swarm_gate.apply_edit(
                            conn, root, node_id=node_id, role=node["role"], path=action["path"],
                            content=action["content"], scope=node["scope"], deny_paths=gates["edit"]["deny_paths"],
                            max_bytes=gates["edit"]["max_bytes"], worktree_root=workdir,
                            secrets=gates["edit"]["secrets"], worker=worker, at_ms=at_ms,
                        )
                        gate = decision
                        edits = [{"path": decision["path"], "sha256": decision["sha256"], "bytes": decision["bytes"]}]
                    except DagError as exc:
                        if exc.code == "edit_denied":
                            reason = exc.details.get("reason")
                            gate = {"decision": "deny", "reason": reason, "path": exc.details.get("path"), "error": "edit_denied"}
                            detail = {"error": "edit_denied", "reason": reason}
                        else:
                            detail = {"error": exc.code}
                        outcome = "failed"
                elif kind == "exec":
                    outcome, detail = _exec_action(action, workdir, heartbeat=lambda: _heartbeat(conn, root, lease_id, fence, ttl_s, at_ms), ttl_s=ttl_s)
                elif kind == "sleep":
                    seconds = action.get("seconds", 0)
                    if isinstance(seconds, (int, float)) and seconds > 0:
                        _sleep_action(seconds, heartbeat=lambda: _heartbeat(conn, root, lease_id, fence, ttl_s, at_ms), ttl_s=ttl_s)
        except DagError as exc:
            if exc.code == "stale_fence":
                return
            outcome, detail = "failed", {"error": exc.code}

        notify = node.get("notify")
        if notify and outcome == "succeeded":
            try:
                swarm_messages.send_message(
                    conn, root, sender=node["role"], recipient=notify["to"], body=notify["body"],
                    comms=comms, worker=worker, at_ms=at_ms,
                )
            except DagError as exc:
                outcome = "failed"
                detail = {"error": exc.code}

        try:
            swarm_store.renew_lease(conn, root, lease_id, fence_token=fence, ttl_s=ttl_s, at_ms=at_ms)
        except DagError:
            pass

        digest = swarm_messages.message_log_digest(conn, root)
        body = {
            "event": "swarm_attempt_completed", "node_id": node_id, "attempt_id": attempt_id,
            "role": node["role"], "worker": worker, "route": slot["route"], "replica": slot["replica"],
            "outcome": outcome, "edits": edits, "gate": gate, "message_count": digest["message_count"],
            "message_seq": digest["last_seq"], "message_log_digest": digest["digest"], "detail": detail,
        }
        try:
            swarm_store.complete_node(
                conn, root, lease_id, fence_token=fence, outcome=outcome, edits=edits, gate=gate,
                message_digest=digest, detail=detail, receipt_body=body, at_ms=at_ms,
            )
        except DagError:
            pass
    finally:
        if slot is not None:
            try:
                swarm_routes.release_slot(conn, root, slot_id=slot["slot_id"], attempt_id=attempt_id, at_ms=at_ms)
            except DagError:
                pass


def worker_loop(state_dir, root_dag_id, *, worker, workdir, ttl_s=30, idle_exit_s=5.0, at_ms=None):
    if not isinstance(root_dag_id, str) or not root_dag_id:
        fail("validation_error", "root_dag_id must be a non-empty string", field="root_dag_id")
    if not isinstance(worker, str) or not worker:
        fail("validation_error", "worker must be a non-empty string", field="worker")
    if not isinstance(workdir, (str, os.PathLike)) or not str(workdir):
        fail("validation_error", "workdir must be a non-empty path", field="workdir")
    if isinstance(ttl_s, bool) or not isinstance(ttl_s, int) or ttl_s < 1:
        fail("validation_error", "ttl_s must be an integer >= 1", field="ttl_s")
    if isinstance(idle_exit_s, bool) or not isinstance(idle_exit_s, (int, float)) or idle_exit_s < 0:
        fail("validation_error", "idle_exit_s must be a non-negative number", field="idle_exit_s")
    if at_ms is not None and (isinstance(at_ms, bool) or not isinstance(at_ms, int)):
        fail("validation_error", "at_ms must be an integer or null", field="at_ms")
    workdir = Path(workdir)
    workdir.mkdir(parents=True, exist_ok=True)
    processed, exit_reason, idle_since = 0, "complete", None
    with session(state_dir) as conn:
        while True:
            claim = swarm_store.claim_node(conn, root_dag_id, worker=worker, ttl_s=ttl_s, at_ms=at_ms)
            if claim is None:
                if swarm_store.run_complete(conn, root_dag_id):
                    exit_reason = "complete"
                    break
                now = time.monotonic()
                if idle_since is None:
                    idle_since = now
                elif now - idle_since >= idle_exit_s:
                    exit_reason = "idle"
                    break
                time.sleep(POLL_INTERVAL_S)
                continue
            idle_since = None
            _execute_claim(conn, root_dag_id, claim, worker=worker, workdir=workdir, ttl_s=ttl_s, at_ms=at_ms)
            processed += 1
    return {"worker": worker, "root_dag_id": root_dag_id, "nodes_processed": processed, "exit_reason": exit_reason}
