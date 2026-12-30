import hashlib, io, json, os, sqlite3, subprocess, sys
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
sys.path.insert(0, str(SRC))

from dag_ctl import cas, db  # noqa: E402
from dag_ctl.db import DagError  # noqa: E402

REPO = "00000000-0000-4000-8000-000000000001"
IMAGE = "a" * 64
MIB = 1024 * 1024


def node_doc(node_id="cas.node", path="cas/out/"):
    return {
        "id": node_id, "title": "CAS output node", "kind": "build", "inputs": {},
        "outputs": {}, "depends_on": [], "lease_scope_paths": [{"repo_id": REPO, "path": path}],
        "owner_kind": "crew", "priority": "P1", "wave": "A", "state": "queued",
        "expected_outputs": ["diff"], "execution": {"image_sha256": IMAGE, "argv": ["x"], "egress_allowlist": []},
    }


def run_cli(state_dir, *args, stdin=None):
    env = {**os.environ, "PYTHONPATH": str(SRC)}
    proc = subprocess.run([sys.executable, "-m", "dag_ctl", "--state-dir", str(state_dir), "--json", *args], input=stdin, capture_output=True, env=env)
    return proc.returncode, (json.loads(proc.stdout) if proc.stdout.strip() else None)


def ok(state_dir, *args, stdin=None):
    code, payload = run_cli(state_dir, *args, stdin=stdin)
    assert code == 0 and payload and payload["ok"] is True, payload
    return payload["result"]


def err(state_dir, *args, stdin=None):
    code, payload = run_cli(state_dir, *args, stdin=stdin)
    assert code != 0 and payload and payload["ok"] is False, payload
    return payload["error"]


def add_node(state_dir, tmp_path, doc):
    file = tmp_path / f"{doc['id']}.json"
    file.write_text(json.dumps(doc), encoding="utf-8")
    return ok(state_dir, "node", "add", "--file", str(file))


def chunk_files(state_dir):
    root = Path(state_dir) / "cas" / "chunks"
    return sorted(p for p in root.rglob("*") if p.is_file()) if root.exists() else []


def temp_files(state_dir):
    root = Path(state_dir) / "cas"
    return sorted(p for p in root.rglob(".tmp-*")) if root.exists() else []


def staging_entries(state_dir):
    root = Path(state_dir) / "cas" / "staging"
    return sorted(root.rglob("*")) if root.exists() else []


def digest(data):
    return "sha256:" + hashlib.sha256(data).hexdigest()


def count_objects(state_dir):
    conn = sqlite3.connect(str(state_dir / "db"))
    try:
        return conn.execute("SELECT COUNT(*) FROM artifact_objects").fetchone()[0]
    finally:
        conn.close()


class TrackingStream(io.BytesIO):
    def __init__(self, data):
        super().__init__(data)
        self.requests = []

    def read(self, size=-1):
        self.requests.append(size)
        return super().read(size)


class FailingStream:
    def __init__(self, first):
        self.first, self.done = first, False

    def read(self, size):
        if self.done:
            raise RuntimeError("producer dropped")
        self.done = True
        return self.first


@pytest.fixture()
def state(tmp_path):
    state_dir = tmp_path / "state"
    assert ok(state_dir, "db", "init")["schema_version"] >= 5
    return state_dir


@pytest.fixture()
def conn(state):
    connection = db.open_db(state)
    yield connection
    connection.close()


