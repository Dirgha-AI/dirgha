"""Resumable, versioned artifact publication over the private object CAS."""

import fcntl
import hashlib
import json
import logging
import os
import re
import shutil
import sqlite3
import tempfile
import uuid
from contextlib import contextmanager
from pathlib import Path

from jsonschema import Draft202012Validator

from . import cas
from .db import LOCAL_ACTOR, DagError, fail, now_ms, write_tx

SCHEMA_PATH = Path(__file__).resolve().parents[2] / "schemas/artifact-manifest-v1.schema.json"
MANIFEST_SCHEMA = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
MANIFEST_VALIDATOR = Draft202012Validator(MANIFEST_SCHEMA)
MAX_MANIFEST_PARTS = 4096
MAX_ACTIVE_UPLOADS = 32
MAX_PENDING_BYTES = 256 * 1024 * 1024
LOCK_SLOTS = 256
ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$")
CONTENT_CLASSES = {"public", "private", "secret"}


def _identifier(value, field="artifact_id"):
    if (not isinstance(value, str) or not ID_RE.fullmatch(value)
            or any(part in ("", ".", "..") for part in value.split("/"))):
        fail("validation_error", f"{field} must be a safe identifier of at most 128 characters", field=field)
    return value


def _text(value, field, maximum=256):
    if not isinstance(value, str) or not value or value != value.strip() or len(value) > maximum:
        fail("validation_error", f"{field} must be a non-empty trimmed string of at most {maximum} characters", field=field)
    return value


def _integer(value, field, minimum=0):
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        fail("validation_error", f"{field} must be an integer >= {minimum}", field=field)
    return value


def _digest(value):
    cas._hex_digest(value)
    return value


def _upload(conn, upload_id, *, active=False):
    _identifier(upload_id, "upload_id")
    row = conn.execute("SELECT * FROM artifact_uploads WHERE upload_id=?", (upload_id,)).fetchone()
    if row is None:
        fail("upload_not_found", f"artifact upload {upload_id} does not exist", upload_id=upload_id)
    if active and row["status"] != "uploading":
        fail("upload_not_active", f"artifact upload {upload_id} is {row['status']}", upload_id=upload_id)
    return row


def _part_rows(conn, upload_id):
    return conn.execute(
        "SELECT ordinal,sha256,byte_length FROM artifact_upload_parts WHERE upload_id=? ORDER BY ordinal",
        (upload_id,),
    ).fetchall()


def _part_count(row):
    return (row["expected_size"] + row["chunk_size"] - 1) // row["chunk_size"]


def _part_length(row, ordinal):
    count = _part_count(row)
    if isinstance(ordinal, bool) or not isinstance(ordinal, int) or not 0 <= ordinal < count:
        fail("invalid_part", "part ordinal is outside the upload's declared content", ordinal=ordinal, part_count=count)
    return min(row["chunk_size"], row["expected_size"] - ordinal * row["chunk_size"])


def _part_path(state_dir, upload_id, ordinal):
    return Path(state_dir) / "cas" / "multipart" / upload_id / f"{ordinal:012d}.part"


def _sync_directory(path):
    cas._sync_directory(path)


def _lock_path(state_dir, upload_id):
    """Bounded striped locks: collisions serialize safely without per-ID files."""
    slot = hashlib.sha256(_identifier(upload_id, "upload_id").encode("utf-8")).digest()[0]
    return Path(state_dir) / "cas" / "upload-locks" / f"{slot:02x}.lock"


@contextmanager
def _locked(conn, state_dir, upload_id):
    """Serialize completion, cancellation and reaping per upload, across processes."""
    _upload(conn, upload_id)
    path = _lock_path(state_dir, upload_id)
    cas._durable_mkdir(path.parent)
    lock = os.open(path, os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0), 0o600)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield
    finally:
        os.close(lock)


