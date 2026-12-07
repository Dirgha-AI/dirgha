import base64
import io
import json

import pytest

from app_server import AppServer, ArtifactStore, RpcError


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


def test_write_roundtrips_http_source_url_metadata(store):
    record = put(
        store,
        name="shot.png",
        media_type="image/png",
        content=b"\x89PNG\r\n",
        metadata={"sourceUrl": "https://example.com/page?q=1"},
    )
    assert record["metadata"] == {"sourceUrl": "https://example.com/page?q=1"}
    listed = store.list("thread-1")
    assert listed[0]["metadata"]["sourceUrl"] == "https://example.com/page?q=1"
    read = store.read("art-1")
    assert read["artifact"]["metadata"]["sourceUrl"] == "https://example.com/page?q=1"


@pytest.mark.parametrize(
    "bad_url",
    ["javascript:alert(1)", "data:text/html;base64,eA==", "about:blank", "", 42, None],
)
def test_write_omits_non_http_source_url_metadata(store, bad_url):
    record = put(
        store,
        name="shot.png",
        media_type="image/png",
        content=b"\x89PNG\r\n",
        metadata={"sourceUrl": bad_url, "keep": "yes"},
    )
    assert record["metadata"] == {"keep": "yes"}
    assert store.list("thread-1")[0]["metadata"] == {"keep": "yes"}


def test_server_initialize_and_roundtrip(store):
    sink = io.StringIO()
    server = AppServer(store, sink)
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
    server = AppServer(store, io.StringIO())
    missing = server.handle_request(
        {"jsonrpc": "2.0", "id": 9, "method": "artifact/read", "params": {"artifactId": "ghost"}}
    )
    assert missing["error"]["code"] == -32602
    unknown = server.handle_request({"jsonrpc": "2.0", "id": 10, "method": "nope"})
    assert unknown["error"]["code"] == -32601
    bad_id = server.handle_request(
        {"jsonrpc": "2.0", "id": 11, "method": "artifact/list", "params": {"threadId": "../etc"}}
    )
    assert bad_id["error"]["code"] == -32602


def test_serve_loop_line_framing(store, capsys):
    server = AppServer(store, sys.stdout)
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


import sys  # noqa: E402  (used by the serve-loop test above)
