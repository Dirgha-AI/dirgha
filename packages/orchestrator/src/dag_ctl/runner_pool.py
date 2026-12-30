import re
from . import intents
from .db import fail, now_ms, write_tx
from .models import canonical_sha256
from .rail import _AckAdapter, _require_root, schedule_timer_tx
COMMIT_RE = re.compile(r"^[0-9a-f]{40}$")
ACTIVE_STATES = ("dispatched", "running")
def _runner_doc(row): return {**dict(row), "local_forge": bool(row["local_forge"])}
def _get_runner(conn, root_dag_id, runner_id):
    row = conn.execute("SELECT * FROM runner_registrations WHERE root_dag_id=? AND runner_id=?", (root_dag_id, runner_id)).fetchone()
    if row is None: fail("runner_not_registered", f"runner {runner_id} is not registered", runner_id=runner_id)
    return row
def register_runner(conn, *, root_dag_id, runner_id, label, workdir, capacity=1, local_forge=False):
    if local_forge and capacity != 1: fail("local_forge_capacity", "local-forge capacity is fixed at 1")
    with write_tx(conn):
        _require_root(conn, root_dag_id); existing = conn.execute("SELECT * FROM runner_registrations WHERE root_dag_id=? AND runner_id=?", (root_dag_id, runner_id)).fetchone()
        if existing is not None:
            if not (existing["label"] == label and existing["workdir"] == workdir and existing["capacity"] == capacity and bool(existing["local_forge"]) == local_forge): fail("runner_conflict", f"runner {runner_id} is already registered with different attributes", runner_id=runner_id)
            return {**_runner_doc(existing), "replayed": True}
        if conn.execute("SELECT 1 FROM runner_registrations WHERE root_dag_id=? AND label=?", (root_dag_id, label)).fetchone(): fail("runner_label_taken", f"runner label {label!r} is already registered in root {root_dag_id}", label=label)
        if conn.execute("SELECT 1 FROM runner_registrations WHERE root_dag_id=? AND workdir=?", (root_dag_id, workdir)).fetchone(): fail("workdir_conflict", f"runner workdir {workdir!r} is already registered in root {root_dag_id}", workdir=workdir)
        if local_forge and conn.execute("SELECT 1 FROM runner_registrations WHERE root_dag_id=? AND local_forge=1 AND state='active'", (root_dag_id,)).fetchone(): fail("local_forge_limit", "only one active local-forge runner is allowed per root")
        conn.execute("INSERT INTO runner_registrations(root_dag_id,runner_id,label,workdir,capacity,local_forge,fencing_epoch,state,registered_at_ms) VALUES (?,?,?,?,?,?,?,?,?)", (root_dag_id, runner_id, label, workdir, capacity, 1 if local_forge else 0, 1, "active", now_ms(conn))); intents.append_receipt(conn, root_dag_id, f"runner:{runner_id}:registered", {"event": "runner_registered", "runner_id": runner_id, "label": label, "workdir": workdir, "capacity": capacity, "local_forge": local_forge, "fencing_epoch": 1})
        return {**_runner_doc(_get_runner(conn, root_dag_id, runner_id)), "replayed": False}
def rotate_runner_epoch(conn, *, root_dag_id, runner_id):
    with write_tx(conn):
        epoch = _get_runner(conn, root_dag_id, runner_id)["fencing_epoch"] + 1; conn.execute("UPDATE runner_registrations SET fencing_epoch=? WHERE root_dag_id=? AND runner_id=?", (epoch, root_dag_id, runner_id))
        intents.append_receipt(conn, root_dag_id, f"runner:{runner_id}:epoch:{epoch}", {"event": "runner_epoch_rotated", "runner_id": runner_id, "fencing_epoch": epoch}); return {"runner_id": runner_id, "fencing_epoch": epoch}
