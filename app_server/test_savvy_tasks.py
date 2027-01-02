"""Tests for the Desktop Savvy task bridge (`savvy/task` RPC)."""

from __future__ import annotations

import io
import json
import subprocess
from pathlib import Path

import pytest

from app_server import AppServer, ArtifactStore, savvy_tasks
from app_server.errors import RpcError


def _completed(stdout: str, stderr: str = "", code: int = 0) -> subprocess.CompletedProcess[str]:
    return subprocess.CompletedProcess(args=["savvy"], returncode=code, stdout=stdout, stderr=stderr)


class ScriptedRunner:
    """Reply to one Savvy argv prefix per call; unexpected calls fail the test."""

    def __init__(self, handlers: list[tuple[tuple[str, ...], subprocess.CompletedProcess[str]]]):
        self.handlers = list(handlers)
        self.calls: list[list[str]] = []

    def __call__(self, argv: list[str], timeout: float) -> subprocess.CompletedProcess[str]:
        self.calls.append(list(argv))
        for index, (prefix, reply) in enumerate(self.handlers):
            if tuple(argv[1:][: len(prefix)]) == prefix:
                self.handlers.pop(index)
                return reply
        raise AssertionError(f"unexpected Savvy call: {argv}")


def _snapshot(task_id: str = "t1", state: str = "running", goal: str = "click Save",
              updated_at: float = 1798855351.248) -> str:
    return json.dumps({"task_id": task_id, "state": state, "status": state, "goal": goal,
                       "updated_at": updated_at, "created_at": updated_at, "action_count": 0})


def _doctor(ok: bool = True) -> str:
    return json.dumps({"ok": ok, "checks": [], "summary": {"pass": 6, "warn": 0, "fail": 0}})


def _call(params, runner, **kwargs):
    return savvy_tasks.handle_savvy_task(params, cli=["savvy"], runner=runner, **kwargs)


@pytest.fixture(autouse=True)
def _reset_runs():
    savvy_tasks.reset_runs()
    yield
    savvy_tasks.reset_runs()


def test_health_reports_engine_availability():
    missing = savvy_tasks.handle_savvy_task({"op": "health"}, cli=None)
    assert missing["available"] is False and "setup" in missing["reason"] and missing["engine"] is None
    runner = ScriptedRunner([(("doctor", "--json"), _completed(_doctor(True)))])
    assert _call({"op": "health"}, runner) == {
        "available": True, "reason": None, "engine": "savvy", "version": None,
    }
    assert runner.calls == [["savvy", "doctor", "--json"]]
    runner = ScriptedRunner([(("doctor", "--json"), _completed("", stderr="boom", code=2))])
    health = _call({"op": "health"}, runner)
    assert health["available"] is False and "exited 2" in health["reason"]


def test_capabilities_claim_screenshots_only_on_a_real_capture():
    handlers = [
        (("doctor", "--json"), _completed(_doctor(True))),
        (("task", "--help"), _completed("usage: savvy task")),
        (("task", "start"), _completed(json.dumps({"task_id": "task-1", "state": "running"}))),
        (("task", "screenshots", "--capture"), _completed(json.dumps({"screenshots": []}))),
    ]
    ok_runner = ScriptedRunner(handlers)
    assert _call({"op": "capabilities"}, ok_runner) == {
        "engine": "savvy", "version": None, "dryRunDefault": True, "taskControl": True, "approvals": True,
        "screenshots": True, "surfaces": ["desktop", "browser", "terminal", "phone"],
    }
    assert any("--state-dir" in call for call in ok_runner.calls[2])  # never the user's state
    failing = list(handlers[:3]) + [
        (("task", "screenshots", "--capture"), _completed("", stderr='{"code":"screenshot_unsupported"}', code=1)),
    ]
    assert _call({"op": "capabilities"}, ScriptedRunner(failing))["screenshots"] is False
    with pytest.raises(RpcError) as excinfo:
        savvy_tasks.handle_savvy_task({"op": "capabilities"}, cli=None)
    assert excinfo.value.data["code"] == "SAVVY_UNAVAILABLE"