def _verified_file(path, sha256, byte_length):
    whole, total = hashlib.sha256(), 0
    with Path(path).open("rb") as handle:
        for data in iter(lambda: handle.read(cas.MAX_CHUNK_BYTES), b""):
            whole.update(data)
            total += len(data)
    if total != byte_length or "sha256:" + whole.hexdigest() != sha256:
        fail("part_corrupt", "persisted upload part failed its size or digest")


def _verify_part_file(path, expected_sha256, expected_size):
    try:
        path = Path(path)
        if not path.is_file() or path.stat().st_size != expected_size:
            fail("part_corrupt", "persisted upload part is missing or has the wrong length")
        _verified_file(path, expected_sha256, expected_size)
    except OSError as exc:
        fail("io_error", f"cannot verify upload part: {exc}")


def _spool_path(state_dir, upload_id):
    _identifier(upload_id, "upload_id")
    return Path(state_dir) / "cas" / "multipart" / upload_id


def _reap_terminal(conn, state_dir, upload_id, locked=False):
    """Clear a terminal upload's durable cleanup journal after spool removal."""
    row = _upload(conn, upload_id)
    if row["status"] == "uploading":
        return False
    if not locked:
        with _locked(conn, state_dir, upload_id):
            return _reap_terminal(conn, state_dir, upload_id, True)
    _reap_one(state_dir, upload_id)
    with write_tx(conn):
        conn.execute("DELETE FROM artifact_upload_cleanup WHERE upload_id=?", (upload_id,))
    return True


def _reap_one(state_dir, upload_id):
    path = _spool_path(state_dir, upload_id)
    try:
        shutil.rmtree(path)
    except FileNotFoundError:
        pass
    # A crash may remove the spool before its parent-directory entry is durable.
    _sync_directory(path.parent)


def _manifest_semantics(body):
    """JSON Schema cannot express contiguous ordinals, totals or bounded metadata."""
    chunks = body["chunks"]
    if len(chunks) > MAX_MANIFEST_PARTS or body["chunk_size"] > cas.MAX_CHUNK_BYTES:
        fail("manifest_too_large", "artifact exceeds the bounded part/count budget", max_parts=MAX_MANIFEST_PARTS)
    total = 0
    for ordinal, chunk in enumerate(chunks):
        if chunk["ordinal"] != ordinal or not 0 < chunk["byte_length"] <= body["chunk_size"]:
            fail("manifest_invalid", "gapped or invalid chunk layout", ordinal=ordinal)
        if ordinal < len(chunks)-1 and chunk["byte_length"] != body["chunk_size"]:
            fail("manifest_invalid", "non-final chunk does not match chunk_size", ordinal=ordinal)
        total += chunk["byte_length"]
    if total != body["byte_length"]:
        fail("manifest_invalid", "chunk lengths do not total artifact byte_length", total=total)


def _stage_stream(stream, directory, expected_sha256, expected_size):
    directory = cas._durable_mkdir(directory)
    fd, temporary = tempfile.mkstemp(prefix=".tmp-", dir=str(directory))
    try:
        with os.fdopen(fd, "wb") as handle:
            whole, remaining = hashlib.sha256(), expected_size
            while remaining:
                request = min(65536, remaining)
                try:
                    data = stream.read(request)
                except OSError as exc:
                    fail("stream_error", f"upload stream failed: {exc}")
                if data is None or isinstance(data, str) or not isinstance(data, (bytes, bytearray, memoryview)):
                    fail("invalid_stream", "upload stream must yield bytes")
                if len(data) > request:
                    fail("chunk_oversize", "upload stream returned more bytes than requested")
                if not data:
                    fail("truncated_content", "upload part ended before its declared length", expected_size=expected_size)
                data = bytes(data)
                handle.write(data)
                whole.update(data)
                remaining -= len(data)
            try:
                extra = stream.read(1)
            except OSError as exc:
                fail("stream_error", f"upload stream failed: {exc}")
            if extra is None or isinstance(extra, str) or not isinstance(extra, (bytes, bytearray, memoryview)):
                fail("invalid_stream", "upload stream must yield bytes")
            if extra:
                fail("content_size_mismatch", "upload part exceeds its declared length", expected_size=expected_size)
            actual = "sha256:" + whole.hexdigest()
            if actual != expected_sha256:
                fail("digest_mismatch", "upload part failed digest verification", expected_sha256=expected_sha256, actual_sha256=actual)
            handle.flush()
            os.fsync(handle.fileno())
        return Path(temporary)
    except BaseException:
        try:
            os.close(fd)
        except OSError:
            pass
        Path(temporary).unlink(missing_ok=True)
        raise


