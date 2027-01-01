import hashlib
import io
import json
import sqlite3
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from dag_ctl import artifact_store, cas, db
from dag_ctl.db import DagError


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


@pytest.fixture()
def state(tmp_path):
    path = tmp_path / "state"
    assert db.migrate(path)["schema_version"] >= 6
    return path


@pytest.fixture()
def conn(state):
    connection = db.open_db(state)
    yield connection
    connection.close()


def start(conn, state, data, artifact="run/output", **kwargs):
    kwargs.setdefault("chunk_size", 8)
    return artifact_store.start_upload(
        conn, state, artifact_id=artifact, expected_sha256=digest(data),
        expected_size=len(data), **kwargs,
    )


def expect(code, fn, *args, **kwargs):
    with pytest.raises(DagError) as exc:
        fn(*args, **kwargs)
    assert exc.value.code == code, (exc.value.code, exc.value.message)
    return exc.value


class Disconnect:
    def __init__(self, prefix):
        self.prefix, self.sent = prefix, False

    def read(self, size):
        if self.sent:
            raise OSError("fixture disconnect")
        self.sent = True
        return self.prefix


def test_interrupted_upload_resumes_but_never_publishes_a_whole(state, conn):
    data = b"0123456789abcdef"
    upload = start(conn, state, data)
    uid = upload["upload_id"]
    expect("stream_error", artifact_store.upload_part, conn, state, uid, 0,
           Disconnect(b"0123"), digest(b"01234567"))
    assert artifact_store.resume_upload(conn, uid)["parts"] == []
    expect("artifact_not_found", artifact_store.get_manifest, conn, "run/output")

    assert artifact_store.upload_part(conn, state, uid, 0, io.BytesIO(data[:8]), digest(data[:8]))["resumed"] is False
    conn.close()
    conn = db.open_db(state)
    resumed = artifact_store.resume_upload(conn, uid)
    assert resumed["received_bytes"] == 8 and resumed["parts"][0]["ordinal"] == 0
    expect("upload_incomplete", artifact_store.complete_upload, conn, state, uid)
    expect("artifact_not_found", artifact_store.get_manifest, conn, "run/output")
    artifact_store.upload_part(conn, state, uid, 1, io.BytesIO(data[8:]), digest(data[8:]))
    manifest = artifact_store.complete_upload(conn, state, uid)
    assert manifest["version"] == 1 and manifest["sha256"] == digest(data)
    assert b"".join(cas.iter_artifact(conn, state, manifest["sha256"])) == data
    assert artifact_store.complete_upload(conn, state, uid) == manifest
    conn.close()


def test_part_validation_and_durable_backpressure(state, conn):
    data = b"01234567"
    first = start(conn, state, data, max_active_uploads=1)
    expect("artifact_backpressure", start, conn, state, data, artifact="other", max_active_uploads=1)
    expect("artifact_backpressure", start, conn, state, b"x" * 9,
           artifact="other", max_active_uploads=2, max_pending_bytes=8)
    expect("invalid_part", artifact_store.upload_part, conn, state,
           first["upload_id"], 1, io.BytesIO(data), digest(data))
    expect("digest_mismatch", artifact_store.upload_part, conn, state,
           first["upload_id"], 0, io.BytesIO(data), digest(b"wrong"))
    expect("truncated_content", artifact_store.upload_part, conn, state,
           first["upload_id"], 0, io.BytesIO(b"short"), digest(b"short"))
    expect("content_size_mismatch", artifact_store.upload_part, conn, state,
           first["upload_id"], 0, io.BytesIO(data + b"extra"), digest(data + b"extra"))
    expect("artifact_not_found", artifact_store.get_manifest, conn, "run/output")
    artifact_store.abort_upload(conn, first["upload_id"], state)
    assert not (state / "cas" / "multipart" / first["upload_id"]).exists()
    assert start(conn, state, data, artifact="other", max_active_uploads=1)["artifact_id"] == "other"
    abandoned = conn.execute("SELECT upload_id FROM artifact_uploads WHERE status='uploading'").fetchone()[0]
    artifact_store.upload_part(conn, state, abandoned, 0, io.BytesIO(data), digest(data))
    assert artifact_store._part_path(state, abandoned, 0).is_file()
    conn.execute("UPDATE artifact_uploads SET updated_at_ms=0 WHERE upload_id=?", (abandoned,))
    conn.commit()
    assert artifact_store.reap_uploads(conn, state, idle_before_ms=1)["abandoned"] == [abandoned]
    assert not artifact_store._spool_path(state, abandoned).exists()
    assert artifact_store.resume_upload(conn, abandoned)["status"] == "aborted"
    expect("artifact_not_found", artifact_store.get_manifest, conn, "other")
    fresh = start(conn, state, data, artifact="fresh", max_active_uploads=1, max_pending_bytes=8)
    assert artifact_store.reap_uploads(conn, state, idle_before_ms=0)["abandoned"] == []
    assert artifact_store.resume_upload(conn, fresh["upload_id"])["status"] == "uploading"


