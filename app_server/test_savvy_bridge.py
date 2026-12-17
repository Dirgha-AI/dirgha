"""Savvy bridge RPC tests: every method plus the deterministic denial matrix.

No real voice stack, no network: the bridge is injected with a fake runtime.
"""

import io
import sys

import pytest

from app_server import AppServer, ArtifactStore, RpcError
from app_server.savvy_bridge import SAVVY_RUNTIME_MISSING_CODE, SavvyBridge


class FakeSavvy:
    """In-memory stand-in for the optional ``savvy`` package."""

    def __init__(self):
        self.act_calls = []
        self.started = []

    def start_voice(self, **kwargs):
        self.started.append(kwargs)
        return {"sessionId": "vs-1", "transport": "local-ws", "sampleRate": 16000}

    def stop_voice(self, session_id):
        return {"text": "hello world", "seconds": 2.5}

    def write_dictation(self, text, target):
        return {"ok": True, "sink": "focused-app" if target else "clipboard"}

    def plan(self, instruction, screen, provider):
        return {
            "steps": [
                {"kind": "click", "target": {"ref": 3}, "risk": "read"},
                {"kind": "type", "target": {"ref": 5}, "risk": "write"},
            ]
        }

    def act(self, plan_id, step_index, step):
        self.act_calls.append((plan_id, step_index))
        return {"ok": True}


def make_server(tmp_path, runtime=None, clock=None):
    events = []
    bridge = SavvyBridge(
        runtime=runtime,
        notify=lambda method, payload: events.append((method, payload)),
        clock=clock or (lambda: 100.0),
    )
    server = AppServer(
        ArtifactStore(tmp_path / "artifacts"),
        io.StringIO(),
        enable_upstream=False,
        savvy=bridge,
    )
    return server, bridge, events


def call(server, method, params=None, request_id=1):
    return server.handle_request(
        {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params or {}}
    )


def plan(server):
    response = call(
        server,
        "savvy/computeruse/plan",
        {"instruction": "click the button", "screen": {"width": 800, "height": 600}},
    )
    return response["result"]


def test_voice_start_and_stop_round_trip(tmp_path):
    runtime = FakeSavvy()
    server, bridge, events = make_server(tmp_path, runtime)
    started = call(server, "savvy/voice/start", {"mode": "hold", "language": "en-IN"})
    assert started["result"] == {
        "sessionId": "vs-1",
        "transport": "local-ws",
        "sampleRate": 16000,
    }
    bridge.emit_partial("vs-1", "hel", final=False)
    assert events[-1] == (
        "savvy.voice.partial",
        {"sessionId": "vs-1", "text": "hel", "final": False},
    )
    stopped = call(server, "savvy/voice/stop", {"sessionId": "vs-1"})
    assert stopped["result"] == {"text": "hello world", "seconds": 2.5}


def test_voice_stop_without_start_is_an_error(tmp_path):
    server, _bridge, _events = make_server(tmp_path, FakeSavvy())
    response = call(server, "savvy/voice/stop", {"sessionId": "ghost"})
    assert response["error"]["code"] == -32602
    assert "savvy/voice/start" in response["error"]["message"]


def test_dictation_write(tmp_path):
    server, _bridge, _events = make_server(tmp_path, FakeSavvy())
    result = call(
        server,
        "savvy/dictation/write",
        {"text": "draft", "target": {"ref": 2, "app": "editor"}},
    )["result"]
    assert result == {"ok": True, "sink": "focused-app"}


def test_plan_normalizes_steps_and_fails_closed_on_unknown_risk(tmp_path):
    runtime = FakeSavvy()

    def weird_plan(instruction, screen, provider):
        return [{"kind": "click", "risk": "mystery"}, {"kind": "scroll"}]

    runtime.plan = weird_plan
    server, _bridge, _events = make_server(tmp_path, runtime)
    result = plan(server)
    assert result["planId"].startswith("plan-")
    assert [step["risk"] for step in result["steps"]] == ["destructive", "destructive"]
    assert result["steps"][0]["kind"] == "click"


def test_act_after_kill_is_blocked(tmp_path):
    runtime = FakeSavvy()
    server, _bridge, _events = make_server(tmp_path, runtime)
    planned = plan(server)
    killed = call(server, "savvy/kill", {})["result"]
    assert killed == {"stopped": True}
    result = call(
        server,
        "savvy/computeruse/act",
        {"planId": planned["planId"], "stepIndex": 0},
    )["result"]
    assert result == {"status": "blocked", "reason": "killed"}
    assert runtime.act_calls == []