def start_upload(conn, state_dir, *, artifact_id, expected_sha256, expected_size,
                 content_type=cas.DEFAULT_CONTENT_TYPE, retention_class=cas.DEFAULT_RETENTION,
                 retain_until_ms=None, legal_hold=False, content_class="private",
                 uploader_did=LOCAL_ACTOR, chunk_size=cas.MAX_CHUNK_BYTES,
                 max_active_uploads=MAX_ACTIVE_UPLOADS, max_pending_bytes=MAX_PENDING_BYTES):
    _identifier(artifact_id)
    _digest(expected_sha256)
    _integer(expected_size, "expected_size")
    cas._check_chunk_size(chunk_size)
    if expected_size > chunk_size * MAX_MANIFEST_PARTS:
        fail("manifest_too_large", "declared content exceeds the bounded part/count budget", max_parts=MAX_MANIFEST_PARTS)
    _text(content_type, "content_type", 128)
    _text(retention_class, "retention_class", 64)
    _text(uploader_did, "uploader_did")
    if not isinstance(content_class, str) or content_class not in CONTENT_CLASSES:
        fail("validation_error", "content_class must be public, private or secret", content_class=content_class)
    if not isinstance(legal_hold, bool):
        fail("validation_error", "legal_hold must be a boolean")
    if retain_until_ms is not None:
        _integer(retain_until_ms, "retain_until_ms", 1)
    _integer(max_active_uploads, "max_active_uploads", 1)
    _integer(max_pending_bytes, "max_pending_bytes", 1)
    upload_id = uuid.uuid4().hex
    with write_tx(conn):
        active, pending = conn.execute(
            "SELECT COUNT(*),COALESCE(SUM(expected_size),0) FROM artifact_uploads WHERE status='uploading'"
        ).fetchone()
        if active >= max_active_uploads or pending + expected_size > max_pending_bytes:
            fail("artifact_backpressure", "artifact admission limit reached; retry an existing upload or wait for capacity",
                 active_uploads=active, pending_bytes=pending, max_active_uploads=max_active_uploads,
                 max_pending_bytes=max_pending_bytes)
        now = now_ms(conn)
        if retain_until_ms is not None and retain_until_ms <= now:
            fail("retention_invalid", "retain_until_ms must be in the future")
        conn.execute(
            "INSERT INTO artifact_uploads VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL,?,NULL)",
            (upload_id, artifact_id, expected_sha256, expected_size, chunk_size, content_type,
             retention_class, retain_until_ms, int(legal_hold), content_class, uploader_did,
             "uploading", now, now),
        )
    return resume_upload(conn, upload_id)


def resume_upload(conn, upload_id):
    row = _upload(conn, upload_id)
    parts = [dict(part) for part in _part_rows(conn, upload_id)]
    return {
        "upload_id": upload_id, "artifact_id": row["artifact_id"], "status": row["status"],
        "expected_sha256": row["expected_sha256"], "expected_size": row["expected_size"],
        "chunk_size": row["chunk_size"], "expected_part_count": _part_count(row),
        "received_bytes": sum(part["byte_length"] for part in parts), "parts": parts,
        "completed_version": row["completed_version"],
    }


def upload_part(conn, state_dir, upload_id, ordinal, stream, expected_sha256, expected_size=None):
    with _locked(conn, state_dir, upload_id):
        return _upload_part_locked(conn, state_dir, upload_id, ordinal, stream, expected_sha256, expected_size)


