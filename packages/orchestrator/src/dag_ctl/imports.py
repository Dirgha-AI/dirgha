import json

from .db import LOCAL_ACTOR, fail, now_ms, write_tx
from .models import NODE_ID_RE, NODE_SCHEMA, canonical_sha256, node_from_row, validate_node_doc

def add_edge(conn, node_id, dep):
    if dep.node_id == node_id: fail("cycle_detected", f"node {node_id} cannot depend on itself", node_id=node_id)
    if not NODE_ID_RE.match(dep.node_id): fail("validation_error", f"invalid dependency node id {dep.node_id!r}", node_id=dep.node_id)
    if conn.execute("SELECT 1 FROM nodes WHERE id=?", (dep.node_id,)).fetchone() is None: fail("unknown_dependency", f"dependency {dep.node_id} does not exist", node_id=dep.node_id)
    if conn.execute("SELECT 1 FROM edges WHERE node_id=? AND depends_on=? AND at_state=?", (node_id, dep.node_id, dep.at_state)).fetchone(): fail("validation_error", f"duplicate dependency edge {dep.node_id}@{dep.at_state}", node_id=node_id)
    reached = conn.execute("WITH RECURSIVE reach(id) AS (SELECT ? UNION SELECT e.depends_on FROM edges e JOIN reach r ON e.node_id = r.id) SELECT 1 FROM reach WHERE id = ? LIMIT 1", (dep.node_id, node_id)).fetchone()
    if reached is not None: fail("cycle_detected", f"dependency {dep.node_id} reaches {node_id}", node_id=node_id, depends_on=dep.node_id)
    conn.execute("INSERT INTO edges(node_id, depends_on, at_state, artifact) VALUES (?,?,?,?)", (node_id, dep.node_id, dep.at_state, dep.artifact))

def import_node(conn, doc, *, strict=True):
    if not isinstance(doc, dict): fail("validation_error", "node document must be a JSON object", path="$")
    spec = validate_node_doc(doc, strict=strict)
    digest = canonical_sha256(doc)
    with write_tx(conn):
        now = now_ms(conn)
        if conn.execute("SELECT 1 FROM nodes WHERE id=?", (spec.id,)).fetchone(): fail("duplicate_node", f"node {spec.id} already exists", node_id=spec.id)
        doc_out = spec.to_doc()
        conn.execute(
            "INSERT INTO nodes(id,title,kind,inputs_json,outputs_json,depends_json,lease_scope_paths_json,owner_kind,priority,wave,state,execution_json,expected_outputs_json,spec_sha256,created_at_ms,updated_at_ms,labels_json) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (spec.id, spec.title, spec.kind, json.dumps(spec.inputs), "{}", json.dumps(doc_out["depends_on"]), json.dumps(doc_out["lease_scope_paths"]), spec.owner_kind, spec.priority, spec.wave, "queued", None if doc_out["execution"] is None else json.dumps(doc_out["execution"]), json.dumps(list(spec.expected_outputs)), digest, now, now, json.dumps(spec.labels)),
        )
        for dep in spec.depends_on:
            if dep.artifact is not None:
                producer = conn.execute("SELECT outputs_json FROM nodes WHERE id=?", (dep.node_id,)).fetchone()
                outputs = json.loads(producer["outputs_json"]) if producer is not None else {}
                if dep.artifact in outputs and outputs[dep.artifact] != spec.inputs[dep.artifact]:
                    fail("artifact_mismatch", f"dependency {dep.node_id} output {dep.artifact} digest does not match the consumer input", node_id=spec.id, depends_on=dep.node_id, artifact=dep.artifact)
            add_edge(conn, spec.id, dep)
        rows = conn.execute("SELECT depends_on, at_state, artifact FROM edges WHERE node_id=? ORDER BY depends_on, at_state, COALESCE(artifact, '')", (spec.id,)).fetchall()
        persisted = [(r["depends_on"], r["at_state"], r["artifact"]) for r in rows]
        expected = sorted([(d.node_id, d.at_state, d.artifact) for d in spec.depends_on], key=lambda t: (t[0], t[1], t[2] or ""))
        if persisted != expected: fail("edge_mismatch", "persisted dependency edges do not match the node document", node_id=spec.id)
        conn.execute("INSERT INTO node_events(node_id,event_type,actor,from_state,to_state,fence_token,evidence_sha256,detail_json,created_at_ms) VALUES (?,?,?,?,?,?,?,?,?)", (spec.id, "imported", LOCAL_ACTOR, None, "queued", None, None, json.dumps({"spec_sha256": digest}), now))
    return {"node": doc_out, "spec_sha256": digest}

def list_nodes(conn, *, state=None, priority=None, wave=None):
    enums = {key: NODE_SCHEMA["properties"][key]["enum"] for key in ("state", "priority", "wave")}
    clauses, params = [], []
    for column, value in (("state", state), ("priority", priority), ("wave", wave)):
        if value is not None:
            if value not in enums[column]: fail("validation_error", f"invalid {column} filter {value!r}", allowed=enums[column])
            clauses.append(f"{column}=?")
            params.append(value)
    where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
    rows = conn.execute(f"SELECT * FROM nodes{where} ORDER BY CASE priority WHEN 'P0' THEN 0 WHEN 'P1' THEN 1 WHEN 'P2' THEN 2 ELSE 3 END, wave, created_at_ms, id", params).fetchall()
    return [node_from_row(r) for r in rows]

def show_node(conn, node_id):
    row = conn.execute("SELECT * FROM nodes WHERE id=?", (node_id,)).fetchone()
    if row is None: fail("node_not_found", f"node {node_id} does not exist", node_id=node_id)
    lease = conn.execute("SELECT lease_id, owner, status, ttl_s, acquired_at_ms, expires_at_ms FROM leases WHERE node_id=? AND status='active'", (node_id,)).fetchone()
    events = conn.execute("SELECT event_type, actor, from_state, to_state, created_at_ms FROM node_events WHERE node_id=? ORDER BY event_seq", (node_id,)).fetchall()
    return {"node": node_from_row(row), "spec_sha256": row["spec_sha256"], "created_at_ms": row["created_at_ms"], "updated_at_ms": row["updated_at_ms"], "failure_reason": row["failure_reason"], "active_lease": None if lease is None else dict(lease), "events": [dict(e) for e in events]}

def fail_node(conn, node_id, *, reason="host_unreachable", actor="fleet:dispatch"):
    """Move a still-queued node to the terminal failed state (no lease, no claim)."""
    if not isinstance(reason, str) or not reason.strip():
        fail("validation_error", "reason must be a non-empty string")
    with write_tx(conn):
        row = conn.execute("SELECT state FROM nodes WHERE id=?", (node_id,)).fetchone()
        if row is None: fail("node_not_found", f"node {node_id} does not exist", node_id=node_id)
        if row["state"] != "queued": fail("node_not_queued", f"node {node_id} is {row['state']}, not queued", node_id=node_id, state=row["state"])
        now = now_ms(conn)
        conn.execute("UPDATE nodes SET state='failed', failure_reason=?, updated_at_ms=? WHERE id=? AND state='queued'", (reason, now, node_id))
        conn.execute("INSERT INTO node_events(node_id,event_type,actor,from_state,to_state,fence_token,detail_json,created_at_ms) VALUES (?,?,?,?,?,?,?,?)", (node_id, "failed", actor, "queued", "failed", None, json.dumps({"reason": reason}), now))
        return {"node_id": node_id, "state": "failed", "reason": reason}