def test_high_risk_without_approval_requests_approval_and_never_executes(tmp_path):
    runtime = FakeSavvy()
    server, _bridge, events = make_server(tmp_path, runtime)
    planned = plan(server)
    result = call(
        server,
        "savvy/computeruse/act",
        {"planId": planned["planId"], "stepIndex": 1},
    )["result"]
    assert result["status"] == "needs-approval"
    assert runtime.act_calls == []
    requested = [payload for method, payload in events if method == "approval.requested"]
    assert len(requested) == 1
    assert requested[0]["type"] == "approval.requested"
    assert requested[0]["payload"]["risk"] == "write"


def test_human_approval_unlocks_execution_with_receipt(tmp_path):
    runtime = FakeSavvy()
    server, bridge, events = make_server(tmp_path, runtime)
    planned = plan(server)
    first = call(
        server,
        "savvy/computeruse/act",
        {"planId": planned["planId"], "stepIndex": 1},
    )["result"]
    assert first["status"] == "needs-approval"
    approval_id = next(
        payload["payload"]["approvalId"]
        for method, payload in events
        if method == "approval.requested"
    )
    bridge.record_approval(approval_id, "approved_once", actor="human")
    executed = call(
        server,
        "savvy/computeruse/act",
        {
            "planId": planned["planId"],
            "stepIndex": 1,
            "approvalId": approval_id,
        },
    )["result"]
    assert executed["status"] == "executed"
    assert len(executed["receiptHash"]) == 64
    assert runtime.act_calls == [(planned["planId"], 1)]
    evidence = [payload for method, payload in events if method == "savvy.computeruse.evidence"]
    assert evidence[-1]["receiptHash"] == executed["receiptHash"]


def test_agent_recorded_approval_cannot_unlock_execution(tmp_path):
    runtime = FakeSavvy()
    server, bridge, events = make_server(tmp_path, runtime)
    planned = plan(server)
    call(server, "savvy/computeruse/act", {"planId": planned["planId"], "stepIndex": 1})
    approval_id = next(
        payload["payload"]["approvalId"]
        for method, payload in events
        if method == "approval.requested"
    )
    bridge.record_approval(approval_id, "approved_once", actor="agent")
    blocked = call(
        server,
        "savvy/computeruse/act",
        {"planId": planned["planId"], "stepIndex": 1, "approvalId": approval_id},
    )["result"]
    assert blocked["status"] == "blocked"
    assert "human" in blocked["reason"]
    assert runtime.act_calls == []


def test_denied_approval_is_blocked(tmp_path):
    runtime = FakeSavvy()
    server, bridge, events = make_server(tmp_path, runtime)
    planned = plan(server)
    call(server, "savvy/computeruse/act", {"planId": planned["planId"], "stepIndex": 1})
    approval_id = next(
        payload["payload"]["approvalId"]
        for method, payload in events
        if method == "approval.requested"
    )
    bridge.record_approval(approval_id, "denied", actor="human")
    blocked = call(
        server,
        "savvy/computeruse/act",
        {"planId": planned["planId"], "stepIndex": 1, "approvalId": approval_id},
    )["result"]
    assert blocked["status"] == "blocked"
    assert runtime.act_calls == []


def test_unknown_plan_is_an_error(tmp_path):
    server, _bridge, _events = make_server(tmp_path, FakeSavvy())
    response = call(
        server, "savvy/computeruse/act", {"planId": "nope", "stepIndex": 0}
    )
    assert response["error"]["code"] == -32602
    assert "unknown planId" in response["error"]["message"]


def test_runtime_missing_is_a_clean_documented_error(tmp_path, monkeypatch):
    monkeypatch.setitem(sys.modules, "savvy", None)
    server, _bridge, _events = make_server(tmp_path, runtime=None)
    response = call(server, "savvy/voice/start", {"mode": "toggle"})
    assert response["error"]["code"] == SAVVY_RUNTIME_MISSING_CODE
    assert "pip install savvy" in response["error"]["message"]


def test_invalid_params_are_rejected(tmp_path):
    server, _bridge, _events = make_server(tmp_path, FakeSavvy())
    assert call(server, "savvy/voice/start", {"mode": "shout"})["error"]["code"] == -32602
    assert call(server, "savvy/computeruse/plan", {"instruction": "x"})["error"]["code"] == -32602
    assert call(server, "savvy/dictation/write", {})["error"]["code"] == -32602


def test_kill_stops_voice_sessions(tmp_path):
    server, _bridge, _events = make_server(tmp_path, FakeSavvy())
    call(server, "savvy/voice/start", {"mode": "hold"})
    assert call(server, "savvy/kill", {})["result"] == {"stopped": True}
    assert call(server, "savvy/voice/stop", {"sessionId": "vs-1"})["error"]["code"] == -32602


def test_unknown_method_still_errors(tmp_path):
    server, _bridge, _events = make_server(tmp_path, FakeSavvy())
    assert call(server, "savvy/nope")["error"]["code"] == -32601