def _upload_part_locked(conn, state_dir, upload_id, ordinal, stream, expected_sha256, expected_size):
    _digest(expected_sha256)
    if not hasattr(stream, "read"):
        fail("invalid_stream", "upload stream must provide read(size)")
    row = _upload(conn, upload_id, active=True)
    size = _part_length(row, ordinal)
    if expected_size is not None and expected_size != size:
        fail("invalid_part", "part length differs from the upload's declared chunk layout", expected_size=size)
    existing = conn.execute(
        "SELECT * FROM artifact_upload_parts WHERE upload_id=? AND ordinal=?", (upload_id, ordinal)
    ).fetchone()
    path = _part_path(state_dir, upload_id, ordinal)
    if existing is not None and (existing["sha256"] != expected_sha256 or existing["byte_length"] != size):
        fail("part_conflict", "part ordinal already has different verified content", ordinal=ordinal)
    verified = False
    if path.exists():
        try:
            _verify_part_file(path, expected_sha256, size)
            verified = True
        except DagError as error:
            if error.code != "part_corrupt":
                raise
    temporary = None
    try:
        if not verified:
            temporary = _stage_stream(stream, path.parent, expected_sha256, size)
            try:
                os.link(temporary, path)
            except FileExistsError:
                try:
                    _verify_part_file(path, expected_sha256, size)
                except DagError as error:
                    if error.code != "part_corrupt":
                        raise
                    os.replace(temporary, path)
                    temporary = None
            except OSError as exc:
                fail("io_error", f"cannot persist upload part: {exc}")
        _sync_directory(path.parent)
        with write_tx(conn):
            _upload(conn, upload_id, active=True)
            if existing is None:
                conn.execute(
                    "INSERT INTO artifact_upload_parts(upload_id,ordinal,sha256,byte_length) VALUES (?,?,?,?)",
                    (upload_id, ordinal, expected_sha256, size),
                )
            conn.execute("UPDATE artifact_uploads SET updated_at_ms=? WHERE upload_id=?",
                         (now_ms(conn), upload_id))
    except sqlite3.IntegrityError:
        fail("part_conflict", "part ordinal was concurrently uploaded; resume and verify it", ordinal=ordinal)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)
    return {"upload_id": upload_id, "ordinal": ordinal, "sha256": expected_sha256,
            "byte_length": size, "resumed": existing is not None}


class _Parts:
    def __init__(self, paths):
        self._paths = iter(paths)

    def read(self, size):
        path = next(self._paths, None)
        if path is None:
            return b""
        with path.open("rb") as handle:
            data = handle.read(size + 1)
        if len(data) > size:
            fail("chunk_oversize", "persisted part exceeds the declared chunk size")
        return data


def _manifest(row, stored, version, created_at_ms):
    body = {
        "schema": "dirgha.artifact-manifest/v1", "artifact_id": row["artifact_id"], "version": version,
        "sha256": stored["sha256"], "byte_length": stored["byte_length"], "chunk_size": stored["chunk_size"],
        "chunks": stored["chunks"], "content_type": row["content_type"],
        "retention": {"class": row["retention_class"], "retain_until_ms": row["retain_until_ms"],
                      "legal_hold": bool(row["legal_hold"])},
        "content_class": row["content_class"], "uploader_did": row["uploader_did"], "created_at_ms": created_at_ms,
    }
    errors = [error.message for error in MANIFEST_VALIDATOR.iter_errors(body)]
    if errors:
        fail("manifest_invalid", "artifact manifest failed schema validation", errors=errors[:10])
    _manifest_semantics(body)
    return body


def _claim_policy(row):
    return (row["artifact_id"], row["retention_class"], row["retain_until_ms"],
            int(row["legal_hold"]), row["content_class"], row["content_type"], row["uploader_did"])


