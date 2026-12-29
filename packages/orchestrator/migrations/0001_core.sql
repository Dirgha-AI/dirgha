CREATE TABLE schema_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO schema_meta(key, value) VALUES ('schema_version', '1');
CREATE TABLE nodes (
    id TEXT PRIMARY KEY, title TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('build','review','merge','research','ops')),
    inputs_json TEXT NOT NULL CHECK(json_valid(inputs_json)),
    outputs_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(outputs_json)),
    depends_json TEXT NOT NULL CHECK(json_valid(depends_json)),
    lease_scope_paths_json TEXT NOT NULL CHECK(json_valid(lease_scope_paths_json)),
    owner_kind TEXT NOT NULL CHECK(owner_kind IN ('crew','river','opencode','forge','capy')),
    priority TEXT NOT NULL CHECK(priority IN ('P0','P1','P2','P3')), wave TEXT NOT NULL CHECK(wave IN ('A','B','C')),
    state TEXT NOT NULL CHECK(state IN ('queued','leased','running','review','merge_car','merged','failed','parked')),
    execution_json TEXT CHECK(execution_json IS NULL OR json_valid(execution_json)),
    expected_outputs_json TEXT NOT NULL CHECK(json_valid(expected_outputs_json)),
    maker_id TEXT, head_sha TEXT, failure_reason TEXT,
    spec_sha256 TEXT NOT NULL CHECK(length(spec_sha256) = 64),
    created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL
);
CREATE TABLE edges (
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT, depends_on TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
    at_state TEXT NOT NULL CHECK(at_state IN ('review','merged')), artifact TEXT,
    PRIMARY KEY(node_id, depends_on, at_state), CHECK(node_id <> depends_on)
);
CREATE INDEX edges_reverse ON edges(depends_on, node_id);
CREATE TABLE node_events (
    event_seq INTEGER PRIMARY KEY AUTOINCREMENT, node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
    event_type TEXT NOT NULL, actor TEXT NOT NULL, from_state TEXT, to_state TEXT, fence_token INTEGER, evidence_sha256 TEXT,
    detail_json TEXT NOT NULL CHECK(json_valid(detail_json)), created_at_ms INTEGER NOT NULL
);
CREATE TABLE fence_counter (singleton INTEGER PRIMARY KEY CHECK(singleton = 1), next_value INTEGER NOT NULL CHECK(next_value > 0));
INSERT INTO fence_counter(singleton, next_value) VALUES (1, 1);
CREATE TABLE leases (
    lease_id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
    paths_json TEXT NOT NULL CHECK(json_valid(paths_json)), owner TEXT NOT NULL, ttl_s INTEGER NOT NULL CHECK(ttl_s > 0),
    heartbeat_at_ms INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','released','expired','revoked')),
    fence_token INTEGER NOT NULL UNIQUE CHECK(fence_token > 0), acquired_at_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL,
    released_at_ms INTEGER, sandbox_id TEXT, box_id TEXT,
    CHECK(heartbeat_at_ms >= acquired_at_ms), CHECK(expires_at_ms > heartbeat_at_ms),
    CHECK(released_at_ms IS NULL OR released_at_ms >= acquired_at_ms)
);
CREATE UNIQUE INDEX leases_one_active_per_node ON leases(node_id) WHERE status = 'active';
CREATE INDEX leases_expiry ON leases(status, expires_at_ms);
CREATE INDEX leases_owner ON leases(owner, status);
CREATE TABLE lease_paths (
    lease_id TEXT NOT NULL REFERENCES leases(lease_id) ON DELETE RESTRICT, ordinal INTEGER NOT NULL,
    repo_id TEXT NOT NULL, path TEXT NOT NULL, is_dir INTEGER NOT NULL CHECK(is_dir IN (0,1)),
    PRIMARY KEY(lease_id, ordinal), UNIQUE(lease_id, repo_id, path)
);
CREATE INDEX lease_paths_lookup ON lease_paths(repo_id, path, lease_id);
CREATE TABLE reclaim_events (
    reclaim_seq INTEGER PRIMARY KEY AUTOINCREMENT, lease_id TEXT NOT NULL REFERENCES leases(lease_id) ON DELETE RESTRICT,
    previous_status TEXT NOT NULL, resulting_status TEXT NOT NULL, reason TEXT NOT NULL, actor TEXT NOT NULL, created_at_ms INTEGER NOT NULL
);
