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
    released_at_ms INTEGER, sandbox_id TEXT, box_id TEXT, worker_did TEXT,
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

CREATE TABLE claim_keys (
    idempotency_key TEXT PRIMARY KEY,
    request_sha256 TEXT NOT NULL,
    result_json TEXT NOT NULL CHECK(json_valid(result_json)),
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE worker_pools (
    pool_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('capy','headless','box')),
    box_id TEXT NOT NULL,
    route TEXT,
    wake_authorized INTEGER NOT NULL DEFAULT 0 CHECK(wake_authorized IN (0,1)),
    read_only INTEGER NOT NULL DEFAULT 0 CHECK(read_only IN (0,1)),
    registered_at_ms INTEGER NOT NULL
);

CREATE TABLE checker_assignments (
    assignment_id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
    pool_id TEXT NOT NULL REFERENCES worker_pools(pool_id) ON DELETE RESTRICT,
    maker_owner TEXT NOT NULL,
    maker_did TEXT NOT NULL,
    checker_did TEXT NOT NULL UNIQUE,
    created_at_ms INTEGER NOT NULL,
    CHECK(maker_did <> checker_did)
);

CREATE TABLE verdicts (
    verdict_id TEXT PRIMARY KEY,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
    assignment_id TEXT NOT NULL REFERENCES checker_assignments(assignment_id) ON DELETE RESTRICT,
    checker_owner TEXT NOT NULL,
    checker_did TEXT NOT NULL,
    verdict TEXT NOT NULL CHECK(verdict IN ('approve','reject','abstain')),
    evidence_sha256 TEXT,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE e0_outbox_intents (
    intent_id TEXT PRIMARY KEY,
    idempotency_key TEXT NOT NULL UNIQUE,
    request_sha256 TEXT NOT NULL,
    effect_key TEXT NOT NULL,
    request_json TEXT NOT NULL CHECK(json_valid(request_json)),
    status TEXT NOT NULL CHECK(status IN ('prepared','dispatched','acknowledged','unknown','rejected','cancelled')),
    send_count INTEGER NOT NULL DEFAULT 0 CHECK(send_count >= 0),
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE e0_durable_timers (
    timer_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('lease_expiry','grace_expiry','worker_retry','car_timeout','effect_readback')),
    subject_id TEXT NOT NULL,
    due_at_ms INTEGER NOT NULL,
    payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
    expected_epoch INTEGER NOT NULL CHECK(expected_epoch >= 0),
    state TEXT NOT NULL CHECK(state IN ('scheduled','applied','cancelled','held')),
    applied_at_ms INTEGER,
    UNIQUE(kind, subject_id)
);

CREATE TABLE e0_coordination_leases (
    name TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    fencing_epoch INTEGER NOT NULL CHECK(fencing_epoch > 0),
    valid_until_ms INTEGER NOT NULL,
    version INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE owner_file_locks (
    owner_key TEXT PRIMARY KEY,
    lease_id TEXT NOT NULL REFERENCES leases(lease_id) ON DELETE RESTRICT,
    fence_token INTEGER NOT NULL CHECK(fence_token > 0),
    normalized_path TEXT NOT NULL,
    acquired_at_ms INTEGER NOT NULL
);

CREATE TABLE signer_keys (
    key_id TEXT PRIMARY KEY,
    private_key_b64 TEXT NOT NULL,
    public_key_b64 TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE receipt_ledger (
    chain_seq INTEGER PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE,
    event TEXT NOT NULL,
    subject_id TEXT,
    body_json TEXT NOT NULL CHECK(json_valid(body_json)),
    body_sha256 TEXT NOT NULL UNIQUE,
    prev_body_sha256 TEXT,
    signature TEXT NOT NULL,
    signer_key_id TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    CHECK(prev_body_sha256 IS NOT NULL OR chain_seq = 1)
);

CREATE TRIGGER immutable_receipt_update BEFORE UPDATE ON receipt_ledger BEGIN
    SELECT RAISE(ABORT, 'append-only receipt');
END;
CREATE TRIGGER immutable_receipt_delete BEFORE DELETE ON receipt_ledger BEGIN
    SELECT RAISE(ABORT, 'append-only receipt');
END;

CREATE TABLE e0_merge_cars (
    car_id TEXT PRIMARY KEY,
    base_git_commit TEXT NOT NULL,
    integrated_commit TEXT,
    gate_result TEXT NOT NULL CHECK(gate_result IN ('queued','pass','fail')),
    state TEXT NOT NULL CHECK(state IN ('built','published','rolled_back')),
    main_after TEXT,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE e0_merge_car_members (
    car_id TEXT NOT NULL REFERENCES e0_merge_cars(car_id) ON DELETE RESTRICT,
    ordinal INTEGER NOT NULL,
    pr_head TEXT NOT NULL,
    paths_json TEXT NOT NULL CHECK(json_valid(paths_json)),
    PRIMARY KEY(car_id, ordinal)
);
