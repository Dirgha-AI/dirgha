import json, uuid

from . import intents, paths
from .db import fail, now_ms, write_tx
from .models import canonical_sha256

NODE_STATES = ("pending", "queued", "leased", "running", "done", "failed", "needs_human")
TERMINAL_STATES = ("done", "failed", "needs_human")
OUTCOMES = ("succeeded", "failed", "needs_human")
EMPTY_LOG_DIGEST = "sha256:" + canonical_sha256([])
_GLOB_CHARS = frozenset("*?[]{}")


def _text(value, field):
    if not isinstance(value, str) or not value: fail("validation_error", f"{field} must be a non-empty string", field=field)
    return value


def _int(value, field, minimum=None):
    if not isinstance(value, int) or isinstance(value, bool): fail("validation_error", f"{field} must be an integer", field=field)
    if minimum is not None and value < minimum: fail("validation_error", f"{field} must be >= {minimum}", field=field)
    return value


def _now(conn, at_ms):
    if at_ms is None: return now_ms(conn)
    return _int(at_ms, "at_ms", 0)


def _scope_prefix(glob):
    cut = next((i for i, ch in enumerate(glob) if ch in _GLOB_CHARS), len(glob))
    return glob[:cut].rstrip("/")


def _validate_glob(glob, node_id=None):
    bad = not isinstance(glob, str) or not glob or glob.startswith("/") or "\\" in glob or any(ord(ch) < 32 for ch in glob) or ".." in glob.split("/")
    if bad:
        details = {"field": "scope", "glob": glob if isinstance(glob, str) else None}
        if node_id is not None: details["node_id"] = node_id
        fail("validation_error", "scope globs must be relative and free of '..', backslash and control characters", **details)
    return glob


def _lease_paths(scope):
    if not isinstance(scope, list): fail("validation_error", "node scope must be a list of globs", field="scope")
    out = []
    for glob in scope:
        _validate_glob(glob)
        prefix = _scope_prefix(glob)
        if prefix not in out: out.append(prefix)
    return out


def _overlap(a, b):
    return True if a == "" or b == "" else paths.overlap("swarm", a, "swarm", b)


def _conflict(conn, root_dag_id, now, lease_paths):
    rows = conn.execute("SELECT lp.lease_id, lp.path FROM swarm_lease_paths lp JOIN swarm_leases l ON l.lease_id = lp.lease_id WHERE l.root_dag_id=? AND l.status='active' AND l.expires_at_ms > ? ORDER BY l.lease_id, lp.ordinal", (root_dag_id, now)).fetchall()
    for row in rows:
        for path in lease_paths:
            if _overlap(path, row["path"]): return {"lease_id": row["lease_id"], "path": row["path"], "requested_path": path}
    return None


def _run(conn, root_dag_id):
    row = conn.execute("SELECT * FROM swarm_runs WHERE root_dag_id=?", (root_dag_id,)).fetchone()
    if row is None: fail("run_not_found", f"no swarm run exists for {root_dag_id}", root_dag_id=root_dag_id)
    return row


def _node(conn, root_dag_id, node_id):
    return conn.execute("SELECT * FROM swarm_nodes WHERE root_dag_id=? AND node_id=?", (root_dag_id, node_id)).fetchone()


def _next_fence(conn):
    return conn.execute("UPDATE fence_counter SET next_value = next_value + 1 WHERE singleton=1 RETURNING next_value - 1").fetchone()[0]


def _fence(value):
    return _int(value, "fence_token", 0)


def _active_lease(conn, root_dag_id, lease_id, fence_token, now):
    row = conn.execute("SELECT * FROM swarm_leases WHERE lease_id=? AND root_dag_id=?", (lease_id, root_dag_id)).fetchone()
    if row is None or row["status"] != "active" or row["fence_token"] != fence_token or row["expires_at_ms"] <= now:
        fail("stale_fence", f"lease {lease_id} is not active under fence {fence_token}", lease_id=lease_id, fence_token=fence_token)
    return row


def _lease_dict(conn, row):
    lease_paths = [r[0] for r in conn.execute("SELECT path FROM swarm_lease_paths WHERE lease_id=? ORDER BY ordinal", (row["lease_id"],))]
    return {"lease_id": row["lease_id"], "node_id": row["node_id"], "worker": row["worker"], "attempt_id": row["attempt_id"], "fence_token": row["fence_token"], "paths": lease_paths, "status": row["status"], "acquired_at_ms": row["acquired_at_ms"], "heartbeat_at_ms": row["heartbeat_at_ms"], "expires_at_ms": row["expires_at_ms"], "released_at_ms": row["released_at_ms"]}


