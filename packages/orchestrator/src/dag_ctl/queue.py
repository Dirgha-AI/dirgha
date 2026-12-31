import json, uuid
from . import intents, leases, sandbox
from .db import fail, now_ms, write_tx
from .models import node_from_row
QUEUE_NAMES = ("maker", "checker", "fixture")
PG_CLAIM_SQL = """
WITH candidate AS (SELECT org_id, tenant_id, repo_id, root_dag_id, priority, queue_name, node_id, node_version, admission_epoch, claimed_lease_id FROM queue_entries WHERE org_id = :org_id AND tenant_id = :tenant_id AND repo_id = :repo_id AND root_dag_id = :root_dag_id AND queue_name = :queue_name AND status = 'available' AND ready_at_ms <= :now ORDER BY CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END, CASE wave WHEN 'A' THEN 0 WHEN 'B' THEN 1 ELSE 2 END, fifo_seq, node_id FOR UPDATE SKIP LOCKED LIMIT 1),
locked_queue AS (UPDATE queue_entries q SET status = 'inflight', claimed_lease_id = :lease_id, admission_epoch = q.admission_epoch + 1 FROM candidate c WHERE q.org_id = c.org_id AND q.tenant_id = c.tenant_id AND q.repo_id = c.repo_id AND q.root_dag_id = c.root_dag_id AND q.priority = c.priority AND q.queue_name = c.queue_name AND q.node_id = c.node_id AND q.node_version = c.node_version AND q.status = 'available' AND q.admission_epoch = c.admission_epoch AND q.claimed_lease_id IS NOT DISTINCT FROM c.claimed_lease_id RETURNING q.*),
node_update AS (UPDATE dag_nodes n SET state = 'leased', version = n.version + 1, updated_at_ms = :now FROM locked_queue lq WHERE n.org_id = lq.org_id AND n.tenant_id = lq.tenant_id AND n.repo_id = lq.repo_id AND n.root_dag_id = lq.root_dag_id AND n.id = lq.node_id AND n.version = lq.node_version AND n.state = 'queued' RETURNING n.id)
SELECT lq.* FROM locked_queue lq JOIN node_update nu ON nu.id = lq.node_id
"""
def ensure_root(conn, root_dag_id, *, max_active=6, token_budget=1000000):
    if not isinstance(root_dag_id, str) or not root_dag_id: fail("validation_error", "root_dag_id must be a non-empty string")
    if isinstance(max_active, bool) or not isinstance(max_active, int) or max_active < 1: fail("invalid_root_limit", "max_active must be a positive integer", max_active=max_active)
    if isinstance(token_budget, bool) or not isinstance(token_budget, int) or token_budget < 0: fail("invalid_root_budget", "token_budget must be a non-negative integer", token_budget=token_budget)
    row = conn.execute("SELECT * FROM task_roots WHERE root_dag_id=?", (root_dag_id,)).fetchone()
    if row is None:
        conn.execute("INSERT INTO task_roots(root_dag_id,max_active,token_budget,token_reserved,created_at_ms) VALUES (?,?,?,0,?)", (root_dag_id, max_active, token_budget, now_ms(conn)))
        row = conn.execute("SELECT * FROM task_roots WHERE root_dag_id=?", (root_dag_id,)).fetchone()
    return dict(row)
def set_hold(conn, root_dag_id, reason):
    with write_tx(conn):
        ensure_root(conn, root_dag_id); conn.execute("UPDATE task_roots SET hold_reason=? WHERE root_dag_id=?", (reason, root_dag_id))
        intents.append_receipt(conn, root_dag_id, f"root:{root_dag_id}:hold:{reason or 'cleared'}", {"event": "root_hold_changed", "hold_reason": reason})
        return dict(conn.execute("SELECT * FROM task_roots WHERE root_dag_id=?", (root_dag_id,)).fetchone())
