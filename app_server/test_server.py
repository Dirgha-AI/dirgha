import base64
import io
import json
import os
import subprocess
import sys
from pathlib import Path

import pytest

from app_server import AppServer, ArtifactStore, PluginCatalog, RpcError
from app_server.errors import UNSUPPORTED_METHOD_CODE
from app_server.server import RUNTIME_METHODS, UNSUPPORTED_METHODS, UPSTREAM_METHODS


@pytest.fixture()
def store(tmp_path):
    return ArtifactStore(tmp_path / "artifacts")


def put(store, **overrides):
    return store.write(
        overrides.pop("thread_id", "thread-1"),
        overrides.pop("artifact_id", "art-1"),
        overrides.pop("name", "result.html"),
        overrides.pop("media_type", "text/html"),
        overrides.pop("content", b"<p>hello</p>"),
        **overrides,
    )


def test_write_appends_versions_and_list_returns_current(store):
    first = put(store, content=b"<p>v1</p>")
    second = put(store, content=b"<p>v2 longer</p>", workflow_run_id="wf-1")
    assert first["version"] == 1 and second["version"] == 2
    listed = store.list("thread-1")
    assert len(listed) == 1
    assert listed[0]["version"] == 2
    assert [v["version"] for v in listed[0]["versions"]] == [1, 2]


def test_list_filters_by_thread_and_workflow(store):
    put(store, artifact_id="art-a")
    put(store, thread_id="thread-2", artifact_id="art-b", workflow_run_id="wf-9")
    assert [a["id"] for a in store.list("thread-1")] == ["art-a"]
    assert [a["id"] for a in store.list(workflow_run_id="wf-9")] == ["art-b"]


def test_read_latest_text(store):
    put(store)
    result = store.read("art-1")
    assert result["content"] == "<p>hello</p>"
    assert result["truncated"] is False and result["directory"] is False
    assert result["artifact"]["version"] == 1


def test_read_specific_version_and_missing(store):
    put(store, content=b"one")
    put(store, content=b"two")
    assert store.read("art-1", version=1)["content"] == "one"
    with pytest.raises(RpcError):
        store.read("art-1", version=7)
    with pytest.raises(RpcError):
        store.read("art-nope")


def test_read_truncates_at_max_bytes(store):
    put(store, content=b"x" * 40)
    result = store.read("art-1", max_bytes=16)
    assert len(result["content"]) == 16
    assert result["truncated"] is True


def test_read_binary_is_base64(store):
    put(store, name="shot.png", media_type="image/png", content=b"\x89PNG\r\n")
    result = store.read("art-1")
    assert base64.b64decode(result["content"]) == b"\x89PNG\r\n"


def test_read_gltf_model_is_base64(store):
    put(store, name="robot.glb", media_type="model/gltf-binary", content=b"glTF\x02")
    result = store.read("art-1")
    assert base64.b64decode(result["content"]) == b"glTF\x02"


def test_server_initialize_and_roundtrip(store):
    sink = io.StringIO()
    server = AppServer(store, sink, enable_upstream=False)
    response = server.handle_request(
        {"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {}}
    )
    assert response["result"]["protocol"] == "dirgha.rpc"

    put(store, content=b"<p>round</p>", turn_id="turn-1")
    listed = server.handle_request(
        {"jsonrpc": "2.0", "id": 2, "method": "artifact/list", "params": {"threadId": "thread-1"}}
    )
    assert listed["result"]["artifacts"][0]["turnId"] == "turn-1"
    read = server.handle_request(
        {"jsonrpc": "2.0", "id": 3, "method": "artifact/read", "params": {"artifactId": "art-1"}}
    )
    assert read["result"]["content"] == "<p>round</p>"


def test_server_errors_shape(store):
    server = AppServer(store, io.StringIO(), enable_upstream=False)
    missing = server.handle_request(
        {"jsonrpc": "2.0", "id": 9, "method": "artifact/read", "params": {"artifactId": "ghost"}}
    )
    assert missing["error"]["code"] == -32602
    unknown = server.handle_request({"jsonrpc": "2.0", "id": 10, "method": "nope"})
    assert unknown == {
        "jsonrpc": "2.0",
        "id": 10,
        "error": {"code": -32601, "message": "method not found: nope"},
    }
    bad_id = server.handle_request(
        {"jsonrpc": "2.0", "id": 11, "method": "artifact/list", "params": {"threadId": "../etc"}}
    )
    assert bad_id["error"]["code"] == -32602


def test_no_explicitly_unsupported_methods():
    assert UNSUPPORTED_METHODS == frozenset()


@pytest.mark.parametrize("method", sorted(RUNTIME_METHODS | UPSTREAM_METHODS))
def test_unsupported_methods_return_typed_error_without_side_effects(
    store, tmp_path, method
):
    sink = io.StringIO()
    plugins = PluginCatalog(
        tmp_path / "plugins", state_path=tmp_path / "plugins-state.json"
    )
    server = AppServer(store, sink, plugins=plugins, enable_upstream=False)
    private_path = str(tmp_path / "private")
    response = server.handle_request(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": method,
            "params": {
                "path": private_path,
                "sessionId": "private-session",
                "threadId": "private-thread",
            },
        }
    )

    assert response == {
        "jsonrpc": "2.0",
        "id": 1,
        "error": {
            "code": UNSUPPORTED_METHOD_CODE,
            "message": (
                f"UNSUPPORTED_METHOD: {method} — "
                "not implemented by the desktop app-server"
            ),
        },
    }
    serialized = json.dumps(response)
    assert private_path not in serialized
    assert "private-session" not in serialized
    assert "private-thread" not in serialized
    assert not store.root.exists()
    assert not (tmp_path / "plugins-state.json").exists()
    assert list(tmp_path.rglob("*")) == []
    assert sink.getvalue() == ""


