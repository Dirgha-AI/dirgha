import hashlib
from .db import fail, now_ms, write_tx
MAX_CHUNK_BYTES = 1024 * 1024
class BoundedSpool:
    def __init__(self, max_bytes):
        if isinstance(max_bytes, bool) or not isinstance(max_bytes, int) or max_bytes < 1: fail("invalid_spool_limit", "spool limit must be a positive integer", max_bytes=max_bytes)
        self.max_bytes, self.buf = max_bytes, bytearray()
    def append(self, data):
        if len(self.buf) + len(data) > self.max_bytes: fail("spool_backpressure", "bounded spool is full; drain before the producer continues", used=len(self.buf), max_bytes=self.max_bytes)
        self.buf.extend(data)
    def drain(self): data = bytes(self.buf); self.buf.clear(); return data
def iter_chunks(stream, chunk_size=MAX_CHUNK_BYTES):
    if isinstance(chunk_size, bool) or not isinstance(chunk_size, int) or chunk_size < 1 or chunk_size > MAX_CHUNK_BYTES: fail("invalid_chunk_size", f"chunk_size must be an integer in 1..{MAX_CHUNK_BYTES}", chunk_size=chunk_size)
    ordinal = 0
    while True:
        data = stream.read(chunk_size)
        if not data: break
        if not isinstance(data, (bytes, bytearray)): fail("invalid_stream", "stream must yield bytes")
        if len(data) > chunk_size: fail("chunk_oversize", "stream returned more than chunk_size bytes", bytes=len(data), chunk_size=chunk_size)
        yield ordinal, bytes(data); ordinal += 1
def _upload(conn, data, retention_class):
    digest = hashlib.sha256(data).hexdigest(); conn.execute("INSERT OR IGNORE INTO artifacts(chunk_sha256,bytes,data,tier_uri,retention_class,created_at_ms) VALUES (?,?,?,?,?,?)", ("sha256:" + digest, len(data), data, f"tiered://private-durable/{digest}", retention_class, now_ms(conn)))
    return "sha256:" + digest
def store_stream(conn, stream, *, root_dag_id, retention_class="mission-evidence", chunk_size=MAX_CHUNK_BYTES, spool_limit=2 * MAX_CHUNK_BYTES, receipt_cb=None):
    spool = BoundedSpool(spool_limit); whole, total, chunks = hashlib.sha256(), 0, []
    with write_tx(conn):
        for ordinal, data in iter_chunks(stream, chunk_size):
            chunk_sha256 = _upload(conn, data, retention_class)
            whole.update(data); total += len(data)
            chunks.append({"sha256": chunk_sha256, "bytes": len(data), "ordinal": ordinal})
            spool.append(data); spool.drain()
        if total == 0: fail("empty_stream", "stream must contain at least one byte")
        content_sha256 = "sha256:" + whole.hexdigest()
        if receipt_cb is not None:
            try: receipt_cb({"content_sha256": content_sha256, "bytes": total, "chunks": chunks})
            except Exception as exc: fail("receipt_failed", f"stream receipt failed: {exc}")
    return {"content_sha256": content_sha256, "bytes": total, "chunks": chunks, "tier_uri": f"tiered://private-durable/{whole.hexdigest()}", "chunk_count": len(chunks)}
def read_stream(conn, chunks, *, offset=0, length=MAX_CHUNK_BYTES):
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0: fail("invalid_page", "offset must be a non-negative integer", offset=offset)
    if isinstance(length, bool) or not isinstance(length, int) or length < 1 or length > MAX_CHUNK_BYTES: fail("invalid_page", f"length must be an integer in 1..{MAX_CHUNK_BYTES}", length=length)
    end, pos, out = offset + length, 0, bytearray()
    for chunk in sorted(chunks, key=lambda c: c["ordinal"]):
        size = chunk["bytes"]
        if pos >= end: break
        if pos + size <= offset: pos += size; continue
        row = conn.execute("SELECT data FROM artifacts WHERE chunk_sha256=?", (chunk["sha256"],)).fetchone()
        if row is None: fail("artifact_missing", f"artifact chunk {chunk['sha256']} is missing", chunk=chunk["sha256"])
        data = bytes(row["data"])
        if "sha256:" + hashlib.sha256(data).hexdigest() != chunk["sha256"]: fail("artifact_corrupt", f"artifact chunk {chunk['sha256']} failed digest check", chunk=chunk["sha256"])
        start, stop = max(0, offset - pos), min(size, end - pos)
        out.extend(data[start:stop]); pos += size
    if len(out) > length: fail("page_oversize", "paged read exceeded its bound")
    return bytes(out)