def test_streamed_put_get_roundtrip_in_bounded_chunks(state, conn):
    data = bytes((i * 37 + i // 251) % 256 for i in range(2 * MIB + 12345))
    stream = TrackingStream(data)
    put = cas.put_stream(conn, state, stream)
    assert put["sha256"] == digest(data) and put["byte_length"] == len(data) and put["chunk_count"] == 3
    assert stream.requests and max(stream.requests) == MIB and all(size <= MIB for size in stream.requests)
    assert [c["ordinal"] for c in put["chunks"]] == [0, 1, 2]
    assert b"".join(cas.iter_artifact(conn, state, put["sha256"])) == data
    assert cas.read_page(conn, state, put["sha256"], offset=5, length=11) == data[5:16]
    assert cas.read_page(conn, state, put["sha256"], offset=len(data) - 3, length=10) == data[-3:]
    assert cas.verify_artifact(conn, state, put["sha256"])["byte_length"] == len(data)
    assert not temp_files(state)


def test_chunk_and_object_dedup(state, conn):
    first = b"A" * 8 + b"B" * 8
    a = cas.put_stream(conn, state, io.BytesIO(first), chunk_size=8)
    again = cas.put_stream(conn, state, io.BytesIO(first), chunk_size=8)
    assert a["sha256"] == again["sha256"] and a["chunks"] == again["chunks"]
    assert len(chunk_files(state)) == 2 and count_objects(state) == 1
    second = b"A" * 8 + b"C" * 8
    b = cas.put_stream(conn, state, io.BytesIO(second), chunk_size=8)
    assert b["chunks"][0]["sha256"] == a["chunks"][0]["sha256"] and len(chunk_files(state)) == 3
    assert count_objects(state) == 2
    assert b"".join(cas.iter_artifact(conn, state, b["sha256"])) == second


def test_repeated_identical_chunks_in_one_upload(state, conn):
    data = b"A" * 16
    put = cas.put_stream(conn, state, io.BytesIO(data), chunk_size=8)
    assert put["chunk_count"] == 2 and len(chunk_files(state)) == 1
    assert b"".join(cas.iter_artifact(conn, state, put["sha256"])) == data
    assert not temp_files(state) and not staging_entries(state)


def test_atomic_writes_leave_no_temp_files_and_failed_stream_is_invisible(state, conn):
    with pytest.raises(RuntimeError):
        cas.put_stream(conn, state, FailingStream(b"partial-chunk"[:8]), chunk_size=8)
    assert count_objects(state) == 0 and chunk_files(state) == [] and not temp_files(state) and not staging_entries(state)
    assert cas.object_manifest(conn, cas.put_stream(conn, state, io.BytesIO(b"complete"[:8]), chunk_size=8)["sha256"])["byte_length"] == 8
    assert not temp_files(state) and not staging_entries(state)


def test_concurrent_identical_puts_are_safe(state):
    data = bytes(range(256)) * 1000

    def worker():
        connection = db.open_db(state)
        try:
            return cas.put_stream(connection, state, io.BytesIO(data))
        finally:
            connection.close()

    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda _: worker(), range(4)))
    assert {r["sha256"] for r in results} == {digest(data)}
    connection = db.open_db(state)
    try:
        assert b"".join(cas.iter_artifact(connection, state, digest(data))) == data
        assert connection.execute("SELECT COUNT(*) FROM artifact_objects").fetchone()[0] == 1
    finally:
        connection.close()
    assert not temp_files(state) and not staging_entries(state)


def test_truncated_and_mismatched_content_rejected(state, conn, tmp_path):
    def error_for(stream, **kwargs):
        with pytest.raises(DagError) as exc:
            cas.put_stream(conn, state, stream, **kwargs)
        return exc.value

    assert error_for(io.BytesIO(b"0123456789"), expected_size=20).code == "truncated_content"
    assert error_for(io.BytesIO(b"0123456789"), expected_size=5).code == "content_size_mismatch"
    assert error_for(io.BytesIO(b"0123456789"), expected_sha256=digest(b"other")).code == "digest_mismatch"
    assert error_for(io.BytesIO(b"0123456789"), chunk_size=0).code == "invalid_chunk_size"
    assert error_for(io.BytesIO(b"0123456789"), chunk_size=MIB + 1).code == "invalid_chunk_size"
    assert error_for(io.BytesIO(b"0123456789"), expected_sha256="sha256:ZZZ").code == "invalid_digest"
    assert error_for(io.BytesIO(b"0123456789"), expected_size=-1).code == "invalid_size"
    assert error_for(io.StringIO("text")).code == "invalid_stream"
    assert count_objects(state) == 0
    source = tmp_path / "truncated.bin"
    source.write_bytes(b"0123456789")
    with pytest.raises(DagError) as exc:
        cas.put_file(conn, state, source, expected_size=20)
    assert exc.value.code == "truncated_content" and count_objects(state) == 0
    error = err(state, "artifact", "put", "--file", str(source), "--size", "20")
    assert error["code"] == "truncated_content" and count_objects(state) == 0 and chunk_files(state) == []


def test_corrupt_or_missing_chunk_rejected_on_read(state, conn):
    put = cas.put_stream(conn, state, io.BytesIO(bytes(range(20))), chunk_size=8)
    files = chunk_files(state)
    assert len(files) == 3
    files[0].write_bytes(b"short")
    with pytest.raises(DagError) as exc:
        cas.read_page(conn, state, put["sha256"])
    assert exc.value.code == "artifact_corrupt"
    same_length = b"y" * len(files[1].read_bytes())
    files[1].write_bytes(same_length)
    repaired = cas.put_stream(conn, state, io.BytesIO(bytes(range(20))), chunk_size=8)
    assert repaired["sha256"] == put["sha256"]
    assert b"".join(cas.iter_artifact(conn, state, put["sha256"])) == bytes(range(20))
    files[0].unlink()
    with pytest.raises(DagError) as exc:
        cas.verify_artifact(conn, state, put["sha256"])
    assert exc.value.code == "artifact_missing"


