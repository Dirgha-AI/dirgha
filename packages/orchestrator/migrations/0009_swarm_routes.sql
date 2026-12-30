CREATE TABLE swarm_routes (
    root_dag_id TEXT NOT NULL,
    route TEXT NOT NULL,
    model TEXT NOT NULL,
    provider TEXT NOT NULL,
    cost_per_1k_tokens_usd REAL NOT NULL CHECK(cost_per_1k_tokens_usd >= 0),
    max_in_flight INTEGER NOT NULL CHECK(max_in_flight >= 1),
    replicas INTEGER NOT NULL CHECK(replicas >= 1),
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY(root_dag_id, route)
);
CREATE TABLE swarm_route_slots (
    slot_id TEXT PRIMARY KEY,
    root_dag_id TEXT NOT NULL,
    route TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    replica INTEGER NOT NULL CHECK(replica >= 0),
    status TEXT NOT NULL CHECK(status IN ('active', 'released', 'expired')),
    acquired_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    released_at_ms INTEGER,
    CHECK(expires_at_ms > acquired_at_ms)
);
CREATE INDEX swarm_route_slots_status ON swarm_route_slots(root_dag_id, route, status);
