import hashlib
import json
import os
import re
import shutil
import tempfile
import uuid
from pathlib import Path

from .db import LOCAL_ACTOR, fail, now_ms, write_tx

MAX_CHUNK_BYTES = 1024 * 1024
DEFAULT_CONTENT_TYPE = "application/octet-stream"
DEFAULT_RETENTION = "mission-evidence"
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")


def digest_bytes(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def _hex_digest(digest):
    if not isinstance(digest, str) or not DIGEST_RE.match(digest):
        fail("invalid_digest", f"digest must match sha256:<64 lowercase hex>: {digest!r}")
    return digest[7:]


def _chunk_path(state_dir, chunk_digest):
    value = _hex_digest(chunk_digest)
    return Path(state_dir) / "cas" / "chunks" / value[:2] / value


def _sync_directory(path):
    """A file fsync does not make a later hard-link or rename crash-durable."""
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_DIRECTORY", 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _durable_mkdir(path):
    """Persist every newly-created ancestor, not merely the leaf directory."""
    path, missing, candidate = Path(path), [], Path(path)
    while not candidate.exists():
        missing.append(candidate)
        candidate = candidate.parent
    path.mkdir(parents=True, exist_ok=True)
    for directory in reversed(missing):
        _sync_directory(directory)
    if missing:
        _sync_directory(candidate)
    return path


def _atomic_write(path, data):
    path, tmp = Path(path), None
    try:
        _durable_mkdir(path.parent)
        fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=str(path.parent))
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp, path)
        _sync_directory(path.parent)
        tmp = None
    except OSError as exc:
        fail("io_error", f"cannot write {path}: {exc}")
    finally:
        if tmp is not None:
            try:
                os.unlink(tmp)
            except OSError:
                pass


def _check_chunk_size(chunk_size):
    if isinstance(chunk_size, bool) or not isinstance(chunk_size, int) or chunk_size < 1 or chunk_size > MAX_CHUNK_BYTES:
        fail("invalid_chunk_size", f"chunk_size must be an integer in 1..{MAX_CHUNK_BYTES}", chunk_size=chunk_size)


def iter_chunks(stream, chunk_size=MAX_CHUNK_BYTES):
    _check_chunk_size(chunk_size)
    if not hasattr(stream, "read"):
        fail("invalid_stream", "stream must provide read(size)")
    while True:
        try:
            data = stream.read(chunk_size)
        except OSError as exc:
            fail("stream_error", f"stream read failed: {exc}")
        if data is None:
            fail("invalid_stream", "stream returned None")
        if isinstance(data, str) or not isinstance(data, (bytes, bytearray, memoryview)):
            fail("invalid_stream", "stream must yield bytes")
        if not data:
            return
        data = bytes(data)
        if len(data) > chunk_size:
            fail("chunk_oversize", "stream returned more than chunk_size bytes", bytes=len(data), chunk_size=chunk_size)
        yield data


def _existing_chunk_ok(state_dir, chunk_digest, size):
    path = _chunk_path(state_dir, chunk_digest)
    try:
        if not path.is_file() or path.stat().st_size != size or digest_bytes(path.read_bytes()) != chunk_digest:
            return False
        _sync_directory(path.parent)
        return True
    except OSError as exc:
        fail("io_error", f"cannot verify existing chunk {chunk_digest}: {exc}", chunk_sha256=chunk_digest)


def _stage_chunk(staging, chunk_digest, data):
    _atomic_write(staging / chunk_digest[7:], data)


def _publish_chunk(staged, final):
    try:
        _durable_mkdir(final.parent)
        os.replace(staged, final)
        _sync_directory(final.parent)
        _sync_directory(final.parent.parent)
        _sync_directory(Path(staged).parent)
    except OSError as exc:
        fail("io_error", f"cannot publish artifact chunk {final}: {exc}")


def _object_dict(conn, row):
    chunks = conn.execute(
        "SELECT ordinal, chunk_sha256, byte_length FROM artifact_chunks WHERE sha256=? ORDER BY ordinal",
        (row["sha256"],),
    ).fetchall()
    return {
        "sha256": row["sha256"], "byte_length": row["byte_length"], "chunk_size": row["chunk_size"],
        "chunk_count": row["chunk_count"], "content_type": row["content_type"],
        "retention_class": row["retention_class"], "uploader_did": row["uploader_did"],
        "created_at_ms": row["created_at_ms"],
        "chunks": [{"ordinal": c["ordinal"], "sha256": c["chunk_sha256"], "byte_length": c["byte_length"]} for c in chunks],
    }


def _object_row(conn, sha256):
    _hex_digest(sha256)
    row = conn.execute("SELECT * FROM artifact_objects WHERE sha256=?", (sha256,)).fetchone()
    if row is None:
        fail("artifact_not_found", f"artifact {sha256} does not exist", sha256=sha256)
    return row


def object_manifest(conn, sha256):
    return _object_dict(conn, _object_row(conn, sha256))


