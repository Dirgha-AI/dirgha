"""Rewind-to-message: ``thread/fork`` at a message boundary."""

from __future__ import annotations

import io

import pytest

pytest.importorskip("pydantic")
pytest.importorskip("yaml")
pytest.importorskip("httpx")
pytest.importorskip("loguru")

from app_server import AppServer, ArtifactStore  # noqa: E402

INITIALIZE_PARAMS = {
    "protocolVersion": "1.0",
    "clientInfo": {"name": "dirgha-test", "version": "1", "surface": "desktop"},
}


@pytest.fixture()
def server(tmp_path):
    app = AppServer(
        ArtifactStore(tmp_path / "artifacts"),
        io.StringIO(),
        state_dir=tmp_path / "state",
    )
    try:
        yield app
    finally:
        app.close()


def rpc(server, method, params=None):
    response = server.handle_request(
        {
            "jsonrpc": "2.0",
            "id": method,
            "method": method,
            "params": params or {},
        }
    )
    assert response is not None
    assert "error" not in response, response
    return response["result"]


def test_thread_fork_at_a_message_boundary_keeps_only_the_earlier_messages(server, tmp_path):
    rpc(server, "initialize", INITIALIZE_PARAMS)
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    project = rpc(
        server,
        "project/add",
        {"path": str(workspace), "displayName": "rewind", "trustState": "trusted"},
    )["project"]
    thread = rpc(
        server,
        "thread/start",
        {
            "projectId": project["id"],
            "title": "long conversation",
            "workspacePath": str(workspace),
        },
    )["thread"]
    store = server._upstream._application.session_store
    for text in ("first", "second", "third", "fourth"):
        store.append_message(thread["id"], "user", text)

    rewound = rpc(
        server,
        "thread/fork",
        {"threadId": thread["id"], "title": "rewound", "fromMessageIndex": 2},
    )["thread"]
    branch = store.get_session(rewound["id"])
    assert [message.content for message in branch.messages] == ["first", "second"]

    whole = rpc(
        server, "thread/fork", {"threadId": thread["id"], "title": "all"}
    )["thread"]
    assert len(store.get_session(whole["id"]).messages) == 4