def test_start_maps_the_snapshot_and_rejects_bad_arguments_before_spawning():
    runner = ScriptedRunner([(("task", "start"), _completed(_snapshot()))])
    snap = _call({"op": "start", "intent": "click Save", "taskId": "t1"}, runner)
    assert runner.calls == [["savvy", "task", "start", "--goal", "click Save", "--task-id", "t1"]]
    assert snap == {"taskId": "t1", "phase": "running", "intent": "click Save", "target": None,
                    "currentStep": None, "detail": None, "updatedAt": "2027-01-02T02:02:31.248Z"}
    bad_runner = ScriptedRunner([])
    for params in ({"op": "start", "intent": "  ", "taskId": "t1"},
                   {"op": "start", "intent": "x", "taskId": "t1", "target": "mars"},
                   {"op": "start", "intent": "x", "taskId": "../bad"}):
        with pytest.raises(RpcError) as excinfo:
            _call(params, bad_runner)
        assert excinfo.value.code == -32602
    assert bad_runner.calls == []


def test_status_stop_and_inject_map_engine_replies():
    runner = ScriptedRunner([
        (("task", "status"), _completed(_snapshot(state="paused"))),
        (("task", "stop"), _completed(_snapshot(state="stopped"))),
        (("task", "inject"), _completed(json.dumps({"event": {"seq": 3}, "state": "running", "task_id": "t1"}))),
        (("task", "status"), _completed(_snapshot(goal="click Save", state="running"))),
    ])
    paused = _call({"op": "status", "taskId": "t1"}, runner)
    stopped = _call({"op": "stop", "taskId": "t1"}, runner)
    assert (paused["phase"], stopped["phase"]) == ("paused", "stopped")
    snap = _call({"op": "inject", "taskId": "t1", "text": "look left"}, runner)
    assert runner.calls[2] == ["savvy", "task", "inject", "--task-id", "t1", "--message", "look left"]
    assert (snap["intent"], snap["updatedAt"]) == ("click Save", "2027-01-02T02:02:31.248Z")


def test_respond_validates_decision_and_surfaces_engine_errors():
    runner = ScriptedRunner([
        (("task", "respond"), _completed(
            "", stderr='{"code": "unknown_request", "error": "no pending input request \'req-x\'"}', code=1)),
    ])
    with pytest.raises(RpcError) as bad:
        _call({"op": "respond", "taskId": "t1", "approvalId": "req-x", "decision": "maybe"}, runner)
    assert bad.value.code == -32602 and runner.calls == []
    with pytest.raises(RpcError) as failed:
        _call({"op": "respond", "taskId": "t1", "approvalId": "req-x", "decision": "approve"}, runner)
    assert failed.value.data["code"] == "SAVVY_UNKNOWN_REQUEST"
    assert "no pending input request" in str(failed.value)


def test_events_map_engine_events_and_approvals():
    events = {"task_id": "t1", "events": [
        {"seq": 0, "kind": "task.created", "task_id": "t1", "ts": 1798855351.248, "data": {"goal": "click Save"}},
        {"seq": 1, "kind": "task.started", "task_id": "t1", "ts": 1798855351.248, "data": {"state": "running"}},
        {"seq": 2, "kind": "approval.required", "task_id": "t1", "ts": 1798855352.0,
         "data": {"action_kind": "click", "action_hash": "abc123", "risk": "write",
                  "reason": "approval id required for mutating action"}},
        {"seq": 3, "kind": "action.blocked", "task_id": "t1", "ts": 1798855353.0,
         "data": {"action_kind": "type", "reason": "credential text is never typed"}},
    ]}
    runner = ScriptedRunner([(("task", "events"), _completed(json.dumps(events)))])
    result = _call({"op": "events", "taskId": "t1", "after": 0}, runner)
    assert runner.calls[0][:5] == ["savvy", "task", "events", "--task-id", "t1"]
    mapped = result["events"]
    assert [e["kind"] for e in mapped] == ["status", "status", "approval_request", "error"]
    assert [e["message"] for e in mapped[:2]] == ["task created: click Save", "task started"]
    assert mapped[1]["at"] == "2027-01-02T02:02:31.248Z" and mapped[2]["level"] == "warn"
    assert mapped[2]["approval"] == {"id": "abc123", "action": "click", "risk": "write",
                                     "summary": "approval id required for mutating action"}
    assert mapped[3]["level"] == "error" and "blocked" in mapped[3]["message"]