def test_failed_final_readback_is_resumable_and_provider_dedup_is_verified(state, conn, monkeypatch):
    data = b"readback-verification"
    upload = start(conn, state, data)
    for ordinal in range(3):
        part = data[ordinal * 8:(ordinal + 1) * 8]
        artifact_store.upload_part(conn, state, upload["upload_id"], ordinal, io.BytesIO(part), digest(part))
    real_verify = cas.verify_artifact

    def interrupted(*args):
        raise DagError("artifact_missing", "fixture read-back interruption")

    monkeypatch.setattr(cas, "verify_artifact", interrupted)
    expect("artifact_missing", artifact_store.complete_upload, conn, state, upload["upload_id"])
    expect("artifact_not_found", artifact_store.get_manifest, conn, "run/output")
    assert artifact_store.resume_upload(conn, upload["upload_id"])["status"] == "uploading"
    monkeypatch.setattr(cas, "verify_artifact", real_verify)
    manifest = artifact_store.complete_upload(conn, state, upload["upload_id"])
    observed = artifact_store.observe_provider(conn, state, "run/output", manifest["version"], {
        "state": "deduplicated", "sha256": digest(data), "byte_length": len(data),
    })
    assert observed["verified"] is True and observed["deduplicated"] is True
    expect("provider_observation_mismatch", artifact_store.observe_provider, conn, state,
           "run/output", 1, {"state": "available", "sha256": digest(b"other"), "byte_length": len(data)})
    expect("provider_unknown", artifact_store.observe_provider, conn, state,
           "run/output", 1, {"state": "unknown", "sha256": digest(data), "byte_length": len(data)})


def test_versions_retention_schema_and_immutability(state, conn):
    for index, data in enumerate((b"version-one", b"version-two"), 1):
        upload = start(conn, state, data, retention_class="mission-evidence",
                       legal_hold=True, retain_until_ms=2_000_000_000_000)
        part_count = (len(data) + 7) // 8
        for ordinal in range(part_count):
            part = data[ordinal * 8:(ordinal + 1) * 8]
            artifact_store.upload_part(conn, state, upload["upload_id"], ordinal, io.BytesIO(part), digest(part))
        assert artifact_store.complete_upload(conn, state, upload["upload_id"])["version"] == index
    latest = artifact_store.get_manifest(conn, "run/output")
    assert latest["version"] == 2 and latest["retention"] == {
        "class": "mission-evidence", "retain_until_ms": 2_000_000_000_000, "legal_hold": True,
    }
    schema = json.loads((ROOT / "schemas/artifact-manifest-v1.schema.json").read_text())
    Draft202012Validator(schema).validate(latest)
    assert artifact_store.get_manifest(conn, "run/output", 1)["sha256"] == digest(b"version-one")
    assert [m["version"] for m in artifact_store.list_versions(conn, "run/output")] == [1, 2]
    for statement in (
        "UPDATE artifact_versions SET manifest_json='{}'",
        "DELETE FROM artifact_versions",
        "UPDATE artifact_objects SET retention_class='temporary'",
    ):
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(statement)