def _dedup_compatible(conn, upload, sha256):
    """Reject mixed confidentiality and ambiguous imported-object policies."""
    raw = conn.execute("SELECT * FROM artifact_objects WHERE sha256=?", (sha256,)).fetchone()
    if raw is None:
        return
    if raw["chunk_count"] > MAX_MANIFEST_PARTS:
        fail("manifest_too_large", "deduplicated object exceeds the bounded part/count budget")
    if (raw["retention_class"], raw["content_type"]) != (upload["retention_class"], upload["content_type"]):
        fail("retention_conflict", "deduplication cannot change raw retention or content type")
    expected = (upload["retention_class"], upload["retain_until_ms"], int(upload["legal_hold"]),
                upload["content_class"], upload["content_type"])
    previous = conn.execute("SELECT manifest_json FROM artifact_versions WHERE sha256=? ORDER BY artifact_id,version",
                            (sha256,)).fetchall()
    if previous:
        for version in previous:
            published = _checked_manifest(json.loads(version[0]))
            actual = (published["retention"]["class"], published["retention"]["retain_until_ms"],
                      int(published["retention"]["legal_hold"]), published["content_class"], published["content_type"])
            if actual != expected:
                fail("retention_conflict", "deduplication cannot change immutable object policy or classification")
        return
    # The raw object and typed creator claim commit together in put_stream.
    # Competing preparation order never relabels another upload's raw object.
    origin = conn.execute(
        "SELECT u.* FROM artifact_object_origins o JOIN artifact_uploads u ON u.upload_id=o.upload_id WHERE o.sha256=?",
        (sha256,),
    ).fetchone()
    if origin is None or _claim_policy(origin) != _claim_policy(upload):
        fail("retention_conflict", "raw object has no matching multipart creator claim")


def complete_upload(conn, state_dir, upload_id):
    # Both fresh publication and an already-complete retry reclaim deferred spools.
    with _locked(conn, state_dir, upload_id):
        manifest = _complete_upload_locked(conn, state_dir, upload_id)
        _safe_reap_terminal(conn, state_dir, upload_id, locked=True)
        return manifest


def _safe_reap_terminal(conn, state_dir, upload_id, locked=False):
    try:
        _reap_terminal(conn, state_dir, upload_id, locked)
    except OSError as exc:
        logging.getLogger(__name__).warning("deferred multipart cleanup: %s", exc)
    return resume_upload(conn, upload_id)