def dispatch_job(conn, *, root_dag_id, car_id, runner_id, attempt, lease_epoch, attestation_sha256, actor_did="did:key:service:rail", timeout_ms=3600000, at_ms=None):
    with write_tx(conn):
        _require_root(conn, root_dag_id); reg = _get_runner(conn, root_dag_id, runner_id)
        if reg["state"] != "active": fail("runner_retired", f"runner {runner_id} is retired", runner_id=runner_id)
        if lease_epoch != reg["fencing_epoch"]: fail("stale_epoch", f"runner {runner_id} is fenced at epoch {reg['fencing_epoch']}, got {lease_epoch}", runner_id=runner_id)
        car = conn.execute("SELECT * FROM merge_cars WHERE root_dag_id=? AND car_id=?", (root_dag_id, car_id)).fetchone()
        if car is None: fail("car_not_found", f"car {car_id} does not exist", car_id=car_id)
        if car["ci_result"] == "abandoned" or car["merged_commit_git"] is not None: fail("car_state", f"car {car_id} is {car['ci_result']} and cannot dispatch jobs", car_id=car_id)
        workdir, label, repo_ref, base_head, train_head = reg["workdir"], reg["label"], car["repo"], car["base_git_commit"], car["integrated_commit_git"]
        job_id = "job-" + canonical_sha256({"root": root_dag_id, "runner": runner_id, "car": car_id, "train_head": train_head, "attempt": attempt})[:24]
        job_digest = "sha256:" + canonical_sha256({"job_id": job_id, "repo_ref": repo_ref, "base_head": base_head, "train_head": train_head, "runner_id": runner_id, "workdir": workdir, "label": label, "attempt": attempt, "lease_epoch": lease_epoch, "attestation_sha256": attestation_sha256, "car_id": car_id})
        existing = conn.execute("SELECT * FROM runner_jobs WHERE root_dag_id=? AND job_id=?", (root_dag_id, job_id)).fetchone()
        if existing is not None and existing["job_digest"] != job_digest: fail("duplicate_job", f"job {job_id} exists with a different binding", job_id=job_id)
        if existing is not None: return {**dict(existing), "replayed": True}
        if conn.execute("SELECT COUNT(*) FROM runner_jobs WHERE root_dag_id=? AND runner_id=? AND state IN ('dispatched','running')", (root_dag_id, runner_id)).fetchone()[0] >= reg["capacity"]: fail("runner_capacity", f"runner {runner_id} is at capacity {reg['capacity']}", runner_id=runner_id)
        if conn.execute("SELECT 1 FROM runner_jobs WHERE root_dag_id=? AND runner_id=? AND workdir=? AND state IN ('dispatched','running')", (root_dag_id, runner_id, workdir)).fetchone(): fail("workdir_fenced", f"workdir {workdir!r} already has an active job", runner_id=runner_id, workdir=workdir)
        now = now_ms(conn) if at_ms is None else at_ms; intent = intents._prepare(conn, root_dag_id=root_dag_id, node_id=job_id, node_version=1, effect_domain="runner", effect_kind="dispatch_job", effect_key=job_id, request={"job_id": job_id, "car_id": car_id, "repo_ref": repo_ref, "base_head": base_head, "train_head": train_head, "runner_id": runner_id, "workdir": workdir, "label": label, "attempt": attempt, "lease_epoch": lease_epoch, "attestation_sha256": attestation_sha256, "job_digest": job_digest}, actor_did=actor_did, expected_epoch=lease_epoch, attempt_fence=attempt, receipt_event_id=f"runner_job:{job_id}:prepared")
        conn.execute("INSERT INTO runner_jobs(root_dag_id,job_id,runner_id,car_id,repo_ref,base_head,train_head,attempt,lease_epoch,attestation_sha256,job_digest,workdir,label,state,intent_id,created_at_ms,updated_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (root_dag_id, job_id, runner_id, car_id, repo_ref, base_head, train_head, attempt, lease_epoch, attestation_sha256, job_digest, workdir, label, "dispatched", intent["intent_id"], now, now))
        intents.append_receipt(conn, root_dag_id, f"runner_job:{job_id}:dispatched", {"event": "runner_job_dispatched", "job_id": job_id, "runner_id": runner_id, "car_id": car_id, "train_head": train_head, "lease_epoch": lease_epoch, "attempt": attempt}); timer_id = schedule_timer_tx(conn, root_dag_id=root_dag_id, kind="worker_retry", subject_id=job_id, subject_version=1, effect_key=job_id, due_at_ms=now + timeout_ms, payload={"job_id": job_id, "car_id": car_id, "runner_id": runner_id, "train_head": train_head}, expected_epoch=lease_epoch, attempt_fence=attempt)
        return {**dict(conn.execute("SELECT * FROM runner_jobs WHERE root_dag_id=? AND job_id=?", (root_dag_id, job_id)).fetchone()), "intent_id": intent["intent_id"], "timer_id": timer_id, "replayed": False}
def complete_job(conn, *, root_dag_id, job_id, runner_id, lease_epoch, result_sha=None, outcome="succeeded", workdir=None):
    with write_tx(conn):
        job = conn.execute("SELECT * FROM runner_jobs WHERE root_dag_id=? AND job_id=?", (root_dag_id, job_id)).fetchone()
        if job is None: fail("job_not_found", f"job {job_id} does not exist", job_id=job_id)
        if job["runner_id"] != runner_id: fail("runner_mismatch", "runner cannot complete another runner's job", job_id=job_id)
        if workdir is not None and workdir != job["workdir"]: fail("workdir_mismatch", "runner workdir does not own this job", job_id=job_id)
        if job["state"] not in ACTIVE_STATES: fail("job_not_active", f"job {job_id} is {job['state']}", job_id=job_id)
        if (reg := _get_runner(conn, root_dag_id, runner_id))["state"] != "active": fail("runner_retired", f"runner {runner_id} is not active", runner_id=runner_id)
        if lease_epoch != reg["fencing_epoch"] or lease_epoch != job["lease_epoch"]: fail("stale_epoch", f"runner {runner_id} epoch {lease_epoch} is stale (current {reg['fencing_epoch']})", runner_id=runner_id, current=reg["fencing_epoch"], got=lease_epoch)
        if outcome == "succeeded" and (not isinstance(result_sha, str) or not COMMIT_RE.match(result_sha) or result_sha != job["train_head"]): fail("result_sha_mismatch", "job result must deliver the exact train_head SHA", job_id=job_id)
        conn.execute("UPDATE runner_jobs SET state=?, result_sha=?, updated_at_ms=? WHERE root_dag_id=? AND job_id=?", (outcome, result_sha, now_ms(conn), root_dag_id, job_id)); conn.execute("UPDATE durable_timers SET state='cancelled' WHERE root_dag_id=? AND kind='worker_retry' AND subject_id=? AND state='scheduled'", (root_dag_id, job_id)); intents.append_receipt(conn, root_dag_id, f"runner_job:{job_id}:{outcome}", {"event": f"runner_job_{outcome}", "job_id": job_id, "runner_id": runner_id, "result_sha": result_sha, "lease_epoch": lease_epoch})
        return dict(conn.execute("SELECT * FROM runner_jobs WHERE root_dag_id=? AND job_id=?", (root_dag_id, job_id)).fetchone())
def cancel_job(conn, *, root_dag_id, job_id, runner_id=None, reason="cancelled", actor_did="did:key:service:rail"):
    with write_tx(conn):
        job = conn.execute("SELECT * FROM runner_jobs WHERE root_dag_id=? AND job_id=?", (root_dag_id, job_id)).fetchone()
        if job is None: fail("job_not_found", f"job {job_id} does not exist", job_id=job_id)
        if runner_id is not None and job["runner_id"] != runner_id: fail("runner_mismatch", "runner cannot cancel another runner's job", job_id=job_id)
        if job["state"] not in ACTIVE_STATES: fail("job_not_active", f"job {job_id} is {job['state']}", job_id=job_id)
        conn.execute("UPDATE runner_jobs SET state='cancelled', updated_at_ms=? WHERE root_dag_id=? AND job_id=?", (now_ms(conn), root_dag_id, job_id)); conn.execute("UPDATE durable_timers SET state='cancelled' WHERE root_dag_id=? AND kind='worker_retry' AND subject_id=? AND state='scheduled'", (root_dag_id, job_id)); req = {"job_id": job_id, "runner_id": job["runner_id"], "reason": reason}
        intent = intents._prepare(conn, root_dag_id=root_dag_id, node_id=job_id, node_version=1, effect_domain="runner", effect_kind="cancel_job", effect_key=job_id, request=req, actor_did=actor_did, expected_epoch=job["lease_epoch"], attempt_fence=job["attempt"], receipt_event_id=f"runner_job:{job_id}:cancel_prepared")
        intents.append_receipt(conn, root_dag_id, f"runner_job:{job_id}:cancelled", {"event": "runner_job_cancelled", "job_id": job_id, "runner_id": job["runner_id"], "reason": reason})
    done = intents.dispatch_intent(conn, root_dag_id, intent["intent_id"], _AckAdapter(req))
    return {"job": dict(conn.execute("SELECT * FROM runner_jobs WHERE root_dag_id=? AND job_id=?", (root_dag_id, job_id)).fetchone()), "cancel_intent_id": intent["intent_id"], "effect_status": done["effect_status"]}