def _allowed_queues(kind): return ("checker",) if kind == "review" else ("maker", "fixture") if kind in ("research", "ops") else ("maker",)
def enqueue(conn, *, root_dag_id, node_id, queue_name, node_version=1, budget_reserve=0, ready_at_ms=None):
    if queue_name not in QUEUE_NAMES: fail("invalid_queue", f"queue_name must be one of {list(QUEUE_NAMES)}", queue_name=queue_name)
    if isinstance(node_version, bool) or not isinstance(node_version, int) or node_version < 1: fail("validation_error", "node_version must be a positive integer")
    if isinstance(budget_reserve, bool) or not isinstance(budget_reserve, int) or budget_reserve < 0: fail("validation_error", "budget_reserve must be non-negative")
    with write_tx(conn):
        ensure_root(conn, root_dag_id)
        node = conn.execute("SELECT * FROM nodes WHERE id=?", (node_id,)).fetchone()
        if node is None: fail("node_not_found", f"node {node_id} does not exist", node_id=node_id)
        if node["state"] != "queued": fail("node_not_queued", f"node {node_id} is {node['state']}, not queued", node_id=node_id)
        if queue_name not in _allowed_queues(node["kind"]): fail("queue_kind_mismatch", f"node kind {node['kind']} cannot enter the {queue_name} queue", node_id=node_id, queue_name=queue_name)
        if conn.execute("SELECT 1 FROM queue_entries WHERE root_dag_id=? AND node_id=? AND node_version=? AND status IN ('available','inflight')", (root_dag_id, node_id, node_version)).fetchone(): fail("duplicate_queue_entry", f"node {node_id} v{node_version} is already queued", node_id=node_id, queue_name=queue_name)
        fifo = conn.execute("SELECT COALESCE(MAX(fifo_seq), 0) + 1 FROM queue_entries WHERE root_dag_id=?", (root_dag_id,)).fetchone()[0]
        ready = now_ms(conn) if ready_at_ms is None else ready_at_ms
        if isinstance(ready, bool) or not isinstance(ready, int) or ready < 0: fail("validation_error", "ready_at_ms must be non-negative")
        conn.execute("INSERT INTO queue_entries(root_dag_id,node_id,node_version,queue_name,priority,wave,fifo_seq,ready_at_ms,status,admission_epoch,budget_reserve,card_sha256) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)", (root_dag_id, node_id, node_version, queue_name, node["priority"], node["wave"], fifo, ready, "available", 0, budget_reserve, node["spec_sha256"]))
        return dict(conn.execute("SELECT * FROM queue_entries WHERE root_dag_id=? AND queue_name=? AND node_id=? AND node_version=?", (root_dag_id, queue_name, node_id, node_version)).fetchone())