@pytest.mark.parametrize("method", ["thread/start", "nope"])
def test_notifications_remain_silent(store, tmp_path, method):
    sink = io.StringIO()
    plugins = PluginCatalog(
        tmp_path / "plugins", state_path=tmp_path / "plugins-state.json"
    )
    server = AppServer(store, sink, plugins=plugins, enable_upstream=False)
    response = server.handle_request(
        {"jsonrpc": "2.0", "method": method, "params": {"path": str(tmp_path)}}
    )
    assert response is None
    assert list(tmp_path.rglob("*")) == []
    assert sink.getvalue() == ""


def test_serve_loop_emits_valid_unsupported_error(store):
    sink = io.StringIO()
    server = AppServer(store, sink, enable_upstream=False)
    request = json.dumps(
        {"jsonrpc": "2.0", "id": 7, "method": "thread/start", "params": {}}
    )
    server.serve(io.StringIO(request + "\n"))
    lines = sink.getvalue().strip().splitlines()
    assert len(lines) == 1
    assert json.loads(lines[0]) == {
        "jsonrpc": "2.0",
        "id": 7,
        "error": {
            "code": UNSUPPORTED_METHOD_CODE,
            "message": (
                "UNSUPPORTED_METHOD: thread/start — "
                "not implemented by the desktop app-server"
            ),
        },
    }


def test_serve_loop_survives_invalid_utf8_frame(store):
    sink = io.StringIO()
    server = AppServer(store, sink, enable_upstream=False)
    raw = (
        b"\xff\xfe\n"
        + json.dumps(
            {"jsonrpc": "2.0", "id": 1, "method": "artifact/list", "params": {}}
        ).encode("utf-8")
        + b"\n"
    )
    server.serve(io.TextIOWrapper(io.BytesIO(raw), encoding="utf-8"))
    frames = [json.loads(line) for line in sink.getvalue().splitlines()]
    assert frames[0]["error"]["code"] == -32700
    assert frames[1]["result"]["artifacts"] == []


def test_invalid_utf8_on_real_stdio_does_not_exit_nonzero(tmp_path):
    root = Path(__file__).resolve().parent.parent
    env = dict(
        os.environ,
        DIRGHA_STATE_DIR=str(tmp_path / "state"),
        DEEPCODE_HOME=str(tmp_path / "home"),
    )
    completed = subprocess.run(
        [sys.executable, "-m", "app_server"],
        input=b"\xff\n",
        cwd=root,
        env=env,
        capture_output=True,
        timeout=60,
    )
    assert "UnicodeDecodeError" not in completed.stderr.decode("utf-8", "replace")
    assert completed.returncode == 0


def test_invalid_utf8_inside_json_param_returns_parse_error_without_dispatch(store):
    sink = io.StringIO()
    server = AppServer(store, sink, enable_upstream=False)
    # Invalid UTF-8 bytes embedded inside an otherwise valid JSON object must be
    # rejected as a JSON-RPC -32700 parse error rather than silently mutated via
    # U+FFFD replacement and dispatched to a handler.
    raw = (
        b'{"jsonrpc":"2.0","id":2,"method":"artifact/list","params":{"threadId":"\xff\xfe\x80"}}\n'
        + json.dumps(
            {"jsonrpc": "2.0", "id": 3, "method": "artifact/list", "params": {}}
        ).encode("utf-8")
        + b"\n"
    )
    server.serve(io.TextIOWrapper(io.BytesIO(raw), encoding="utf-8"))
    frames = [json.loads(line) for line in sink.getvalue().splitlines()]
    assert len(frames) == 2
    assert frames[0]["id"] is None
    assert frames[0]["error"]["code"] == -32700
    assert "UTF-8" in frames[0]["error"]["message"]
    assert frames[1] == {"jsonrpc": "2.0", "id": 3, "result": {"artifacts": []}}


