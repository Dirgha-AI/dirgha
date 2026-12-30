CREATE TABLE swarm_gate_decisions (
    decision_id TEXT PRIMARY KEY,
    root_dag_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    role TEXT NOT NULL,
    path TEXT NOT NULL,
    decision TEXT NOT NULL CHECK(decision IN ('allow','deny')),
    reason TEXT NOT NULL,
    bytes INTEGER NOT NULL CHECK(bytes >= 0),
    content_sha256 TEXT,
    worker TEXT,
    at_ms INTEGER NOT NULL
);
CREATE INDEX swarm_gate_decisions_root ON swarm_gate_decisions(root_dag_id, at_ms);
CREATE INDEX swarm_gate_decisions_node ON swarm_gate_decisions(root_dag_id, node_id);

CREATE TABLE swarm_checks (
    check_id TEXT PRIMARY KEY,
    root_dag_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    check_type TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK(verdict IN ('pass','fail')),
    detail_json TEXT NOT NULL CHECK(json_valid(detail_json)),
    at_ms INTEGER NOT NULL
);
CREATE INDEX swarm_checks_root ON swarm_checks(root_dag_id, check_type);
