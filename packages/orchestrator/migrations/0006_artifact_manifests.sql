CREATE TABLE artifact_uploads (
    upload_id TEXT PRIMARY KEY,
    artifact_id TEXT NOT NULL,
    expected_sha256 TEXT NOT NULL,
    expected_size INTEGER NOT NULL CHECK(expected_size >= 0),
    chunk_size INTEGER NOT NULL CHECK(chunk_size > 0 AND chunk_size <= 1048576),
    content_type TEXT NOT NULL,
    retention_class TEXT NOT NULL,
    retain_until_ms INTEGER CHECK(retain_until_ms IS NULL OR retain_until_ms > 0),
    legal_hold INTEGER NOT NULL CHECK(legal_hold IN (0,1)),
    content_class TEXT NOT NULL CHECK(content_class IN ('public','private','secret')),
    uploader_did TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('uploading','complete','aborted')),
    created_at_ms INTEGER NOT NULL,
    completed_version INTEGER,
    completed_sha256 TEXT REFERENCES artifact_objects(sha256) ON DELETE RESTRICT,
    updated_at_ms INTEGER NOT NULL,
    prepared_sha256 TEXT CHECK(prepared_sha256 IS NULL OR prepared_sha256=expected_sha256),
    CHECK((status = 'complete') = (completed_version IS NOT NULL)),
    CHECK((status = 'complete') = (completed_sha256 IS NOT NULL))
);
CREATE INDEX artifact_upload_backpressure ON artifact_uploads(status,expected_size);
CREATE TABLE artifact_object_origins (
    sha256 TEXT PRIMARY KEY REFERENCES artifact_objects(sha256) ON DELETE RESTRICT,
    upload_id TEXT NOT NULL UNIQUE REFERENCES artifact_uploads(upload_id) ON DELETE RESTRICT
);
CREATE TABLE artifact_upload_cleanup (
    upload_id TEXT PRIMARY KEY REFERENCES artifact_uploads(upload_id) ON DELETE RESTRICT
);
CREATE TABLE artifact_upload_parts (
    upload_id TEXT NOT NULL REFERENCES artifact_uploads(upload_id) ON DELETE RESTRICT,
    ordinal INTEGER NOT NULL CHECK(ordinal >= 0),
    sha256 TEXT NOT NULL,
    byte_length INTEGER NOT NULL CHECK(byte_length > 0 AND byte_length <= 1048576),
    PRIMARY KEY(upload_id,ordinal)
);
CREATE TABLE artifact_versions (
    artifact_id TEXT NOT NULL,
    version INTEGER NOT NULL CHECK(version > 0),
    sha256 TEXT NOT NULL REFERENCES artifact_objects(sha256) ON DELETE RESTRICT,
    manifest_json TEXT NOT NULL CHECK(json_valid(manifest_json)),
    created_at_ms INTEGER NOT NULL,
    PRIMARY KEY(artifact_id,version)
);
CREATE TRIGGER artifact_uploads_terminal_no_update BEFORE UPDATE ON artifact_uploads
WHEN OLD.status <> 'uploading' BEGIN SELECT RAISE(ABORT, 'terminal artifact upload is immutable'); END;
CREATE TRIGGER artifact_uploads_no_delete BEFORE DELETE ON artifact_uploads BEGIN SELECT RAISE(ABORT, 'artifact upload history is retained'); END;
CREATE TRIGGER artifact_upload_parts_no_update BEFORE UPDATE ON artifact_upload_parts BEGIN SELECT RAISE(ABORT, 'upload part is immutable'); END;
CREATE TRIGGER artifact_upload_parts_no_delete BEFORE DELETE ON artifact_upload_parts BEGIN SELECT RAISE(ABORT, 'upload part history is retained'); END;
CREATE TRIGGER artifact_versions_no_update BEFORE UPDATE ON artifact_versions BEGIN SELECT RAISE(ABORT, 'artifact manifest is immutable'); END;
CREATE TRIGGER artifact_versions_no_delete BEFORE DELETE ON artifact_versions BEGIN SELECT RAISE(ABORT, 'artifact manifest is retained'); END;
CREATE TRIGGER artifact_object_origin_no_update BEFORE UPDATE ON artifact_object_origins BEGIN SELECT RAISE(ABORT, 'multipart object origin is immutable'); END;
CREATE TRIGGER artifact_object_origin_no_delete BEFORE DELETE ON artifact_object_origins BEGIN SELECT RAISE(ABORT, 'multipart object origin is retained'); END;
CREATE TRIGGER artifact_objects_no_update BEFORE UPDATE ON artifact_objects BEGIN SELECT RAISE(ABORT, 'artifact object metadata is immutable'); END;
CREATE TRIGGER artifact_objects_no_delete BEFORE DELETE ON artifact_objects BEGIN SELECT RAISE(ABORT, 'artifact object is retained'); END;
CREATE TRIGGER artifact_chunks_no_update BEFORE UPDATE ON artifact_chunks BEGIN SELECT RAISE(ABORT, 'artifact chunk manifest is immutable'); END;
CREATE TRIGGER artifact_chunks_no_delete BEFORE DELETE ON artifact_chunks BEGIN SELECT RAISE(ABORT, 'artifact chunk manifest is retained'); END;