def test_export_is_metadata_only_and_secret_content_never_leaks(state, conn, tmp_path):
    secret = b"private fixture payload"
    upload = start(conn, state, secret, content_class="secret")
    for ordinal, offset in enumerate(range(0, len(secret), 8)):
        part = secret[offset:offset + 8]
        artifact_store.upload_part(conn, state, upload["upload_id"], ordinal, io.BytesIO(part), digest(part))
    artifact_store.complete_upload(conn, state, upload["upload_id"])
    internal = artifact_store.export_metadata(conn, "run/output")
    assert internal["content_export"] == "suppressed" and "chunks" not in internal and "uploader_did" not in internal
    assert secret.decode() not in json.dumps(internal)
    expect("export_suppressed", artifact_store.export_metadata, conn, "run/output", public=True)
    denied = tmp_path / "denied.bin"
    expect("export_denied", artifact_store.export_content, conn, state, "run/output", denied, approved=True)
    expect("export_denied", artifact_store.read_verified_page, conn, state, "run/output", approved=True)
    assert not denied.exists()

    public = b"public fixture"
    upload = start(conn, state, public, artifact="run/public", content_class="public")
    for ordinal, offset in enumerate(range(0, len(public), 8)):
        part = public[offset:offset + 8]
        artifact_store.upload_part(conn, state, upload["upload_id"], ordinal, io.BytesIO(part), digest(part))
    artifact_store.complete_upload(conn, state, upload["upload_id"])
    assert artifact_store.export_metadata(conn, "run/public", public=True)["content_export"] == "suppressed"
    expect("export_denied", artifact_store.export_content, conn, state, "run/public", denied)
    expect("export_denied", artifact_store.read_verified_page, conn, state, "run/public")
    assert not denied.exists()
    assert artifact_store.read_verified_page(conn, state, "run/public", approved=True) == public
    assert artifact_store.export_content(conn, state, "run/public", denied, approved=True)["byte_length"] == len(public)
    assert denied.read_bytes() == public


def test_part_retransmission_repairs_lost_files_and_complete_reclaims_spool(state, conn, monkeypatch):
    data = b"0123456789abcdef"
    import stat
    synced = []
    file_fsyncs = []
    real_sync = cas._sync_directory
    real_fsync = cas.os.fsync
    def sync(path):
        synced.append(Path(path))
        return real_sync(path)
    def fsync(fd):
        if stat.S_ISREG(cas.os.fstat(fd).st_mode):
            file_fsyncs.append(fd)
        return real_fsync(fd)
    monkeypatch.setattr(cas, "_sync_directory", sync)
    monkeypatch.setattr(cas.os, "fsync", fsync)
    uid = start(conn, state, data)["upload_id"]
    part = data[:8]
    path = artifact_store._part_path(state, uid, 0)
    artifact_store.upload_part(conn, state, uid, 0, io.BytesIO(part), digest(part))
    assert path.parent in synced and path.parent.parent in synced
    assert synced.index(path.parent.parent) < synced.index(path.parent)
    assert file_fsyncs
    path.unlink()
    artifact_store.upload_part(conn, state, uid, 0, io.BytesIO(part), digest(part))
    path.write_bytes(b"corrupt!")
    artifact_store.upload_part(conn, state, uid, 0, io.BytesIO(part), digest(part))
    assert path.read_bytes() == part
    artifact_store.upload_part(conn, state, uid, 1, io.BytesIO(data[8:]), digest(data[8:]))
    assert artifact_store.complete_upload(conn, state, uid)["sha256"] == digest(data)
    assert not path.parent.exists()
    assert list((state / "cas" / "chunks").glob("*/*"))
    assert artifact_store.complete_upload(conn, state, uid)["version"] == 1
    expect("upload_not_active", artifact_store.upload_part, conn, state, uid, 0, io.BytesIO(part), digest(part))