def test_frozen_output_immutability(state, conn, tmp_path):
    add_node(state, tmp_path, node_doc())
    first = cas.put_stream(conn, state, io.BytesIO(b"first"))
    second = cas.put_stream(conn, state, io.BytesIO(b"second"))
    frozen = cas.freeze_output(conn, state, "cas.node", "diff", first["sha256"])
    assert frozen["sha256"] == first["sha256"] and frozen["already_frozen"] is False
    again = cas.freeze_output(conn, state, "cas.node", "diff", first["sha256"])
    assert again["already_frozen"] is True
    with pytest.raises(DagError) as exc:
        cas.freeze_output(conn, state, "cas.node", "diff", second["sha256"])
    assert exc.value.code == "output_frozen" and exc.value.details["frozen_sha256"] == first["sha256"]
    show = ok(state, "node", "show", "cas.node")
    assert show["node"]["outputs"] == {"diff": first["sha256"]}
    assert [e["event_type"] for e in show["events"]] == ["imported", "output_frozen"]
    assert cas.freeze_output(conn, state, "cas.node", "log", second["sha256"])["name"] == "log"
    for statement in ("UPDATE frozen_outputs SET sha256=?", "DELETE FROM frozen_outputs"):
        with pytest.raises(sqlite3.IntegrityError):
            conn.execute(statement, (second["sha256"],) if "UPDATE" in statement else ())
    with pytest.raises(DagError) as exc:
        cas.freeze_output(conn, state, "cas.node", "missing", digest(b"absent"))
    assert exc.value.code == "artifact_not_found"
    with pytest.raises(DagError) as exc:
        cas.freeze_output(conn, state, "no.such.node", "diff", first["sha256"])
    assert exc.value.code == "node_not_found"


def test_cli_artifact_put_get_and_freeze_flow(state, tmp_path):
    add_node(state, tmp_path, node_doc())
    data = b"line one\nline two\n" * 100
    source = tmp_path / "unit.log"
    source.write_bytes(data)
    put = ok(state, "artifact", "put", "--file", str(source), "--content-type", "text/plain")
    assert put["sha256"] == digest(data) and put["content_type"] == "text/plain"
    assert ok(state, "artifact", "stat", put["sha256"])["chunk_count"] == 1
    assert ok(state, "artifact", "verify", put["sha256"])["verified"] is True
    out = tmp_path / "copy.log"
    assert ok(state, "artifact", "get", put["sha256"], "--out", str(out))["sha256"] == put["sha256"]
    assert out.read_bytes() == data
    page = ok(state, "artifact", "get", put["sha256"], "--page", "--offset", "9", "--length", "8")
    assert bytes.fromhex(page["data_hex"]) == data[9:17]
    assert ok(state, "artifact", "freeze", "--node", "cas.node", "--name", "diff", "--sha256", put["sha256"])["sha256"] == put["sha256"]
    assert ok(state, "artifact", "outputs", "--node", "cas.node")["outputs"][0]["name"] == "diff"
    piped = ok(state, "artifact", "put", "--file", "-", stdin=b"streamed stdin")
    assert piped["sha256"] == digest(b"streamed stdin")
    assert err(state, "artifact", "get", put["sha256"])["code"] == "validation_error"
    assert err(state, "artifact", "stat", "sha256:" + "0" * 64)["code"] == "artifact_not_found"
    assert err(state, "artifact", "put", "--file", str(tmp_path / "absent"))["code"] == "file_not_found"
    blocker = tmp_path / "blocker"
    blocker.write_bytes(b"x")
    assert err(state, "artifact", "get", put["sha256"], "--out", str(blocker / "child"))["code"] == "io_error"


def test_invalid_digest_and_page_bounds(state, conn):
    put = cas.put_stream(conn, state, io.BytesIO(b"bounds"))
    for kwargs in ({"offset": -1}, {"length": 0}, {"length": MIB + 1}):
        with pytest.raises(DagError) as exc:
            cas.read_page(conn, state, put["sha256"], **kwargs)
        assert exc.value.code == "invalid_page"
    for bad in ("not-a-digest", "sha256:ABC", "sha256:" + "g" * 64):
        with pytest.raises(DagError) as exc:
            cas.object_manifest(conn, bad)
        assert exc.value.code == "invalid_digest"
