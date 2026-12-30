import json, re, uuid

from . import paths, sandbox
from .db import DagError, fail, now_ms, write_tx
from .models import node_from_row

DEFAULT_TTL_S, MAX_TTL_S = 300, 3600
OWNER_KINDS = ("crew", "river", "opencode", "forge", "capy")
CLAIM_CLASSES = ("execution", "review", "merge", "forge")
WORKER_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
DEPENDENCY_STATES = {"review": ("review", "merge_car", "merged"), "merged": ("merged",)}

def owner_id(owner_kind, worker_id):
    if owner_kind not in OWNER_KINDS: fail("invalid_owner_kind", f"owner_kind must be one of {list(OWNER_KINDS)}")
    if not isinstance(worker_id, str) or not WORKER_RE.match(worker_id): fail("invalid_worker_id", "stable worker id must match ^[a-z0-9][a-z0-9._-]{0,63}$")
    return f"{owner_kind}:{worker_id}"

def claim_class_for(kind, owner_kind):
    return kind if kind in ("review", "merge") else ("forge" if kind == "ops" and owner_kind == "forge" else "execution")

def executable_ok(node):
    if node["kind"] in ("review", "merge"): return True
    execution = node["execution"]
    image = (execution or {}).get("image_sha256", "")
    return bool(execution and execution.get("argv") and len(image) == 64 and image != "0" * 64)

def dependencies_satisfied(conn, node):
    for dep in node["depends_on"]:
        row = conn.execute("SELECT state, outputs_json FROM nodes WHERE id=?", (dep["node_id"],)).fetchone()
        if row is None or row["state"] not in DEPENDENCY_STATES.get(dep["at_state"], ()): return False
        artifact = dep.get("artifact")
        if artifact is not None and json.loads(row["outputs_json"]).get(artifact) != node["inputs"].get(artifact): return False
    return True

def renew(conn, lease_id, *, fence_token, ttl_s=DEFAULT_TTL_S):
    if isinstance(ttl_s, bool) or not isinstance(ttl_s, int) or ttl_s <= 0 or ttl_s > MAX_TTL_S:
        fail("invalid_ttl", f"ttl_s must be an integer in 1..{MAX_TTL_S}", ttl_s=ttl_s)
    with write_tx(conn):
        now = now_ms(conn)
        row = conn.execute("SELECT * FROM leases WHERE lease_id=?", (lease_id,)).fetchone()
        if row is None:
            fail("lease_not_found", f"lease {lease_id} does not exist", lease_id=lease_id)
        if row["status"] != "active":
            fail("lease_not_active", f"lease {lease_id} is {row['status']}, not active", lease_id=lease_id, status=row["status"])
        if row["fence_token"] != fence_token:
            fail("stale_fence", f"lease {lease_id} is not active under fence token {fence_token}", lease_id=lease_id, fence_token=fence_token, status=row["status"])
        if row["expires_at_ms"] <= now:
            fail("lease_expired", f"lease {lease_id} expired at {row['expires_at_ms']}; reclaim before renewing", lease_id=lease_id, expires_at_ms=row["expires_at_ms"])
        expires_at_ms = now + ttl_s * 1000
        updated = conn.execute("UPDATE leases SET heartbeat_at_ms=?, ttl_s=?, expires_at_ms=? WHERE lease_id=? AND status='active' AND fence_token=?", (now, ttl_s, expires_at_ms, lease_id, fence_token))
        if updated.rowcount != 1:
            fail("stale_fence", f"lease {lease_id} changed while renewing", lease_id=lease_id, fence_token=fence_token)
        conn.execute("INSERT INTO node_events(node_id,event_type,actor,from_state,to_state,fence_token,detail_json,created_at_ms) VALUES (?,?,?,?,?,?,?,?)", (row["node_id"], "lease_renewed", row["owner"], None, None, fence_token, json.dumps({"lease_id": lease_id, "ttl_s": ttl_s}), now))
        return {"lease_id": lease_id, "node_id": row["node_id"], "fence_token": fence_token, "heartbeat_at_ms": now, "expires_at_ms": expires_at_ms, "ttl_s": ttl_s}