def _complete_upload_locked(conn, state_dir, upload_id):
    row = _upload(conn, upload_id)
    if row["status"] == "complete":
        return get_manifest(conn, row["artifact_id"], row["completed_version"])
    if row["status"] != "uploading":
        fail("upload_not_active", f"artifact upload {upload_id} is {row['status']}")
    parts = _part_rows(conn, upload_id)
    if len(parts) != _part_count(row) or [part["ordinal"] for part in parts] != list(range(len(parts))):
        fail("upload_incomplete", "multipart upload has missing parts", expected_parts=_part_count(row), received_parts=len(parts))
    paths = [_part_path(state_dir, upload_id, part["ordinal"]) for part in parts]
    _dedup_compatible(conn, row, row["expected_sha256"])
    for part, path in zip(parts, paths):
        _verify_part_file(path, part["sha256"], part["byte_length"])
    # Claim the expected digest before creating a raw object, so a crash between
    # raw-CAS commit and manifest publication remains safely resumable.
    with write_tx(conn):
        claimed = _upload(conn, upload_id, active=True)
        # Recheck under the same write transaction: a raw import between the
        # precheck and this BEGIN IMMEDIATE must not acquire the upload's claim.
        _dedup_compatible(conn, claimed, row["expected_sha256"])
        if claimed["prepared_sha256"] not in (None, row["expected_sha256"]):
            fail("upload_conflict", "multipart publication claim changed", upload_id=upload_id)
        conn.execute("UPDATE artifact_uploads SET prepared_sha256=?,updated_at_ms=? WHERE upload_id=?",
                     (row["expected_sha256"], now_ms(conn), upload_id))
        row = _upload(conn, upload_id, active=True)
    stored = cas.put_stream(
        conn, state_dir, _Parts(paths), expected_sha256=row["expected_sha256"],
        expected_size=row["expected_size"], content_type=row["content_type"],
        retention_class=row["retention_class"], uploader_did=row["uploader_did"], chunk_size=row["chunk_size"],
        origin_upload_id=upload_id,
    )
    cas.verify_artifact(conn, state_dir, stored["sha256"])
    with write_tx(conn):
        current = _upload(conn, upload_id)
        if current["status"] == "complete":
            if current["completed_sha256"] != stored["sha256"]:
                fail("upload_commit_conflict", "completed upload cannot point to different content")
            return get_manifest(conn, current["artifact_id"], current["completed_version"])
        _upload(conn, upload_id, active=True)
        # Re-read all dedup/retention facts inside the manifest write transaction.
        # A concurrent publication must never mix policies or duplicate a version.
        _dedup_compatible(conn, row, stored["sha256"])
        version = conn.execute(
            "SELECT COALESCE(MAX(version),0)+1 FROM artifact_versions WHERE artifact_id=?", (row["artifact_id"],)
        ).fetchone()[0]
        created = now_ms(conn)
        body = _manifest(row, stored, version, created)
        conn.execute(
            "INSERT INTO artifact_versions(artifact_id,version,sha256,manifest_json,created_at_ms) VALUES (?,?,?,?,?)",
            (row["artifact_id"], version, stored["sha256"], json.dumps(body, sort_keys=True, separators=(",", ":")), created),
        )
        conn.execute(
            "UPDATE artifact_uploads SET status='complete',completed_version=?,completed_sha256=?,updated_at_ms=? WHERE upload_id=?",
            (version, stored["sha256"], created, upload_id),
        )
        # The cleanup journal survives a crash after the version's commit.
        conn.execute("INSERT INTO artifact_upload_cleanup(upload_id) VALUES (?)", (upload_id,))
    return body


def abort_upload(conn, upload_id, state_dir, *, idle_before_ms=None):
    """Abort under lock, rechecking freshness and retaining cleanup retries."""
    if idle_before_ms is not None:
        _integer(idle_before_ms, "idle_before_ms")
        row = _upload(conn, upload_id)
        if row["status"] != "uploading" or row["updated_at_ms"] > idle_before_ms:
            return None
    with _locked(conn, state_dir, upload_id):
        row = _upload(conn, upload_id)
        if row["status"] == "uploading" and idle_before_ms is not None and row["updated_at_ms"] > idle_before_ms:
            return None
        if row["status"] == "uploading":
            with write_tx(conn):
                changed = conn.execute(
                    "UPDATE artifact_uploads SET status='aborted',updated_at_ms=? "
                    "WHERE upload_id=? AND status='uploading' AND updated_at_ms<=?",
                    (now_ms(conn), upload_id, idle_before_ms if idle_before_ms is not None else row["updated_at_ms"]),
                ).rowcount
                if changed:
                    conn.execute("INSERT INTO artifact_upload_cleanup(upload_id) VALUES (?)", (upload_id,))
            if not changed:
                return None
        _safe_reap_terminal(conn, state_dir, upload_id, locked=True)
    row = _upload(conn, upload_id)
    return resume_upload(conn, upload_id) if row["status"] != "uploading" else None


def reap_uploads(conn, state_dir, *, idle_before_ms):
    """Retry bounded terminal cleanup work and expire genuinely idle sessions."""
    _integer(idle_before_ms, "idle_before_ms")
    # The journal contains pending filesystem work, not retained upload history.
    pending = conn.execute(
        "SELECT upload_id FROM artifact_upload_cleanup ORDER BY upload_id LIMIT 64"
    ).fetchall()
    for item in pending:
        _safe_reap_terminal(conn, state_dir, item["upload_id"])
    rows = conn.execute(
        "SELECT upload_id FROM artifact_uploads WHERE status='uploading' AND updated_at_ms<=?",
        (idle_before_ms,),
    ).fetchall()
    expired = [upload_id for item in rows
               if (upload_id := abort_upload(conn, item["upload_id"], state_dir,
                                             idle_before_ms=idle_before_ms)) is not None]
    return {"abandoned": [item["upload_id"] for item in expired], "count": len(expired)}