def test_screenshots_map_artifact_metadata():
    payload = {"task_id": "t1", "screenshots": [{
        "seq": 4, "ts": 1798855353.5, "media_type": "image/jpg", "artifact_sha256": "f" * 64,
    }]}
    runner = ScriptedRunner([(("task", "screenshots"), _completed(json.dumps(payload)))])
    result = _call({"op": "screenshots", "taskId": "t1"}, runner)
    assert result["screenshots"] == [{
        "id": "f" * 64, "taskId": "t1", "mediaType": "image/jpeg",
        "capturedAt": "2027-01-02T02:02:33.500Z", "sha256": "f" * 64,
    }]


def _run_result(status: str = "done") -> str:
    return json.dumps({
        "status": status,
        "final_text": "Clicked Save" if status == "done" else "",
        "reason": "" if status == "done" else "model_error",
        "steps": [
            {"index": 0, "action": {"name": "click", "args": {"x": 10, "y": 20}}, "status": "dry_run"},
            {"index": 1, "action": {"name": "click", "args": {"x": 30, "y": 40}}, "status": "blocked",
             "reason": "needs approval"},
        ],
    })


def _run_config(tmp_path: Path, **savvy: str) -> Path:
    config = tmp_path / "config.json"
    config.write_text(json.dumps({"savvy": {"enabled": True, **savvy}}), encoding="utf-8")
    return config


def test_configured_endpoint_runs_savvy_run_and_failed_runs_map_to_failed(tmp_path: Path):
    config = _run_config(tmp_path, model="ui-tars-1.5-7b", baseUrl="http://127.0.0.1:8000/v1", apiKeyEnv="MY_KEY")
    runner = ScriptedRunner([(("run",), _completed(_run_result()))])
    snap = _call({"op": "start", "intent": "click Save", "target": "desktop", "taskId": "run-1"},
                 runner, config_path=config)
    assert runner.calls == [[
        "savvy", "run", "--instruction", "click Save", "--json", "--model", "ui-tars-1.5-7b",
        "--base-url", "http://127.0.0.1:8000/v1", "--api-key-env", "MY_KEY",
    ]]
    assert {k: snap[k] for k in ("taskId", "phase", "target", "currentStep", "detail")} == {
        "taskId": "run-1", "phase": "completed", "target": "desktop", "currentStep": "click", "detail": "Clicked Save",
    }
    events = _call({"op": "events", "taskId": "run-1"}, runner)
    messages = [e["message"] for e in events["events"]]
    assert messages[0] == "savvy run started: click Save" and messages[1].startswith("0. click dry_run")
    assert "blocked" in messages[2] and messages[3] == "savvy run finished: done (Clicked Save)"
    for op in ("status", "stop", "screenshots"):
        result = _call({"op": op, "taskId": "run-1"}, runner)
        assert result == ({"screenshots": []} if op == "screenshots" else snap)
    for op in ("pause", "inject", "respond"):
        with pytest.raises(RpcError) as excinfo:
            _call({"op": op, "taskId": "run-1", "text": "x", "approvalId": "a", "decision": "approve"}, runner)
        assert excinfo.value.data["code"] == "SAVVY_UNSUPPORTED"
    assert len(runner.calls) == 1  # only the run itself spawned a process
    failing = ScriptedRunner([(("run",), _completed(_run_result(status="model_error")))])
    failed = _call({"op": "start", "intent": "click Save", "taskId": "run-2"}, failing,
                   config_path=_run_config(tmp_path, baseUrl="http://127.0.0.1:8000/v1"))
    assert (failed["phase"], failed["detail"]) == ("failed", "model_error")


def test_invalid_params_and_app_server_routing(monkeypatch, tmp_path: Path):
    with pytest.raises(RpcError) as unknown:
        _call({"op": "explode"}, ScriptedRunner([]))
    assert unknown.value.code == -32602
    with pytest.raises(RpcError) as missing:
        _call({"op": "status"}, ScriptedRunner([]))
    assert missing.value.code == -32602
    with pytest.raises(RpcError):
        savvy_tasks.handle_savvy_task("not-a-dict", cli=["savvy"])  # type: ignore[arg-type]
    seen: list[object] = []
    monkeypatch.setattr(savvy_tasks, "handle_savvy_task",
                        lambda params, **kwargs: seen.append(params) or {"available": True})
    server = AppServer(ArtifactStore(tmp_path / "artifacts"), io.StringIO(), enable_upstream=False)
    response = server.handle_request({
        "jsonrpc": "2.0", "id": "task-health", "method": "savvy/task", "params": {"op": "health"},
    })
    assert response["result"] == {"available": True} and seen == [{"op": "health"}]