def put_stream(conn, state_dir, stream, *, expected_sha256=None, expected_size=None, content_type=DEFAULT_CONTENT_TYPE,
               retention_class=DEFAULT_RETENTION, uploader_did=LOCAL_ACTOR, chunk_size=MAX_CHUNK_BYTES,
               origin_upload_id=None):
    """Commit raw content and optional multipart provenance atomically.

    An origin is an internal multipart claim, never caller-supplied metadata on
    a manifest. Raw CAS imports without such provenance cannot become typed
    artifact versions merely because their bytes happen to match.
    """
    if expected_sha256 is not None:
        _hex_digest(expected_sha256)
    if expected_size is not None and (isinstance(expected_size, bool) or not isinstance(expected_size, int) or expected_size < 0):
        fail("invalid_size", "expected_size must be a non-negative integer", expected_size=expected_size)
    _check_chunk_size(chunk_size)
    for label, value in (("content_type", content_type), ("retention_class", retention_class), ("uploader_did", uploader_did)):
        if not isinstance(value, str) or not value:
            fail("validation_error", f"{label} must be a non-empty string", field=label)
    staging = Path(state_dir) / "cas" / "staging" / uuid.uuid4().hex
    whole, total, chunks, publish = hashlib.sha256(), 0, [], {}
    try:
        for ordinal, data in enumerate(iter_chunks(stream, chunk_size)):
            chunk_digest = digest_bytes(data)
            if chunk_digest not in publish and not _existing_chunk_ok(state_dir, chunk_digest, len(data)):
                _stage_chunk(staging, chunk_digest, data)
                publish[chunk_digest] = (staging / chunk_digest[7:], _chunk_path(state_dir, chunk_digest))
            whole.update(data)
            total += len(data)
            chunks.append((ordinal, chunk_digest, len(data)))
        if expected_size is not None and total != expected_size:
            code = "truncated_content" if total < expected_size else "content_size_mismatch"
            fail(code, f"stream length {total} does not match expected {expected_size}", expected_size=expected_size, actual_size=total)
        content_sha256 = "sha256:" + whole.hexdigest()
        if expected_sha256 is not None and content_sha256 != expected_sha256:
            fail("digest_mismatch", "stream digest does not match expected_sha256", expected_sha256=expected_sha256, actual_sha256=content_sha256)
        for staged, final in publish.values():
            _publish_chunk(staged, final)
        with write_tx(conn):
            existing = conn.execute("SELECT * FROM artifact_objects WHERE sha256=?", (content_sha256,)).fetchone()
            if existing is not None:
                if origin_upload_id is not None and conn.execute(
                    "SELECT 1 FROM artifact_object_origins WHERE sha256=?", (content_sha256,)
                ).fetchone() is None:
                    fail("retention_conflict", "unowned raw CAS content cannot acquire a multipart publication claim")
                return _object_dict(conn, existing)
            if origin_upload_id is not None:
                origin = conn.execute(
                    "SELECT expected_sha256,content_type,retention_class,uploader_did FROM artifact_uploads "
                    "WHERE upload_id=? AND prepared_sha256=?", (origin_upload_id, content_sha256)
                ).fetchone()
                if origin is None or (origin["content_type"], origin["retention_class"], origin["uploader_did"]) != (
                    content_type, retention_class, uploader_did
                ):
                    fail("retention_conflict", "multipart origin does not match the prepared raw object policy")
            now = now_ms(conn)
            conn.execute(
                "INSERT INTO artifact_objects(sha256,byte_length,chunk_size,chunk_count,content_type,retention_class,uploader_did,created_at_ms) VALUES (?,?,?,?,?,?,?,?)",
                (content_sha256, total, chunk_size, len(chunks), content_type, retention_class, uploader_did, now),
            )
            for ordinal, chunk_digest, size in chunks:
                conn.execute(
                    "INSERT INTO artifact_chunks(sha256,ordinal,chunk_sha256,byte_length) VALUES (?,?,?,?)",
                    (content_sha256, ordinal, chunk_digest, size),
                )
            if origin_upload_id is not None:
                conn.execute("INSERT INTO artifact_object_origins(sha256,upload_id) VALUES (?,?)",
                             (content_sha256, origin_upload_id))
            row = conn.execute("SELECT * FROM artifact_objects WHERE sha256=?", (content_sha256,)).fetchone()
            return _object_dict(conn, row)
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def put_file(conn, state_dir, path, **kwargs):
    path = Path(path)
    try:
        if not path.is_file():
            fail("file_not_found", f"artifact source not found: {path}")
        expected_size = kwargs.pop("expected_size", None)
        if expected_size is None:
            expected_size = path.stat().st_size
        handle = path.open("rb")
    except OSError as exc:
        fail("io_error", f"cannot read artifact source {path}: {exc}")
    with handle:
        return put_stream(conn, state_dir, handle, expected_size=expected_size, **kwargs)


def _read_chunk(state_dir, chunk_digest, size):
    path = _chunk_path(state_dir, chunk_digest)
    if not path.is_file():
        fail("artifact_missing", "artifact chunk is missing from the store", chunk_sha256=chunk_digest)
    try:
        data = path.read_bytes()
    except OSError as exc:
        fail("io_error", f"cannot read artifact chunk {chunk_digest}: {exc}", chunk_sha256=chunk_digest)
    if len(data) != size or digest_bytes(data) != chunk_digest:
        fail("artifact_corrupt", "artifact chunk failed length/digest verification", chunk_sha256=chunk_digest)
    return data


