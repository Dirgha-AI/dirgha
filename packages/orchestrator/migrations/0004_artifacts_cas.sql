CREATE TABLE artifact_objects (
    sha256 TEXT PRIMARY KEY CHECK(length(sha256) = 71 AND substr(sha256, 1, 7) = 'sha256:'),
    byte_length INTEGER NOT NULL CHECK(byte_length >= 0),
    chunk_size INTEGER NOT NULL CHECK(chunk_size > 0 AND chunk_size <= 1048576),
    chunk_count INTEGER NOT NULL CHECK(chunk_count >= 0),
    content_type TEXT NOT NULL CHECK(length(content_type) > 0),
    retention_class TEXT NOT NULL CHECK(length(retention_class) > 0),
    uploader_did TEXT NOT NULL CHECK(length(uploader_did) > 0),
    created_at_ms INTEGER NOT NULL
);
CREATE TABLE artifact_chunks (
    sha256 TEXT NOT NULL REFERENCES artifact_objects(sha256) ON DELETE RESTRICT,
    ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
    chunk_sha256 TEXT NOT NULL CHECK(length(chunk_sha256) = 71),
    byte_length INTEGER NOT NULL CHECK(byte_length > 0 AND byte_length <= 1048576),
    PRIMARY KEY(sha256, ordinal)
);
CREATE INDEX artifact_chunks_lookup ON artifact_chunks(chunk_sha256);
CREATE TABLE frozen_outputs (
    node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE RESTRICT,
    name TEXT NOT NULL CHECK(length(trim(name)) > 0),
    sha256 TEXT NOT NULL REFERENCES artifact_objects(sha256) ON DELETE RESTRICT,
    frozen_at_ms INTEGER NOT NULL,
    PRIMARY KEY(node_id, name)
);
CREATE TRIGGER frozen_outputs_no_update BEFORE UPDATE ON frozen_outputs BEGIN SELECT RAISE(ABORT, 'frozen output is immutable'); END;
CREATE TRIGGER frozen_outputs_no_delete BEFORE DELETE ON frozen_outputs BEGIN SELECT RAISE(ABORT, 'frozen output is immutable'); END;