def sweep_expired(conn, now):
    rows = conn.execute("SELECT lease_id, node_id, fence_token FROM leases WHERE status='active' AND expires_at_ms <= ?", (now,)).fetchall()
    for row in rows:
        conn.execute("UPDATE leases SET status='expired' WHERE lease_id=? AND status='active'", (row["lease_id"],))
        conn.execute("INSERT INTO reclaim_events(lease_id,previous_status,resulting_status,reason,actor,created_at_ms) VALUES (?,?,?,?,?,?)", (row["lease_id"], "active", "expired", "expired", "system:expire", now))
        sandbox.destroy_lease_sandbox(conn, row["lease_id"], "system:expire", now, "lease_expired")
        node = conn.execute("SELECT state FROM nodes WHERE id=?", (row["node_id"],)).fetchone()
        if node is None or node["state"] not in ("leased", "running"): continue
        to_state = "queued" if node["state"] == "leased" else "failed"
        if to_state == "queued": conn.execute("UPDATE nodes SET state='queued', updated_at_ms=? WHERE id=? AND state='leased'", (now, row["node_id"]))
        else: conn.execute("UPDATE nodes SET state='failed', failure_reason='lease_lost', updated_at_ms=? WHERE id=? AND state='running'", (now, row["node_id"]))
        conn.execute("INSERT INTO node_events(node_id,event_type,actor,from_state,to_state,fence_token,detail_json,created_at_ms) VALUES (?,?,?,?,?,?,?,?)", (row["node_id"], "lease_expired", "system:expire", node["state"], to_state, row["fence_token"], json.dumps({"lease_id": row["lease_id"]}), now))
    return len(rows)

def find_path_conflict(conn, requested, now):
    active = conn.execute("SELECT l.lease_id, lp.repo_id, lp.path FROM lease_paths lp JOIN leases l ON l.lease_id = lp.lease_id WHERE l.status='active' AND l.expires_at_ms > ?", (now,)).fetchall()
    for row in active:
        for repo_id, path in requested:
            if paths.overlap(repo_id, path, row["repo_id"], row["path"]):
                return {"lease_id": row["lease_id"], "repo_id": row["repo_id"], "path": row["path"], "requested_repo_id": repo_id, "requested_path": path}
    return None

def _select_candidate(conn, owner_kind, claim_class, node_id):
    if node_id is None:
        rows = conn.execute("SELECT * FROM nodes WHERE state='queued' AND owner_kind=? ORDER BY CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END, wave, created_at_ms, id", (owner_kind,)).fetchall()
        for row in rows:
            node = node_from_row(row)
            if claim_class_for(node["kind"], owner_kind) == claim_class and dependencies_satisfied(conn, node) and executable_ok(node): return node
        fail("no_ready_node", f"no ready node for {owner_kind}/{claim_class}", owner_kind=owner_kind, claim_class=claim_class)
    row = conn.execute("SELECT * FROM nodes WHERE id=?", (node_id,)).fetchone()
    if row is None: fail("node_not_found", f"node {node_id} does not exist", node_id=node_id)
    node = node_from_row(row)
    if node["owner_kind"] != owner_kind: fail("owner_mismatch", f"node {node_id} belongs to owner_kind {node['owner_kind']}", node_id=node_id, owner_kind=node["owner_kind"])
    if claim_class_for(node["kind"], owner_kind) != claim_class: fail("claim_class_mismatch", f"node {node_id} is not claimable as {claim_class}", node_id=node_id, kind=node["kind"])
    active = conn.execute("SELECT lease_id FROM leases WHERE node_id=? AND status='active'", (node_id,)).fetchone()
    if node["state"] != "queued":
        if active is not None: fail("duplicate_lease", f"node {node_id} already has active lease {active['lease_id']}", node_id=node_id, lease_id=active["lease_id"], state=node["state"])
        fail("node_not_queued", f"node {node_id} is {node['state']}, not queued", node_id=node_id, state=node["state"])
    if not dependencies_satisfied(conn, node): fail("node_not_ready", f"node {node_id} dependencies are not satisfied", node_id=node_id)
    if not executable_ok(node): fail("not_executable", f"node {node_id} has no valid immutable execution", node_id=node_id)
    return node