def _normalise_nodes(nodes):
    if not isinstance(nodes, list) or not nodes: fail("validation_error", "spec.nodes must be a non-empty list", field="nodes")
    specs, seen = [], set()
    for raw in nodes:
        if not isinstance(raw, dict): fail("validation_error", "each node must be an object", field="nodes")
        node_id = _text(raw.get("id"), "node.id")
        if node_id in seen: fail("validation_error", f"duplicate node id {node_id}", node_id=node_id)
        seen.add(node_id)
        depends = raw.get("depends_on") or []
        if not isinstance(depends, list) or any(not isinstance(d, str) for d in depends): fail("validation_error", "depends_on must be a list of node ids", node_id=node_id)
        scope = raw.get("scope")
        if not isinstance(scope, list) or not scope: fail("validation_error", "scope must be a non-empty glob list", node_id=node_id)
        for glob in scope: _validate_glob(glob, node_id)
        action, notify = raw.get("action"), raw.get("notify")
        if action is not None and not isinstance(action, dict): fail("validation_error", "action must be an object or null", node_id=node_id)
        if notify is not None and not isinstance(notify, dict): fail("validation_error", "notify must be an object or null", node_id=node_id)
        stop = raw.get("stop_rules") or {}
        if not isinstance(stop, dict): fail("validation_error", "stop_rules must be an object", node_id=node_id)
        max_attempts = _int(stop.get("max_attempts", 3), "max_attempts", 1)
        max_review_rounds = _int(stop.get("max_review_rounds", 2), "max_review_rounds", 0)
        route = raw.get("route")
        if route is not None: _text(route, "node.route")
        specs.append({"id": node_id, "title": raw.get("title") or node_id, "role": _text(raw.get("role"), "node.role"), "route": route or "", "depends_on": list(depends), "scope": list(scope), "action": action, "notify": notify, "max_attempts": max_attempts, "max_review_rounds": max_review_rounds})
    for spec in specs:
        missing = [d for d in spec["depends_on"] if d not in seen]
        if missing: fail("validation_error", "depends_on references unknown nodes", node_id=spec["id"], missing=missing)
    return specs