def test_bounded_metadata_retention_dedup_and_manifest_semantics(state, conn):
    expect("manifest_too_large", start, conn, state, b"x" * (artifact_store.MAX_MANIFEST_PARTS + 1), chunk_size=1)
    assert conn.execute("SELECT COUNT(*) FROM artifact_uploads").fetchone()[0] == 0
    for artifact, hold in (("run/first", False), ("run/second", True)):
        upload = start(conn, state, b"identical", artifact=artifact, legal_hold=hold)
        for ordinal, offset in enumerate((0, 8)):
            part = b"identical"[offset:offset + 8]
            artifact_store.upload_part(conn, state, upload["upload_id"], ordinal, io.BytesIO(part), digest(part))
        if hold:
            expect("retention_conflict", artifact_store.complete_upload, conn, state, upload["upload_id"])
            expect("artifact_not_found", artifact_store.get_manifest, conn, artifact)
            artifact_store.abort_upload(conn, upload["upload_id"], state)
        else:
            assert artifact_store.complete_upload(conn, state, upload["upload_id"])["sha256"] == digest(b"identical")
    body = {"schema": "dirgha.artifact-manifest/v1", "artifact_id": "run/output", "version": 1,
            "sha256": digest(b"x"), "byte_length": 1, "chunk_size": 1,
            "chunks": [{"ordinal": 1, "sha256": digest(b"x"), "byte_length": 1}],
            "content_type": "application/octet-stream", "content_class": "private", "uploader_did": "local",
            "retention": {"class": "mission-evidence", "retain_until_ms": None, "legal_hold": False},
            "created_at_ms": 0}
    Draft202012Validator(artifact_store.MANIFEST_SCHEMA).validate(body)
    for change in ({"chunks": []}, {"byte_length": 2}):
        bad = body | change
        expect("manifest_invalid", artifact_store._manifest_semantics, bad)
    expect("manifest_invalid", artifact_store._manifest_semantics, body)


def test_completion_retry_and_unowned_import_fail_closed(state, conn):
    data = b"durable-completion-retry"
    uid = start(conn, state, data, content_class="secret", legal_hold=True)["upload_id"]
    for ordinal, offset in enumerate(range(0, len(data), 8)):
        part = data[offset:offset + 8]
        artifact_store.upload_part(conn, state, uid, ordinal, io.BytesIO(part), digest(part))
    with artifact_store._locked(conn, state, uid):
        first = artifact_store._complete_upload_locked(conn, state, uid)
        # Retry after publication commit but before spool reclamation.
        assert artifact_store._complete_upload_locked(conn, state, uid) == first
    assert artifact_store.complete_upload(conn, state, uid) == first
    assert conn.execute("SELECT COUNT(*) FROM artifact_versions").fetchone()[0] == 1

    imported = state.parent / "imported"
    assert db.migrate(imported)["schema_version"] >= 6
    other = db.open_db(imported)
    try:
        cas.put_stream(other, imported, io.BytesIO(data), expected_sha256=digest(data),
                       expected_size=len(data), chunk_size=8)
        pending = start(other, imported, data, content_class="public")
        for offset in range(0, len(data), 8):
            part = data[offset:offset + 8]
            artifact_store.upload_part(other, imported, pending["upload_id"], offset // 8,
                                       io.BytesIO(part), digest(part))
        expect("retention_conflict", artifact_store.complete_upload, other, imported, pending["upload_id"])
        expect("artifact_not_found", artifact_store.get_manifest, other, "run/output")
    finally:
        other.close()


@pytest.mark.parametrize("classes", [("private", "private"), ("private", "secret")])
def test_concurrent_publication_has_one_consistent_policy(state, conn, monkeypatch, classes):
    data = b"two-upload-race"
    uploaded = []
    for content_class in classes:
        upload = start(conn, state, data, artifact=f"run/{content_class}", content_class=content_class)
        for offset in range(0, len(data), 8):
            part = data[offset:offset + 8]
            artifact_store.upload_part(conn, state, upload["upload_id"], offset // 8,
                                       io.BytesIO(part), digest(part))
        uploaded.append(upload["upload_id"])
    barrier = threading.Barrier(len(uploaded))
    real_verify = cas.verify_artifact
    def rendezvous(*args):
        barrier.wait(timeout=60)
        return real_verify(*args)
    monkeypatch.setattr(cas, "verify_artifact", rendezvous)
    def complete(uid):
        connection = db.open_db(state)
        try:
            try:
                return artifact_store.complete_upload(connection, state, uid)["content_class"]
            except DagError as error:
                return error.code
        finally:
            connection.close()
    with ThreadPoolExecutor(max_workers=len(uploaded)) as pool:
        results = list(pool.map(complete, uploaded))
    if len(set(classes)) == 1:
        assert results == [classes[0], classes[0]]
        assert len(artifact_store.list_versions(conn, "run/private")) == 2
    else:
        assert results.count("retention_conflict") == 1
        winner = next(result for result in results if result in classes)
        assert artifact_store.get_manifest(conn, f"run/{winner}")["content_class"] == winner
        loser = next(content_class for content_class in classes if content_class != winner)
        expect("artifact_not_found", artifact_store.get_manifest, conn, f"run/{loser}")
    assert conn.execute("SELECT COUNT(*) FROM artifact_objects").fetchone()[0] == 1