def iter_artifact(conn, state_dir, sha256):
    manifest = object_manifest(conn, sha256)
    whole, total = hashlib.sha256(), 0
    for index, chunk in enumerate(manifest["chunks"]):
        if chunk["ordinal"] != index:
            fail("artifact_corrupt", "artifact chunk ordinals are not contiguous", sha256=sha256)
        data = _read_chunk(state_dir, chunk["sha256"], chunk["byte_length"])
        whole.update(data)
        total += len(data)
        yield data
    if total != manifest["byte_length"] or "sha256:" + whole.hexdigest() != sha256:
        fail("artifact_corrupt", "artifact content does not match its content address", sha256=sha256)


def read_page(conn, state_dir, sha256, *, offset=0, length=MAX_CHUNK_BYTES):
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
        fail("invalid_page", "offset must be a non-negative integer", offset=offset)
    if isinstance(length, bool) or not isinstance(length, int) or length < 1 or length > MAX_CHUNK_BYTES:
        fail("invalid_page", f"length must be an integer in 1..{MAX_CHUNK_BYTES}", length=length)
    end, pos, out = offset + length, 0, bytearray()
    for data in iter_artifact(conn, state_dir, sha256):
        if pos >= end:
            break
        if pos + len(data) > offset:
            out.extend(data[max(0, offset - pos):min(len(data), end - pos)])
        pos += len(data)
    return bytes(out)


def extract_to(conn, state_dir, sha256, dest):
    dest, tmp = Path(dest), None
    try:
        dest.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=str(dest.parent))
        with os.fdopen(fd, "wb") as handle:
            for data in iter_artifact(conn, state_dir, sha256):
                handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        # Linking publishes atomically without replacing a pre-existing file.
        os.link(tmp, dest)
        _sync_directory(dest.parent)
    except FileExistsError as exc:
        if dest.exists():
            fail("export_exists", "artifact extraction refuses to replace an existing path", path=str(dest))
        fail("io_error", f"cannot extract artifact to {dest}: {exc}")
    except OSError as exc:
        fail("io_error", f"cannot extract artifact to {dest}: {exc}")
    finally:
        if tmp is not None:
            try:
                os.unlink(tmp)
            except OSError:
                pass
    return {"sha256": sha256, "path": str(dest)}


def verify_artifact(conn, state_dir, sha256):
    total = 0
    for data in iter_artifact(conn, state_dir, sha256):
        total += len(data)
    return {"sha256": sha256, "verified": True, "byte_length": total}


def freeze_output(conn, state_dir, node_id, name, sha256):
    _hex_digest(sha256)
    if not isinstance(name, str) or not name or name != name.strip():
        fail("validation_error", "output name must be a non-empty trimmed string", name=name)
    with write_tx(conn):
        now = now_ms(conn)
        node = conn.execute("SELECT outputs_json FROM nodes WHERE id=?", (node_id,)).fetchone()
        if node is None:
            fail("node_not_found", f"node {node_id} does not exist", node_id=node_id)
        if conn.execute("SELECT 1 FROM artifact_objects WHERE sha256=?", (sha256,)).fetchone() is None:
            fail("artifact_not_found", f"artifact {sha256} does not exist", sha256=sha256)
        frozen = conn.execute("SELECT sha256 FROM frozen_outputs WHERE node_id=? AND name=?", (node_id, name)).fetchone()
        if frozen is not None:
            if frozen["sha256"] != sha256:
                fail("output_frozen", f"output {name} on {node_id} is frozen at {frozen['sha256']}", node_id=node_id, name=name, frozen_sha256=frozen["sha256"])
            return {"node_id": node_id, "name": name, "sha256": sha256, "already_frozen": True}
        outputs = json.loads(node["outputs_json"])
        conn.execute("INSERT INTO frozen_outputs(node_id,name,sha256,frozen_at_ms) VALUES (?,?,?,?)", (node_id, name, sha256, now))
        outputs[name] = sha256
        conn.execute("UPDATE nodes SET outputs_json=?, updated_at_ms=? WHERE id=?", (json.dumps(outputs), now, node_id))
        conn.execute(
            "INSERT INTO node_events(node_id,event_type,actor,from_state,to_state,fence_token,detail_json,created_at_ms) VALUES (?,?,?,?,?,?,?,?)",
            (node_id, "output_frozen", LOCAL_ACTOR, None, None, None, json.dumps({"name": name, "sha256": sha256}), now),
        )
        return {"node_id": node_id, "name": name, "sha256": sha256, "already_frozen": False}


def list_outputs(conn, node_id):
    rows = conn.execute("SELECT name, sha256, frozen_at_ms FROM frozen_outputs WHERE node_id=? ORDER BY name", (node_id,)).fetchall()
    return [dict(r) for r in rows]