def create_run(conn, spec, *, adapter="shared-host", at_ms=None):
    if not isinstance(spec, dict): fail("validation_error", "spec must be an object", field="spec")
    if adapter not in ("local", "shared-host"): fail("validation_error", "adapter must be local or shared-host", field="adapter")
    root = _text(spec.get("root_dag_id") or spec.get("id"), "root_dag_id")
    specs = _normalise_nodes(spec.get("nodes"))
    with write_tx(conn):
        now = _now(conn, at_ms)
        if conn.execute("SELECT 1 FROM swarm_runs WHERE root_dag_id=?", (root,)).fetchone() is not None:
            fail("run_exists", f"a swarm run already exists for {root}", root_dag_id=root)
        run_id = "run-" + uuid.uuid4().hex[:16]
        digest = "sha256:" + canonical_sha256(spec)
        conn.execute("INSERT INTO swarm_runs(run_id, root_dag_id, spec_sha256, spec_json, adapter, state, created_at_ms, updated_at_ms) VALUES (?,?,?,?,?,?,?,?)", (run_id, root, digest, json.dumps(spec, sort_keys=True), adapter, "running", now, now))
        for node in specs:
            conn.execute("INSERT INTO swarm_nodes(root_dag_id, node_id, run_id, title, role, route, depends_json, scope_json, action_json, notify_json, state, attempts, max_attempts, max_review_rounds, review_rounds, result_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (root, node["id"], run_id, node["title"], node["role"], node["route"], json.dumps(node["depends_on"]), json.dumps(node["scope"]), json.dumps(node["action"], sort_keys=True), json.dumps(node["notify"], sort_keys=True), "pending", 0, node["max_attempts"], node["max_review_rounds"], 0, None))
        return {"run_id": run_id, "root_dag_id": root, "spec_sha256": digest, "adapter": adapter, "state": "running", "created_at_ms": now, "node_count": len(specs)}


def claim_node(conn, root_dag_id, *, worker, ttl_s=30, node_id=None, at_ms=None):
    _text(worker, "worker")
    _int(ttl_s, "ttl_s", 1)
    if node_id is not None: _text(node_id, "node_id")
    with write_tx(conn):
        now = _now(conn, at_ms)
        _run(conn, root_dag_id)
        _reap(conn, root_dag_id, now)
        states = {r["node_id"]: r["state"] for r in conn.execute("SELECT node_id, state FROM swarm_nodes WHERE root_dag_id=?", (root_dag_id,))}
        if node_id is not None:
            candidate = _node(conn, root_dag_id, node_id)
            if candidate is None: fail("node_not_found", f"node {node_id} does not exist", node_id=node_id)
            if candidate["state"] not in ("pending", "queued"): fail("node_not_queued", f"node {node_id} is {candidate['state']}", node_id=node_id, state=candidate["state"])
            deps = json.loads(candidate["depends_json"])
            if any(states.get(dep) != "done" for dep in deps): fail("node_not_ready", f"node {node_id} dependencies are not done", node_id=node_id, depends_on=deps)
            lease_paths = _lease_paths(json.loads(candidate["scope_json"]))
            conflict = _conflict(conn, root_dag_id, now, lease_paths)
            if conflict is not None: fail("path_conflict", f"node {node_id} scope overlaps active lease {conflict['lease_id']}", node_id=node_id, **conflict)
        else:
            candidate = None
            for row in conn.execute("SELECT * FROM swarm_nodes WHERE root_dag_id=? AND state IN ('pending','queued') ORDER BY node_id", (root_dag_id,)).fetchall():
                deps = json.loads(row["depends_json"])
                if any(states.get(dep) != "done" for dep in deps): continue
                candidate_paths = _lease_paths(json.loads(row["scope_json"]))
                if _conflict(conn, root_dag_id, now, candidate_paths) is not None: continue
                candidate, lease_paths = row, candidate_paths
                break
            if candidate is None: return None
        lease_id = "lease-" + uuid.uuid4().hex[:16]
        attempt_id = "att-" + uuid.uuid4().hex[:16]
        attempt_no = candidate["attempts"] + 1
        fence = _next_fence(conn)
        expires = now + ttl_s * 1000
        conn.execute("INSERT INTO swarm_leases(lease_id, root_dag_id, node_id, worker, attempt_id, fence_token, paths_json, acquired_at_ms, heartbeat_at_ms, expires_at_ms, status, released_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", (lease_id, root_dag_id, candidate["node_id"], worker, attempt_id, fence, json.dumps(lease_paths), now, now, expires, "active", None))
        for ordinal, path in enumerate(lease_paths):
            conn.execute("INSERT INTO swarm_lease_paths(lease_id, ordinal, path) VALUES (?,?,?)", (lease_id, ordinal, path))
        conn.execute("UPDATE swarm_nodes SET state='leased', attempts=? WHERE root_dag_id=? AND node_id=?", (attempt_no, root_dag_id, candidate["node_id"]))
        conn.execute("INSERT INTO swarm_attempts(attempt_id, root_dag_id, node_id, attempt_no, worker, role, route, replica, lease_id, fence_token, state, started_at_ms, ended_at_ms, receipt_seq, detail_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (attempt_id, root_dag_id, candidate["node_id"], attempt_no, worker, candidate["role"], candidate["route"], None, lease_id, fence, "running", now, None, None, None))
        receipt = intents.append_receipt(conn, root_dag_id, f"lease:{lease_id}", {"event": "swarm_node_leased", "node_id": candidate["node_id"], "lease_id": lease_id, "attempt_id": attempt_id, "worker": worker, "fence_token": fence, "attempt_no": attempt_no})
        return {"lease_id": lease_id, "node_id": candidate["node_id"], "attempt_id": attempt_id, "attempt_no": attempt_no, "worker": worker, "fence_token": fence, "ttl_s": ttl_s, "expires_at_ms": expires, "paths": lease_paths, "receipt_seq": receipt["seq"], "node": {"id": candidate["node_id"], "title": candidate["title"], "role": candidate["role"], "route": candidate["route"], "scope": json.loads(candidate["scope_json"]), "action": json.loads(candidate["action_json"]), "notify": json.loads(candidate["notify_json"]), "depends_on": json.loads(candidate["depends_json"]), "stop_rules": {"max_attempts": candidate["max_attempts"], "max_review_rounds": candidate["max_review_rounds"]}}}


def renew_lease(conn, root_dag_id, lease_id, *, fence_token, ttl_s=30, at_ms=None):
    _fence(fence_token)
    _int(ttl_s, "ttl_s", 1)
    with write_tx(conn):
        now = _now(conn, at_ms)
        _active_lease(conn, root_dag_id, lease_id, fence_token, now)
        conn.execute("UPDATE swarm_leases SET heartbeat_at_ms=?, expires_at_ms=? WHERE lease_id=? AND status='active' AND fence_token=?", (now, now + ttl_s * 1000, lease_id, fence_token))
        renewed = _lease_dict(conn, conn.execute("SELECT * FROM swarm_leases WHERE lease_id=?", (lease_id,)).fetchone())
        renewed["ttl_s"] = ttl_s
        return renewed


def release_lease(conn, root_dag_id, lease_id, *, fence_token, node_state=None, at_ms=None):
    _fence(fence_token)
    if node_state is not None and node_state not in NODE_STATES: fail("validation_error", "node_state must be a valid node state", field="node_state")
    with write_tx(conn):
        now = _now(conn, at_ms)
        lease = _active_lease(conn, root_dag_id, lease_id, fence_token, now)
        conn.execute("UPDATE swarm_leases SET status='released', released_at_ms=? WHERE lease_id=?", (now, lease_id))
        conn.execute("UPDATE swarm_attempts SET state='abandoned', ended_at_ms=? WHERE attempt_id=?", (now, lease["attempt_id"]))
        node = _node(conn, root_dag_id, lease["node_id"])
        target = node_state if node_state is not None else ("queued" if node["state"] in ("leased", "running") else node["state"])
        conn.execute("UPDATE swarm_nodes SET state=? WHERE root_dag_id=? AND node_id=?", (target, root_dag_id, node["node_id"]))
        conn.execute("UPDATE swarm_runs SET updated_at_ms=? WHERE root_dag_id=?", (now, root_dag_id))
        receipt = intents.append_receipt(conn, root_dag_id, f"lease:{lease_id}:released", {"event": "swarm_lease_released", "lease_id": lease_id, "node_id": lease["node_id"], "attempt_id": lease["attempt_id"], "worker": lease["worker"]})
        return {"lease_id": lease_id, "node_id": lease["node_id"], "attempt_id": lease["attempt_id"], "node_state": target, "status": "released", "released_at_ms": now, "receipt_seq": receipt["seq"]}


def complete_node(conn, root_dag_id, lease_id, *, fence_token, outcome, edits=None, gate=None, message_digest=None, detail=None, at_ms=None, receipt_event_id=None, receipt_body=None):
    if outcome not in OUTCOMES: fail("validation_error", "outcome must be succeeded, failed or needs_human", field="outcome")
    _fence(fence_token)
    if edits is not None and not isinstance(edits, list): fail("validation_error", "edits must be a list", field="edits")
    if gate is not None and not isinstance(gate, dict): fail("validation_error", "gate must be an object or null", field="gate")
    if message_digest is not None and not isinstance(message_digest, dict): fail("validation_error", "message_digest must be an object or null", field="message_digest")
    if detail is not None and not isinstance(detail, dict): fail("validation_error", "detail must be an object or null", field="detail")
    if receipt_body is not None and not isinstance(receipt_body, dict): fail("validation_error", "receipt_body must be an object or null", field="receipt_body")
    with write_tx(conn):
        now = _now(conn, at_ms)
        lease = _active_lease(conn, root_dag_id, lease_id, fence_token, now)
        node = _node(conn, root_dag_id, lease["node_id"])
        attempt = conn.execute("SELECT * FROM swarm_attempts WHERE attempt_id=?", (lease["attempt_id"],)).fetchone()
        conn.execute("UPDATE swarm_leases SET status='released', released_at_ms=? WHERE lease_id=?", (now, lease_id))
        if outcome == "succeeded": node_state = "done"
        elif outcome == "needs_human": node_state = "needs_human"
        else: node_state = "queued" if node["attempts"] < node["max_attempts"] else "failed"
        detail_json = None if detail is None else json.dumps(detail, sort_keys=True)
        conn.execute("UPDATE swarm_nodes SET state=?, result_json=COALESCE(?, result_json) WHERE root_dag_id=? AND node_id=?", (node_state, detail_json, root_dag_id, node["node_id"]))
        digest = message_digest or {}
        body = receipt_body if receipt_body is not None else {"event": "swarm_attempt_completed", "node_id": node["node_id"], "attempt_id": lease["attempt_id"], "role": node["role"], "worker": lease["worker"], "route": node["route"], "replica": attempt["replica"], "outcome": outcome, "edits": edits or [], "gate": gate, "message_count": digest.get("message_count", 0), "message_seq": digest.get("last_seq", 0), "message_log_digest": digest.get("digest") or EMPTY_LOG_DIGEST, "detail": detail}
        event_id = receipt_event_id or f"attempt:{lease['attempt_id']}:completed"
        receipt = intents.append_receipt(conn, root_dag_id, event_id, body)
        conn.execute("UPDATE swarm_attempts SET state=?, ended_at_ms=?, receipt_seq=?, detail_json=? WHERE attempt_id=?", (outcome, now, receipt["seq"], detail_json, lease["attempt_id"]))
        conn.execute("UPDATE swarm_runs SET updated_at_ms=? WHERE root_dag_id=?", (now, root_dag_id))
        return {"lease_id": lease_id, "node_id": node["node_id"], "attempt_id": lease["attempt_id"], "attempt_no": attempt["attempt_no"], "outcome": outcome, "attempt_state": outcome, "node_state": node_state, "attempts": node["attempts"], "max_attempts": node["max_attempts"], "retry": node_state == "queued", "receipt_seq": receipt["seq"], "receipt_event_id": event_id, "body_sha256": receipt["body_sha256"]}


def _reap(conn, root_dag_id, now):
    reaped, reassigned, orphans = [], [], []
    rows = conn.execute("SELECT * FROM swarm_leases WHERE root_dag_id=? AND status='active' AND expires_at_ms <= ? ORDER BY lease_id", (root_dag_id, now)).fetchall()
    for lease in rows:
        conn.execute("UPDATE swarm_leases SET status='expired', released_at_ms=? WHERE lease_id=?", (now, lease["lease_id"]))
        attempt = conn.execute("SELECT * FROM swarm_attempts WHERE attempt_id=?", (lease["attempt_id"],)).fetchone()
        conn.execute("UPDATE swarm_attempts SET state='abandoned', ended_at_ms=? WHERE attempt_id=?", (now, lease["attempt_id"]))
        intents.append_receipt(conn, root_dag_id, f"lease:{lease['lease_id']}:expired", {"event": "swarm_lease_expired", "lease_id": lease["lease_id"], "node_id": lease["node_id"], "attempt_id": lease["attempt_id"], "worker": lease["worker"]})
        node = _node(conn, root_dag_id, lease["node_id"])
        outcome = None
        if node is not None and node["state"] in ("leased", "running"):
            if node["attempts"] < node["max_attempts"]:
                conn.execute("UPDATE swarm_nodes SET state='queued' WHERE root_dag_id=? AND node_id=?", (root_dag_id, node["node_id"]))
                reassigned.append(node["node_id"]); outcome = "queued"
            else:
                conn.execute("UPDATE swarm_nodes SET state='failed', result_json=? WHERE root_dag_id=? AND node_id=?", (json.dumps({"failure_reason": "orphaned"}), root_dag_id, node["node_id"]))
                orphans.append(node["node_id"]); outcome = "failed"
        reaped.append({"lease_id": lease["lease_id"], "node_id": lease["node_id"], "attempt_id": lease["attempt_id"], "attempt_no": attempt["attempt_no"] if attempt else None, "worker": lease["worker"], "node_state": outcome})
    if reaped: conn.execute("UPDATE swarm_runs SET updated_at_ms=? WHERE root_dag_id=?", (now, root_dag_id))
    return {"reaped": reaped, "reassigned": reassigned, "orphans": orphans}


def reap_expired(conn, root_dag_id, *, at_ms=None):
    with write_tx(conn):
        now = _now(conn, at_ms)
        _run(conn, root_dag_id)
        return _reap(conn, root_dag_id, now)


def run_status(conn, root_dag_id, *, at_ms=None):
    run = _run(conn, root_dag_id)
    now = _now(conn, at_ms)
    counts = {state: 0 for state in NODE_STATES}
    for row in conn.execute("SELECT state, COUNT(*) AS n FROM swarm_nodes WHERE root_dag_id=? GROUP BY state", (root_dag_id,)):
        counts[row["state"]] = row["n"]
    counts["total"] = sum(counts[state] for state in NODE_STATES)
    active = [{"lease_id": row["lease_id"], "node_id": row["node_id"], "worker": row["worker"], "expires_at_ms": row["expires_at_ms"]} for row in conn.execute("SELECT lease_id, node_id, worker, expires_at_ms FROM swarm_leases WHERE root_dag_id=? AND status='active' AND expires_at_ms > ? ORDER BY lease_id", (root_dag_id, now))]
    receipt_count = conn.execute("SELECT COUNT(*) FROM receipt_log WHERE root_dag_id=?", (root_dag_id,)).fetchone()[0]
    return {"run_id": run["run_id"], "root_dag_id": root_dag_id, "state": run["state"], "nodes": counts, "active_leases": active, "receipt_count": receipt_count}


def run_complete(conn, root_dag_id):
    _run(conn, root_dag_id)
    states = [row["state"] for row in conn.execute("SELECT state FROM swarm_nodes WHERE root_dag_id=?", (root_dag_id,))]
    return all(state in TERMINAL_STATES for state in states)
