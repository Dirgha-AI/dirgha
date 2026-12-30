CREATE TABLE swarm_runs (
    run_id TEXT PRIMARY KEY,
    root_dag_id TEXT NOT NULL UNIQUE,
    spec_sha256 TEXT NOT NULL,
    spec_json TEXT NOT NULL CHECK(json_valid(spec_json)),
    adapter TEXT NOT NULL CHECK(adapter IN ('local','shared-host')),
    state TEXT NOT NULL CHECK(state IN ('running','completed','failed')),
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);
CREATE TABLE swarm_nodes (
    root_dag_id TEXT NOT NULL REFERENCES swarm_runs(root_dag_id) ON DELETE CASCADE,
    node_id TEXT NOT NULL,
    run_id TEXT NOT NULL REFERENCES swarm_runs(run_id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    role TEXT NOT NULL,
    route TEXT NOT NULL,
    depends_json TEXT NOT NULL CHECK(json_valid(depends_json)),
    scope_json TEXT NOT NULL CHECK(json_valid(scope_json)),
    action_json TEXT NOT NULL CHECK(json_valid(action_json)),
    notify_json TEXT NOT NULL CHECK(json_valid(notify_json)),
    state TEXT NOT NULL CHECK(state IN ('pending','queued','leased','running','done','failed','needs_human')),
    attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts >= 0),
    max_attempts INTEGER NOT NULL CHECK(max_attempts >= 1),
    max_review_rounds INTEGER NOT NULL DEFAULT 0 CHECK(max_review_rounds >= 0),
    review_rounds INTEGER NOT NULL DEFAULT 0 CHECK(review_rounds >= 0),
    result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
    PRIMARY KEY(root_dag_id, node_id)
);
CREATE TABLE swarm_leases (
    lease_id TEXT PRIMARY KEY,
    root_dag_id TEXT NOT NULL REFERENCES swarm_runs(root_dag_id) ON DELETE CASCADE,
    node_id TEXT NOT NULL,
    worker TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    fence_token INTEGER NOT NULL UNIQUE,
    paths_json TEXT NOT NULL CHECK(json_valid(paths_json)),
    acquired_at_ms INTEGER NOT NULL,
    heartbeat_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('active','released','expired')),
    released_at_ms INTEGER,
    FOREIGN KEY(root_dag_id, node_id) REFERENCES swarm_nodes(root_dag_id, node_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX swarm_leases_one_active ON swarm_leases(root_dag_id, node_id) WHERE status = 'active';
CREATE INDEX swarm_leases_active ON swarm_leases(root_dag_id, status, expires_at_ms);
CREATE TABLE swarm_lease_paths (
    lease_id TEXT NOT NULL REFERENCES swarm_leases(lease_id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    path TEXT NOT NULL,
    PRIMARY KEY(lease_id, ordinal)
);
CREATE TABLE swarm_attempts (
    attempt_id TEXT PRIMARY KEY,
    root_dag_id TEXT NOT NULL,
    node_id TEXT NOT NULL,
    attempt_no INTEGER NOT NULL CHECK(attempt_no >= 1),
    worker TEXT NOT NULL,
    role TEXT NOT NULL,
    route TEXT,
    replica INTEGER,
    lease_id TEXT NOT NULL REFERENCES swarm_leases(lease_id) ON DELETE CASCADE,
    fence_token INTEGER NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('running','succeeded','failed','needs_human','abandoned')),
    started_at_ms INTEGER NOT NULL,
    ended_at_ms INTEGER,
    receipt_seq INTEGER,
    detail_json TEXT CHECK(detail_json IS NULL OR json_valid(detail_json)),
    UNIQUE(root_dag_id, node_id, attempt_no)
);