def test_cleanup_failure_cannot_duplicate_a_committed_version(state, conn, monkeypatch):
    data = b"cleanup-after-durable-publication"
    uid = start(conn, state, data)["upload_id"]
    for offset in range(0, len(data), 8):
        part = data[offset:offset + 8]
        artifact_store.upload_part(conn, state, uid, offset // 8, io.BytesIO(part), digest(part))
    monkeypatch.setattr(artifact_store, "_reap_terminal",
                        lambda *args, **kwargs: (_ for _ in ()).throw(OSError("persistent cleanup failure")))
    first = artifact_store.complete_upload(conn, state, uid)
    assert artifact_store.complete_upload(conn, state, uid) == first
    assert len(artifact_store.list_versions(conn, "run/output")) == 1
    monkeypatch.undo()
    assert artifact_store.complete_upload(conn, state, uid) == first
    assert not artifact_store._spool_path(state, uid).exists()


def test_raw_import_cannot_interleave_initial_claim(state, conn, monkeypatch):
    data = b"raw-import-before-claim"
    uid = start(conn, state, data, content_class="public")["upload_id"]
    for offset in range(0, len(data), 8):
        part = data[offset:offset + 8]
        artifact_store.upload_part(conn, state, uid, offset // 8, io.BytesIO(part), digest(part))
    original = artifact_store.write_tx
    first = True
    @contextmanager
    def interleave_import(tx):
        nonlocal first
        if first:
            first = False
            cas.put_stream(conn, state, io.BytesIO(data), expected_sha256=digest(data),
                           expected_size=len(data), chunk_size=8)
        with original(tx):
            yield tx
    monkeypatch.setattr(artifact_store, "write_tx", interleave_import)
    expect("retention_conflict", artifact_store.complete_upload, conn, state, uid)
    assert conn.execute("SELECT prepared_sha256 FROM artifact_uploads WHERE upload_id=?", (uid,)).fetchone()[0] is None
    expect("artifact_not_found", artifact_store.get_manifest, conn, "run/output")
    assert not artifact_store.list_versions(conn, "run/output")
    artifact_store.abort_upload(conn, uid, state)


def test_claimed_raw_object_can_be_recovered_after_idle_reclaim(state, conn, monkeypatch):
    """A final-manifest crash must not permanently reserve a content digest."""
    data = b"claimed-object-needs-fresh-multipart-recovery"
    upload = start(conn, state, data)
    uid = upload["upload_id"]
    for offset in range(0, len(data), 8):
        part = data[offset:offset + 8]
        artifact_store.upload_part(conn, state, uid, offset // 8, io.BytesIO(part), digest(part))

    def crash_after_raw_commit(*args):
        raise RuntimeError("injected crash after verified raw-object creation")

    monkeypatch.setattr(cas, "verify_artifact", crash_after_raw_commit)
    with pytest.raises(RuntimeError, match="injected crash"):
        artifact_store.complete_upload(conn, state, uid)
    orphan = conn.execute("SELECT * FROM artifact_uploads WHERE upload_id=?", (uid,)).fetchone()
    assert orphan["prepared_sha256"] == digest(data) and orphan["status"] == "uploading"
    expect("artifact_not_found", artifact_store.get_manifest, conn, "run/output")
    artifact_store.reap_uploads(conn, state, idle_before_ms=2**63 - 1)
    assert artifact_store.resume_upload(conn, uid)["status"] == "aborted"
    assert not artifact_store._spool_path(state, uid).exists()
    monkeypatch.undo()

    # A retained claim cannot be used to change the artifact's classification.
    mismatched = start(conn, state, data, content_class="secret")
    for offset in range(0, len(data), 8):
        part = data[offset:offset + 8]
        artifact_store.upload_part(conn, state, mismatched["upload_id"], offset // 8,
                                   io.BytesIO(part), digest(part))
    expect("retention_conflict", artifact_store.complete_upload, conn, state, mismatched["upload_id"])
    artifact_store.abort_upload(conn, mismatched["upload_id"], state)

    # This is not a generic CAS import: only the retained, exactly matching
    # publication claim may authorize recovery. Its missing spool is rebuilt
    # through ordinary bounded, digest-verified multipart retransmission.
    retry = start(conn, state, data)
    for offset in range(0, len(data), 8):
        part = data[offset:offset + 8]
        artifact_store.upload_part(conn, state, retry["upload_id"], offset // 8, io.BytesIO(part), digest(part))
    manifest = artifact_store.complete_upload(conn, state, retry["upload_id"])
    assert manifest["sha256"] == digest(data)
    assert b"".join(cas.iter_artifact(conn, state, manifest["sha256"])) == data
    assert len(artifact_store.list_versions(conn, "run/output")) == 1
    assert conn.execute("SELECT COUNT(*) FROM artifact_objects").fetchone()[0] == 1


def test_admission_does_not_rescan_history_and_lock_files_are_bounded(state, conn, monkeypatch):
    cleanup = []
    monkeypatch.setattr(artifact_store, "_reap_terminal", lambda *args, **kwargs: cleanup.append(args))
    upload = start(conn, state, b"bounded-admission-cost")
    assert cleanup == []
    locks = {artifact_store._lock_path(state, f"historical-upload-{index}") for index in range(4096)}
    assert len(locks) <= artifact_store.LOCK_SLOTS
    assert {path.parent for path in locks} == {state / "cas" / "upload-locks"}
    artifact_store.abort_upload(conn, upload["upload_id"], state)
    assert len(cleanup) == 1 and cleanup[0][2] == upload["upload_id"]


def test_raw_creator_not_preparation_order_controls_recovery(state, conn, monkeypatch):
    """A claim that failed before CAS must not veto the actual raw creator."""
    data = b"creator-order-differs-from-claim-order"
    attempts = []
    for artifact, retention in (("run/first-claim", "mission-evidence"), ("run/raw-creator", "temporary")):
        upload = start(conn, state, data, artifact=artifact, retention_class=retention)
        for offset in range(0, len(data), 8):
            part = data[offset:offset + 8]
            artifact_store.upload_part(conn, state, upload["upload_id"], offset // 8,
                                       io.BytesIO(part), digest(part))
        attempts.append(upload["upload_id"])
    first, creator = attempts
    real_put = cas.put_stream
    monkeypatch.setattr(cas, "put_stream", lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("before raw commit")))
    with pytest.raises(RuntimeError, match="before raw commit"):
        artifact_store.complete_upload(conn, state, first)
    monkeypatch.setattr(cas, "put_stream", real_put)
    monkeypatch.setattr(cas, "verify_artifact", lambda *args: (_ for _ in ()).throw(DagError("artifact_missing", "after raw commit")))
    expect("artifact_missing", artifact_store.complete_upload, conn, state, creator)
    assert conn.execute("SELECT upload_id FROM artifact_object_origins WHERE sha256=?",
                        (digest(data),)).fetchone()[0] == creator
    monkeypatch.undo()
    assert artifact_store.complete_upload(conn, state, creator)["artifact_id"] == "run/raw-creator"
    expect("retention_conflict", artifact_store.complete_upload, conn, state, first)
    expect("artifact_not_found", artifact_store.get_manifest, conn, "run/first-claim")


def test_reaper_rechecks_activity_without_deleting_a_fresh_spool(state, conn, monkeypatch):
    data = b"fresh-upload-survives-reaper"
    uid = start(conn, state, data)["upload_id"]
    part = data[:8]
    artifact_store.upload_part(conn, state, uid, 0, io.BytesIO(part), digest(part))
    conn.execute("UPDATE artifact_uploads SET updated_at_ms=0 WHERE upload_id=?", (uid,))
    conn.commit()
    real_write_tx = artifact_store.write_tx
    @contextmanager
    def fresh_activity(tx):
        # A part committed after candidate selection but before the idle abort.
        conn.execute("UPDATE artifact_uploads SET updated_at_ms=2 WHERE upload_id=?", (uid,))
        conn.commit()
        with real_write_tx(tx):
            yield tx
    monkeypatch.setattr(artifact_store, "write_tx", fresh_activity)
    assert artifact_store.reap_uploads(conn, state, idle_before_ms=1)["count"] == 0
    resumed = artifact_store.resume_upload(conn, uid)
    assert resumed["status"] == "uploading" and resumed["received_bytes"] == 8
    assert artifact_store._part_path(state, uid, 0).read_bytes() == part


def test_terminal_cleanup_journal_survives_reaper_filesystem_failure(state, conn, monkeypatch):
    data = b"retry-terminal-cleanup"
    uid = start(conn, state, data)["upload_id"]
    part = data[:8]
    artifact_store.upload_part(conn, state, uid, 0, io.BytesIO(part), digest(part))
    conn.execute("UPDATE artifact_uploads SET updated_at_ms=0 WHERE upload_id=?", (uid,))
    conn.commit()
    real_reap = artifact_store._reap_terminal
    monkeypatch.setattr(artifact_store, "_reap_terminal",
                        lambda *args, **kwargs: (_ for _ in ()).throw(OSError("filesystem still unavailable")))
    assert artifact_store.reap_uploads(conn, state, idle_before_ms=1)["abandoned"] == [uid]
    assert artifact_store.resume_upload(conn, uid)["status"] == "aborted"
    assert conn.execute("SELECT 1 FROM artifact_upload_cleanup WHERE upload_id=?", (uid,)).fetchone()
    assert artifact_store._spool_path(state, uid).exists()
    monkeypatch.setattr(artifact_store, "_reap_terminal", real_reap)
    assert artifact_store.reap_uploads(conn, state, idle_before_ms=1)["count"] == 0
    assert not artifact_store._spool_path(state, uid).exists()
    assert conn.execute("SELECT 1 FROM artifact_upload_cleanup WHERE upload_id=?", (uid,)).fetchone() is None


def test_activity_after_reaper_selection_is_not_reported_abandoned(state, conn, monkeypatch):
    data = b"writer-finishes-before-idle-reaper-acquires-lock"
    uid = start(conn, state, data, chunk_size=len(data))["upload_id"]
    conn.execute("UPDATE artifact_uploads SET updated_at_ms=1 WHERE upload_id=?", (uid,))
    original = artifact_store._locked
    refreshed = threading.Event()
    worker_done = threading.Event()

    @contextmanager
    def wait_for_fresh_activity(connection, directory, upload_id):
        # The reaper waits for the writer without holding the upload lock, so the
        # writer can never block on a lock the reaper itself is holding.
        if threading.current_thread() is threading.main_thread():
            assert refreshed.wait(60)
        with original(connection, directory, upload_id):
            yield
    monkeypatch.setattr(artifact_store, "_locked", wait_for_fresh_activity)

    def append():
        connection = db.open_db(state)
        try:
            artifact_store.upload_part(connection, state, uid, 0, io.BytesIO(data), digest(data))
            refreshed.set()
        finally:
            worker_done.set()
            connection.close()

    worker = threading.Thread(target=append)
    worker.start()
    try:
        assert artifact_store.reap_uploads(conn, state, idle_before_ms=10) == {"abandoned": [], "count": 0}
    finally:
        worker.join(60)
        assert worker_done.is_set()
    assert artifact_store.resume_upload(conn, uid)["status"] == "uploading"
    assert (state / "cas" / "multipart" / uid / f"{0:012d}.part").read_bytes() == data
