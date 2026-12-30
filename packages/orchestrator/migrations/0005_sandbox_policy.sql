CREATE TABLE sandbox_policies (
    policy_sha256 TEXT PRIMARY KEY CHECK(length(policy_sha256) = 64),
    policy_json TEXT NOT NULL CHECK(json_valid(policy_json)),
    image_sha256 TEXT NOT NULL CHECK(length(image_sha256) = 64 AND image_sha256 <> '0000000000000000000000000000000000000000000000000000000000000000'),
    rootfs_read_only INTEGER NOT NULL CHECK(rootfs_read_only = 1),
    egress TEXT NOT NULL CHECK(egress = 'deny'),
    created_at_ms INTEGER NOT NULL
);
CREATE TABLE host_preflights (
    preflight_id TEXT PRIMARY KEY,
    box_id TEXT NOT NULL,
    filesystem TEXT NOT NULL,
    free_bytes INTEGER NOT NULL CHECK(free_bytes >= 0),
    required_free_bytes INTEGER NOT NULL CHECK(required_free_bytes >= 10737418240),
    participating INTEGER NOT NULL CHECK(participating IN (0, 1)),
    source TEXT NOT NULL CHECK(source IN ('statvfs', 'fixture')),
    measured_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    CHECK(expires_at_ms > measured_at_ms),
    CHECK(participating = (free_bytes >= required_free_bytes))
);
CREATE INDEX host_preflights_box ON host_preflights(box_id, expires_at_ms);
ALTER TABLE leases ADD COLUMN sandbox_policy_sha256 TEXT REFERENCES sandbox_policies(policy_sha256);
ALTER TABLE leases ADD COLUMN preflight_id TEXT REFERENCES host_preflights(preflight_id);
ALTER TABLE leases ADD COLUMN sandbox_state TEXT NOT NULL DEFAULT 'unprovisioned' CHECK(sandbox_state IN ('unprovisioned','active','destroyed'));
CREATE TABLE sandbox_events (
    event_seq INTEGER PRIMARY KEY AUTOINCREMENT,
    sandbox_id TEXT NOT NULL,
    lease_id TEXT NOT NULL REFERENCES leases(lease_id) ON DELETE RESTRICT,
    node_id TEXT NOT NULL,
    box_id TEXT NOT NULL,
    event_type TEXT NOT NULL CHECK(event_type IN ('provisioned','destroyed')),
    actor TEXT NOT NULL,
    detail_json TEXT NOT NULL CHECK(json_valid(detail_json)),
    created_at_ms INTEGER NOT NULL
);
CREATE INDEX sandbox_events_lease ON sandbox_events(lease_id, event_seq);