def _checked_manifest(body):
    errors = [error.message for error in MANIFEST_VALIDATOR.iter_errors(body)]
    if errors:
        fail("manifest_invalid", "artifact manifest failed schema validation", errors=errors[:10])
    _manifest_semantics(body)
    return body


def get_manifest(conn, artifact_id, version=None):
    _identifier(artifact_id)
    if version is None:
        row = conn.execute("SELECT manifest_json FROM artifact_versions WHERE artifact_id=? ORDER BY version DESC LIMIT 1",
                           (artifact_id,)).fetchone()
    else:
        _integer(version, "version", 1)
        row = conn.execute("SELECT manifest_json FROM artifact_versions WHERE artifact_id=? AND version=?",
                           (artifact_id, version)).fetchone()
    if row is None:
        fail("artifact_not_found", "completed artifact version does not exist", artifact_id=artifact_id, version=version)
    return _checked_manifest(json.loads(row["manifest_json"]))


def list_versions(conn, artifact_id):
    _identifier(artifact_id)
    rows = conn.execute("SELECT manifest_json FROM artifact_versions WHERE artifact_id=? ORDER BY version", (artifact_id,)).fetchall()
    return [_checked_manifest(json.loads(row["manifest_json"])) for row in rows]


def observe_provider(conn, state_dir, artifact_id, version, observation):
    if not isinstance(observation, dict) or observation.get("state") not in ("available", "deduplicated"):
        fail("provider_unknown", "provider did not observe a complete object; failing closed")
    manifest = get_manifest(conn, artifact_id, version)
    if (observation.get("sha256") != manifest["sha256"]
            or observation.get("byte_length") != manifest["byte_length"]):
        fail("provider_observation_mismatch", "provider object metadata does not match the immutable manifest")
    verified = cas.verify_artifact(conn, state_dir, manifest["sha256"])
    return {"artifact_id": artifact_id, "version": version, "sha256": manifest["sha256"],
            "byte_length": verified["byte_length"], "verified": True,
            "deduplicated": observation["state"] == "deduplicated"}


def export_metadata(conn, artifact_id, version=None, *, public=False):
    manifest = get_manifest(conn, artifact_id, version)
    if public and manifest["content_class"] != "public":
        fail("export_suppressed", "only explicitly public artifacts may be exported publicly")
    return {key: manifest[key] for key in ("artifact_id", "version", "sha256", "byte_length", "content_type",
                                           "content_class", "created_at_ms")} | {
        "retention": dict(manifest["retention"]), "audience": "public" if public else "internal",
        "content_export": "suppressed",
    }


def _check_export(manifest, approved):
    if approved is not True or manifest["content_class"] != "public":
        fail("export_denied", "raw content export requires explicit approval and public classification")


def read_verified_page(conn, state_dir, artifact_id, version=None, *, offset=0, length=cas.MAX_CHUNK_BYTES, approved=False):
    """Export-gated page reader; untrusted gateways must use this, not raw CAS."""
    manifest = get_manifest(conn, artifact_id, version)
    _check_export(manifest, approved)
    return cas.read_page(conn, state_dir, manifest["sha256"], offset=offset, length=length)


def export_content(conn, state_dir, artifact_id, destination, version=None, *, approved=False):
    manifest = get_manifest(conn, artifact_id, version)
    _check_export(manifest, approved)
    destination = Path(destination)
    if destination.exists():
        fail("export_exists", "content export refuses to replace an existing path", path=str(destination))
    cas.extract_to(conn, state_dir, manifest["sha256"], destination)
    return {"artifact_id": artifact_id, "version": manifest["version"], "sha256": manifest["sha256"],
            "byte_length": manifest["byte_length"], "path": str(destination)}