def test_serve_loop_survives_strict_text_stream_without_buffer(store):
    class StrictTextStream:
        def __init__(self, chunks):
            self._chunks = list(chunks)

        def __iter__(self):
            return self

        def __next__(self):
            if not self._chunks:
                raise StopIteration
            return self._chunks.pop(0).decode("utf-8")

    sink = io.StringIO()
    server = AppServer(store, sink, enable_upstream=False)
    server.serve(
        StrictTextStream(
            [
                b"\xff\n",
                json.dumps(
                    {"jsonrpc": "2.0", "id": 5, "method": "artifact/list", "params": {}}
                ).encode("utf-8")
                + b"\n",
            ]
        )
    )
    frames = [json.loads(line) for line in sink.getvalue().splitlines()]
    assert len(frames) == 2
    assert frames[0]["error"]["code"] == -32700
    assert "UTF-8" in frames[0]["error"]["message"]
    assert frames[1] == {"jsonrpc": "2.0", "id": 5, "result": {"artifacts": []}}


def test_serve_loop_rejects_oversized_frame_and_continues(store):
    from app_server.server import MAX_FRAME_BYTES

    sink = io.StringIO()
    server = AppServer(store, sink, enable_upstream=False)
    oversized = b"x" * (MAX_FRAME_BYTES + 128) + b"\n"
    valid = (
        json.dumps(
            {"jsonrpc": "2.0", "id": 9, "method": "artifact/list", "params": {}}
        ).encode("utf-8")
        + b"\n"
    )
    server.serve(io.TextIOWrapper(io.BytesIO(oversized + valid), encoding="utf-8"))
    frames = [json.loads(line) for line in sink.getvalue().splitlines()]
    assert len(frames) == 2
    assert frames[0]["error"]["code"] == -32700
    assert frames[0]["error"]["message"] == "frame too large"
    assert frames[1] == {"jsonrpc": "2.0", "id": 9, "result": {"artifacts": []}}


def test_upstream_real_stdio_survives_ten_invalid_utf8_frames_and_answers_followup(tmp_path):
    root = Path(__file__).resolve().parent.parent
    env = dict(
        os.environ,
        DIRGHA_STATE_DIR=str(tmp_path / "state"),
        DEEPCODE_HOME=str(tmp_path / "home"),
    )
    bad_frames = (
        b"\xff\n" * 5
        + b'{"jsonrpc":"2.0","id":2,"method":"settings/read","params":{"x":"\xff\xfe\x80"}}\n'
        * 5
    )
    followup = (
        json.dumps(
            {"jsonrpc": "2.0", "id": 99, "method": "artifact/list", "params": {}}
        ).encode("utf-8")
        + b"\n"
    )
    completed = subprocess.run(
        [sys.executable, "-m", "app_server"],
        input=bad_frames + followup,
        cwd=root,
        env=env,
        capture_output=True,
        timeout=60,
    )
    assert completed.returncode == 0, completed.stderr.decode("utf-8", "replace")
    assert "UnicodeDecodeError" not in completed.stderr.decode("utf-8", "replace")
    frames = [
        json.loads(line)
        for line in completed.stdout.decode("utf-8").splitlines()
        if line.strip()
    ]
    parse_errors = [
        frame for frame in frames if frame.get("error", {}).get("code") == -32700
    ]
    assert len(parse_errors) == 10
    followup_reply = next(frame for frame in frames if frame.get("id") == 99)
    assert followup_reply["result"]["artifacts"] == []


def test_serve_loop_line_framing(store, capsys):
    server = AppServer(store, sys.stdout, enable_upstream=False)
    requests = "\n".join(
        [
            json.dumps({"jsonrpc": "2.0", "id": 1, "method": "initialize"}),
            "not json",
            json.dumps({"jsonrpc": "2.0", "id": 2, "method": "artifact/list", "params": {}}),
        ]
    )
    server.serve(io.StringIO(requests))
    lines = capsys.readouterr().out.strip().splitlines()
    assert json.loads(lines[0])["result"]["serverInfo"]["name"] == "dirgha-app-server"
    assert json.loads(lines[1])["error"]["code"] == -32700
    assert json.loads(lines[2])["result"]["artifacts"] == []


def test_read_records_sha256_receipt_with_provenance(store):
    import hashlib
    put(store, content=b"<p>receipt</p>")
    result = store.read("art-1")
    receipt = result["receipt"]
    assert receipt["sha256"] == hashlib.sha256(b"<p>receipt</p>").hexdigest()
    assert receipt["artifactId"] == "art-1"
    assert receipt["threadId"] == "thread-1"
    assert receipt["version"] == 1
    assert receipt["name"] == "result.html"
    assert receipt["mediaType"] == "text/html"
    assert receipt["byteSize"] == len(b"<p>receipt</p>")
    assert receipt["storagePath"] == result["artifact"]["versions"][0]["storagePath"]
    recorded = store.root / "thread-1" / "art-1" / "receipts.jsonl"
    lines = [json.loads(line) for line in recorded.read_text().splitlines()]
    assert lines == [receipt]
    assert store.read("art-1")["receipt"] == receipt
    assert len(recorded.read_text().splitlines()) == 1
    put(store, content=b"<p>receipt v2</p>")
    second = store.read("art-1")["receipt"]
    assert second["version"] == 2
    assert second["sha256"] == hashlib.sha256(b"<p>receipt v2</p>").hexdigest()
    assert len(recorded.read_text().splitlines()) == 2
