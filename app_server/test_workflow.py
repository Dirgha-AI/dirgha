import json

import pytest

from app_server import AppServer, ArtifactStore


@pytest.fixture()
def store(tmp_path):
    return ArtifactStore(tmp_path / "artifacts")


def run_workflow(store):
    server = AppServer(store, io.StringIO())
    seen: list[tuple[str, dict]] = []
    snapshot = server._workflow(
        {
            "threadId": "thread-1",
            "kind": "paper2code",
            "sourceType": "requirement",
            "source": "Build a parser for the Dirgha IR",
        },
        lambda method, payload: seen.append((method, payload)),
    )
    return server, seen, snapshot


import io  # noqa: E402


def test_workflow_start_emits_lifecycle_and_artifact(store):
    server, seen, snapshot = run_workflow(store)
    methods = [m for m, _ in seen]
    assert methods == [
        "workflow.started",
        "workflow.updated",
        "workflow.updated",
        "workflow.updated",
        "artifact.created",
        "workflow.completed",
    ]
    started = seen[0][1]["payload"]["workflow"]
    assert started["status"] == "running" and started["attempt"] == 1
    completed = seen[-1][1]["payload"]["workflow"]
    assert completed["status"] == "completed"
    assert completed["progressCurrent"] == completed["progressTotal"] == 3

    artifact = snapshot["artifacts"][0]
    assert artifact["workflowRunId"] == completed["id"]
    assert artifact["turnId"] == completed["turnId"]
    # The artifact went through the store: readable, versioned.
    read = server.handle_request(
        {"jsonrpc": "2.0", "id": 1, "method": "artifact/read",
         "params": {"artifactId": artifact["id"]}}
    )
    assert "Paper2Code brief" in read["result"]["content"]
    assert read["result"]["artifact"]["version"] == 1
    listed = server.handle_request(
        {"jsonrpc": "2.0", "id": 2, "method": "artifact/list",
         "params": {"threadId": "thread-1"}}
    )
    assert [a["id"] for a in listed["result"]["artifacts"]] == [artifact["id"]]


def test_workflow_start_requires_thread(store):
    server = AppServer(store, io.StringIO())
    with pytest.raises(Exception):
        server._workflow({"kind": "paper2code"}, lambda m, p: None)


def test_workflow_notifications_travel_over_stdio(store, capsys):
    server = AppServer(store, sys.stdout)
    request = {"jsonrpc": "2.0", "id": 7, "method": "workflow/start",
               "params": {"threadId": "t1", "kind": "paper2code", "source": "demo run",
                          "sourceType": "requirement"}}
    server.serve(io.StringIO(json.dumps(request) + "\n"))
    lines = [json.loads(line) for line in capsys.readouterr().out.strip().splitlines()]
    notifications = [line for line in lines if "method" in line]
    assert [n["method"] for n in notifications][0] == "workflow.started"
    assert notifications[-1]["method"] == "workflow.completed"
    # The request itself still gets exactly one response.
    responses = [line for line in lines if "id" in line]
    assert [r["id"] for r in responses] == [7]


import sys  # noqa: E402