def claim_next(conn, *, root_dag_id, queue_name, owner_kind, worker_id, ttl_s=leases.DEFAULT_TTL_S, at_ms=None):
    if queue_name not in QUEUE_NAMES: fail("invalid_queue", f"queue_name must be one of {list(QUEUE_NAMES)}", queue_name=queue_name)
    owner = leases.owner_id(owner_kind, worker_id)
    if isinstance(ttl_s, bool) or not isinstance(ttl_s, int) or ttl_s <= 0 or ttl_s > leases.MAX_TTL_S: fail("invalid_ttl", f"ttl_s must be an integer in 1..{leases.MAX_TTL_S}", ttl_s=ttl_s)
    with write_tx(conn):
        root = ensure_root(conn, root_dag_id); now = now_ms(conn) if at_ms is None else at_ms
        if root["hold_reason"] is not None: fail("root_held", f"root {root_dag_id} is held: {root['hold_reason']}", root_dag_id=root_dag_id, hold_reason=root["hold_reason"])
        leases.sweep_expired(conn, now)
        for stale in conn.execute("SELECT q.*, n.state AS node_state FROM queue_entries q JOIN nodes n ON n.id=q.node_id LEFT JOIN leases l ON l.lease_id=q.claimed_lease_id WHERE q.root_dag_id=? AND q.status='inflight' AND (l.status IS NULL OR l.status<>'active')", (root_dag_id,)).fetchall():
            conn.execute("UPDATE queue_entries SET status=?, claimed_lease_id=NULL WHERE root_dag_id=? AND queue_name=? AND node_id=? AND node_version=?", ("available" if stale["node_state"] == "queued" else "held", root_dag_id, stale["queue_name"], stale["node_id"], stale["node_version"]))
            conn.execute("UPDATE task_roots SET token_reserved = MAX(0, token_reserved - ?) WHERE root_dag_id=?", (stale["budget_reserve"], root_dag_id))
        root = dict(conn.execute("SELECT * FROM task_roots WHERE root_dag_id=?", (root_dag_id,)).fetchone())
        active = conn.execute("SELECT COUNT(*) FROM queue_entries WHERE root_dag_id=? AND status='inflight'", (root_dag_id,)).fetchone()[0]
        if active >= root["max_active"]: fail("wip_limit", f"root {root_dag_id} already has {active} active executions (max {root['max_active']})", active=active, max_active=root["max_active"])
        rows = conn.execute("SELECT q.* FROM queue_entries q JOIN nodes n ON n.id=q.node_id WHERE q.root_dag_id=? AND q.queue_name=? AND q.status='available' AND q.ready_at_ms<=? AND n.owner_kind=? ORDER BY CASE q.priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END, CASE q.wave WHEN 'A' THEN 0 WHEN 'B' THEN 1 ELSE 2 END, q.fifo_seq, q.node_id", (root_dag_id, queue_name, now, owner_kind)).fetchall()
        candidate, conflict = None, None
        for row in rows:
            node = node_from_row(conn.execute("SELECT * FROM nodes WHERE id=?", (row["node_id"],)).fetchone())
            if node["state"] != "queued" or not leases.dependencies_satisfied(conn, node) or not leases.executable_ok(node): continue
            conflict = leases.find_path_conflict(conn, [(s["repo_id"], s["path"]) for s in node["lease_scope_paths"]], now)
            if conflict is not None: continue
            if root["token_reserved"] + row["budget_reserve"] > root["token_budget"]: fail("blocked_budget", f"root {root_dag_id} budget cannot reserve {row['budget_reserve']}", root_dag_id=root_dag_id, reserved=root["token_reserved"], requested=row["budget_reserve"], budget=root["token_budget"])
            candidate = (row, node); break
        if candidate is None:
            if conflict is not None: fail("path_conflict", f"available entries conflict with active lease {conflict['lease_id']}", conflict=conflict)
            fail("no_ready_entry", f"no ready {queue_name} entry for {owner_kind}", root_dag_id=root_dag_id, queue_name=queue_name)
        row, node = candidate
        token = conn.execute("UPDATE fence_counter SET next_value = next_value + 1 WHERE singleton=1 RETURNING next_value - 1").fetchone()
        if token is None or int(token[0]) <= 0: fail("fence_invalid", "fence_counter did not yield a positive fencing token")
        fence_token, lease_id, expires_at_ms = int(token[0]), "lease-" + uuid.uuid4().hex, now + ttl_s * 1000
        epoch = row["admission_epoch"] + 1
        updated = conn.execute("UPDATE queue_entries SET status='inflight', claimed_lease_id=?, admission_epoch=? WHERE root_dag_id=? AND queue_name=? AND node_id=? AND node_version=? AND status='available' AND admission_epoch=? AND claimed_lease_id IS ?", (lease_id, epoch, root_dag_id, queue_name, row["node_id"], row["node_version"], row["admission_epoch"], row["claimed_lease_id"]))
        if updated.rowcount != 1: fail("claim_race", f"queue entry {row['node_id']} was claimed concurrently")
        node_updated = conn.execute("UPDATE nodes SET state='leased', updated_at_ms=? WHERE id=? AND state='queued'", (now, row["node_id"]))
        if node_updated.rowcount != 1: fail("claim_race", f"node {row['node_id']} was claimed concurrently")
        conn.execute("INSERT INTO leases(lease_id,node_id,paths_json,owner,ttl_s,heartbeat_at_ms,status,fence_token,acquired_at_ms,expires_at_ms) VALUES (?,?,?,?,?,?,?,?,?,?)", (lease_id, row["node_id"], json.dumps(node["lease_scope_paths"]), owner, ttl_s, now, "active", fence_token, now, expires_at_ms))
        for ordinal, scope in enumerate(node["lease_scope_paths"]): conn.execute("INSERT INTO lease_paths(lease_id,ordinal,repo_id,path,is_dir) VALUES (?,?,?,?,?)", (lease_id, ordinal, scope["repo_id"], scope["path"], 1 if scope["path"].endswith("/") else 0))
        conn.execute("UPDATE task_roots SET token_reserved = token_reserved + ? WHERE root_dag_id=?", (row["budget_reserve"], root_dag_id))
        conn.execute("INSERT INTO node_events(node_id,event_type,actor,from_state,to_state,fence_token,detail_json,created_at_ms) VALUES (?,?,?,?,?,?,?,?)", (row["node_id"], "leased", owner, "queued", "leased", fence_token, json.dumps({"lease_id": lease_id, "queue_name": queue_name, "admission_epoch": epoch}), now))
        receipt = intents.append_receipt(conn, root_dag_id, f"claim:{lease_id}", {"event": "queue_claimed", "node_id": row["node_id"], "queue_name": queue_name, "lease_id": lease_id, "fence_token": fence_token, "admission_epoch": epoch})
        conn.execute("UPDATE queue_entries SET receipt_seq=? WHERE root_dag_id=? AND queue_name=? AND node_id=? AND node_version=?", (receipt["seq"], root_dag_id, queue_name, row["node_id"], row["node_version"]))
        return {"lease_id": lease_id, "node_id": row["node_id"], "queue_name": queue_name, "owner": owner, "fence_token": fence_token, "admission_epoch": epoch, "expires_at_ms": expires_at_ms, "acquired_at_ms": now, "ttl_s": ttl_s, "paths": node["lease_scope_paths"], "receipt_seq": receipt["seq"]}
