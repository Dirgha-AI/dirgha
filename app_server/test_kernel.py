import json

import pytest

from app_server import AppServer, ArtifactStore
from app_server.kernel import KernelClient

import io  # noqa: E402


@pytest.fixture()
def store(tmp_path):
    return ArtifactStore(tmp_path / "artifacts")


def test_kernel_client_unavailable_returns_none():
    client = KernelClient(binary="/nonexistent/dirgha-native-host")
    assert client.available is False
    assert client.call("dirgha_gate_check", {}) is None
    client.close()


def test_workflow_records_kernel_verdicts_in_document(store):
    """With the built kernel binary, the artifact shows real gate verdicts."""

    class FakeKernel:
        available = True

        @staticmethod
        def call(tool, arguments):
            assert tool == "dirgha_gate_check"
            return {"ok": True, "data": {"profile": arguments["profile"], "passed": True}}

        def close(self):
            pass

    server = AppServer(store, io.StringIO())
    server._runner._kernel = FakeKernel()
    seen: list[tuple[str, dict]] = []
    snapshot = server._runner.start(
        {"threadId": "thread-1", "kind": "paper2code",
         "sourceType": "requirement", "source": "kernel run"},
        lambda method, payload: seen.append((method, payload)),
    )
    # One gate per stage, plus the codegen output and its verification.
    assert sorted(snapshot["workflow"]["checkpoint"]) == [
        "codegen", "gate:implement", "gate:parse", "gate:verify", "verify",
    ]
    read = server.handle_request(
        {"jsonrpc": "2.0", "id": 1, "method": "artifact/read",
         "params": {"artifactId": snapshot["artifacts"][0]["id"]}}
    )
    content = read["result"]["content"]
    assert "Kernel gate verdicts" in content
    assert "gate:parse" in content and '"passed": true' in content
    assert "Kernel unavailable" not in content


def test_workflow_without_kernel_still_completes(store):
    class NoKernel:
        available = False

        @staticmethod
        def call(tool, arguments):
            return None

        def close(self):
            pass

    server = AppServer(store, io.StringIO())
    server._runner._kernel = NoKernel()
    snapshot = server._runner.start(
        {"threadId": "thread-1", "kind": "paper2code",
         "sourceType": "requirement", "source": "offline run"},
        lambda m, p: None,
    )
    assert snapshot["workflow"]["status"] == "completed"
    # Codegen ran without the kernel: the module was generated and verified.
    assert snapshot["workflow"]["checkpoint"]["verify"]["passed"] is True
