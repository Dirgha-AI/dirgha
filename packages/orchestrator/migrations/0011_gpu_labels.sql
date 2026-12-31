ALTER TABLE nodes ADD COLUMN labels_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(labels_json));
CREATE TABLE gpu_leases (
    lease_id TEXT PRIMARY KEY REFERENCES leases(lease_id) ON DELETE RESTRICT,
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
    box_id TEXT NOT NULL,
    gpu_type TEXT NOT NULL,
    gpu_count INTEGER NOT NULL CHECK(gpu_count > 0),
    vram_gb INTEGER,
    status TEXT NOT NULL CHECK(status IN ('active','released','expired')),
    created_at_ms INTEGER NOT NULL,
    released_at_ms INTEGER
);
CREATE UNIQUE INDEX gpu_leases_one_active_per_box ON gpu_leases(box_id) WHERE status = 'active';
CREATE INDEX gpu_leases_node ON gpu_leases(node_id, status);