def release_claim(conn, lease_id, *, fence_token, node_state="review", actor="system:release"):
    with write_tx(conn):
        row = conn.execute("SELECT * FROM leases WHERE lease_id=?", (lease_id,)).fetchone()
        if row is None: fail("lease_not_found", f"lease {lease_id} does not exist", lease_id=lease_id)
        if row["status"] != "active" or row["fence_token"] != fence_token: fail("stale_fence", f"lease {lease_id} is not active under fence token {fence_token}", lease_id=lease_id, fence_token=fence_token, status=row["status"])
        now = now_ms(conn)
        conn.execute("UPDATE leases SET status='released', released_at_ms=? WHERE lease_id=? AND status='active' AND fence_token=?", (now, lease_id, fence_token))
        conn.execute("UPDATE gpu_leases SET status='released', released_at_ms=? WHERE lease_id=? AND status='active'", (now, lease_id))
        destroyed = sandbox.destroy_lease_sandbox(conn, lease_id, actor, now, "lease_released")
        entry = conn.execute("SELECT * FROM queue_entries WHERE claimed_lease_id=?", (lease_id,)).fetchone()
        if entry is not None:
            conn.execute("UPDATE queue_entries SET status='complete' WHERE claimed_lease_id=? AND status='inflight'", (lease_id,))
            conn.execute("UPDATE task_roots SET token_reserved = MAX(0, token_reserved - ?) WHERE root_dag_id=?", (entry["budget_reserve"], entry["root_dag_id"]))
        conn.execute("UPDATE nodes SET state=?, updated_at_ms=? WHERE id=? AND state='leased'", (node_state, now, row["node_id"]))
        conn.execute("INSERT INTO node_events(node_id,event_type,actor,from_state,to_state,fence_token,detail_json,created_at_ms) VALUES (?,?,?,?,?,?,?,?)", (row["node_id"], "lease_released", actor, "leased", node_state, fence_token, json.dumps({"lease_id": lease_id}), now))
        return {"lease_id": lease_id, "node_id": row["node_id"], "node_state": node_state, "released_at_ms": now, "sandbox_destroyed": destroyed}