def claim(conn, *, owner_kind, worker_id, claim_class="execution", node_id=None, ttl_s=DEFAULT_TTL_S, box_id=None, policy=None, preflight_id=None):
    owner = owner_id(owner_kind, worker_id)
    if claim_class not in CLAIM_CLASSES: fail("invalid_claim_class", f"claim class must be one of {list(CLAIM_CLASSES)}")
    if isinstance(ttl_s, bool) or not isinstance(ttl_s, int) or ttl_s <= 0 or ttl_s > MAX_TTL_S: fail("invalid_ttl", f"ttl_s must be an integer in 1..{MAX_TTL_S}", ttl_s=ttl_s)
    if policy is None: fail("sandbox_policy_required", "claim requires a validated sandbox policy")
    if box_id is None: fail("preflight_required", "claim requires a preflighted --box")
    policy = sandbox.validate_policy(policy)
    failure = None
    with write_tx(conn):
        now = now_ms(conn)
        sweep_expired(conn, now)
        conn.execute("SAVEPOINT claim")
        try:
            candidate = _select_candidate(conn, owner_kind, claim_class, node_id)
            sandbox.check_policy_matches_node(policy, candidate)
            preflight = sandbox.check_preflight(conn, box_id, preflight_id, now)
            conflict = find_path_conflict(conn, [(s["repo_id"], s["path"]) for s in candidate["lease_scope_paths"]], now)
            if conflict is not None: fail("path_conflict", f"requested paths overlap active lease {conflict['lease_id']}", node_id=candidate["id"], conflict=conflict)
            policy_sha = sandbox.store_policy(conn, policy)
            destroyed = sandbox.destroy_stale_sandboxes(conn, candidate["id"], now)
            row = conn.execute("UPDATE fence_counter SET next_value = next_value + 1 WHERE singleton=1 RETURNING next_value - 1").fetchone()
            if row is None or int(row[0]) <= 0: fail("fence_invalid", "fence_counter did not yield a positive fencing token")
            fence_token, lease_id, expires_at_ms = int(row[0]), "lease-" + uuid.uuid4().hex, now + ttl_s * 1000
            sandbox_id = sandbox.new_sandbox_id()
            conn.execute("INSERT INTO leases(lease_id,node_id,paths_json,owner,ttl_s,heartbeat_at_ms,status,fence_token,acquired_at_ms,expires_at_ms,sandbox_id,box_id,sandbox_policy_sha256,preflight_id,sandbox_state) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (lease_id, candidate["id"], json.dumps(candidate["lease_scope_paths"]), owner, ttl_s, now, "active", fence_token, now, expires_at_ms, sandbox_id, box_id, policy_sha, preflight["preflight_id"], "active"))
            for ordinal, scope in enumerate(candidate["lease_scope_paths"]):
                conn.execute("INSERT INTO lease_paths(lease_id,ordinal,repo_id,path,is_dir) VALUES (?,?,?,?,?)", (lease_id, ordinal, scope["repo_id"], scope["path"], 1 if scope["path"].endswith("/") else 0))
            sandbox.record_sandbox_event(conn, lease_id=lease_id, node_id=candidate["id"], box_id=box_id, sandbox_id=sandbox_id, event_type="provisioned", actor=owner, detail={"policy_sha256": policy_sha, "preflight_id": preflight["preflight_id"]}, now=now)
            updated = conn.execute("UPDATE nodes SET state='leased', updated_at_ms=? WHERE id=? AND state='queued'", (now, candidate["id"]))
            if updated.rowcount != 1: fail("claim_race", f"node {candidate['id']} was claimed concurrently")
            conn.execute("INSERT INTO node_events(node_id,event_type,actor,from_state,to_state,fence_token,detail_json,created_at_ms) VALUES (?,?,?,?,?,?,?,?)", (candidate["id"], "leased", owner, "queued", "leased", fence_token, json.dumps({"lease_id": lease_id, "ttl_s": ttl_s, "sandbox_id": sandbox_id}), now))
            result = {"lease_id": lease_id, "node_id": candidate["id"], "owner": owner, "fence_token": fence_token, "expires_at_ms": expires_at_ms, "acquired_at_ms": now, "ttl_s": ttl_s, "paths": candidate["lease_scope_paths"], "sandbox": {"sandbox_id": sandbox_id, "box_id": box_id, "sandbox_policy_sha256": policy_sha, "preflight_id": preflight["preflight_id"], "sandbox_state": "active", "destroyed_before_lease": [s for s in destroyed if s is not None]}}
            conn.execute("RELEASE claim")
        except DagError as exc:
            conn.execute("ROLLBACK TO claim")
            conn.execute("RELEASE claim")
            failure = exc
    if failure is not None: raise failure
    return result
