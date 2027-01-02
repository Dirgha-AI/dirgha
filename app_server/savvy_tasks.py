"""Savvy task bridge for the Desktop Computer Use panel (``savvy/task`` RPC).

Drives the installed Savvy CLI the way its own ``SavvyProcessAdapter`` does so
the Desktop panel has a live ``SavvyTaskClient`` behind it: ``savvy run`` when
the recorded config names a model endpoint (``savvy.baseUrl``), else the
``savvy task`` lifecycle verbs. Every engine call is one argv-only subprocess;
engine snake_case replies map onto the camelCase shape ``savvyClient.ts``
expects. No value is ever written to the CLI config.
"""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Mapping

from .errors import RpcError
from .savvy import detect_savvy, savvy_config_path

TARGETS = ("desktop", "browser", "terminal", "phone")
TASK_PHASES = ("running", "paused", "waiting_approval", "stopped", "completed", "failed")
EVENT_LEVELS = ("debug", "info", "warn", "error")
STATUS_EVENT_KINDS = frozenset({
    "task.created", "task.started", "task.paused", "task.resumed",
    "task.stopped", "task.completed", "task.failed",
})
TASK_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
RUN_TIMEOUT_S = 180.0
TASK_TIMEOUT_S = DOCTOR_TIMEOUT_S = PROBE_TIMEOUT_S = 30.0
PROBE_GOAL = "dirgha screenshot capability probe"
EXCERPT_CHARS = 240
NO_ENGINE_REASON = "No Savvy engine is installed; run the one-step setup to install it"

Runner = Callable[[list[str], float], subprocess.CompletedProcess[str]]

_RUNS: dict[str, dict[str, Any]] = {}
_RUN_SEQ = 0


def reset_runs() -> None:
    """Forget in-memory ``savvy run`` records (tests)."""
    global _RUN_SEQ
    _RUNS.clear()
    _RUN_SEQ = 0


def _default_runner(argv: list[str], timeout: float) -> subprocess.CompletedProcess[str]:
    return subprocess.run(argv, capture_output=True, text=True, timeout=timeout, check=False)


def _excerpt(text: str | None) -> str:
    value = " ".join(str(text or "").split())
    return value if len(value) <= EXCERPT_CHARS else value[: EXCERPT_CHARS - 1] + "…"


def _is_record(value: Any) -> bool:
    return isinstance(value, dict)


def _as_str(value: Any) -> str | None:
    return value if isinstance(value, str) else None


def _as_number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return float(value)


def _first_str(record: Mapping[str, Any], *keys: str) -> str | None:
    for key in keys:
        if value := _as_str(record.get(key)):
            return value
    return None


def _iso(value: Any) -> str | None:
    """Engine timestamps are epoch seconds; accept ISO strings and ms too."""
    if isinstance(value, str):
        return value or None
    number = _as_number(value)
    if number is None or number <= 0:
        return None
    try:
        moment = datetime.fromtimestamp(number / 1000.0 if number > 1e12 else number, tz=timezone.utc)
    except (OverflowError, OSError, ValueError):
        return None
    return moment.isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _invalid(message: str) -> RpcError:
    return RpcError(-32603, message, {"code": "SAVVY_INVALID_RESPONSE", "retryable": False})


def _no_engine() -> RpcError:
    return RpcError(-32603, NO_ENGINE_REASON, {"code": "SAVVY_UNAVAILABLE", "retryable": False})


def _require_cli(command: list[str] | None) -> list[str]:
    if command is None:
        raise _no_engine()
    return command


def _require_text(params: Mapping[str, Any], key: str, message: str) -> str:
    value = params.get(key)
    if not isinstance(value, str) or not value.strip():
        raise RpcError(-32602, message)
    return value


def _resolve_cli(*, env: Mapping[str, str] | None = None,
                 config_path: Path | str | None = None) -> list[str] | None:
    found = detect_savvy(env=env, config_path=config_path)
    return [str(found["command"])] if found.get("installed") and found.get("command") else None


def _read_config(config_path: Path | str | None = None) -> dict[str, Any]:
    path = Path(config_path) if config_path is not None else savvy_config_path()
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def _engine_selection(config_path: Path | str | None = None) -> dict[str, str]:
    """Model selection recorded by ``dirgha computer setup`` (never the key)."""
    block = _read_config(config_path).get("savvy")
    block = block if isinstance(block, dict) else {}
    return {key: block[key].strip() for key in ("model", "baseUrl", "apiKeyEnv")
            if isinstance(block.get(key), str) and block[key].strip()}


def _run(cli: list[str], args: list[str], *, runner: Runner,
         timeout: float) -> subprocess.CompletedProcess[str]:
    argv = [*cli, *args]
    try:
        return runner(argv, timeout)
    except subprocess.TimeoutExpired as error:
        raise RpcError(-32603, f"{' '.join(argv[1:3])} timed out",
                       {"code": "SAVVY_TIMEOUT", "retryable": True}) from error
    except OSError as error:
        raise RpcError(-32603, f"could not run the Savvy CLI: {error}",
                       {"code": "SAVVY_UNAVAILABLE", "retryable": False}) from error


def _parse_json(stdout: str | None) -> Any:
    try:
        return json.loads(stdout or "")
    except ValueError:
        raise _invalid(f"Savvy reply was not valid JSON: {_excerpt(stdout)}") from None


def _cli_error(result: subprocess.CompletedProcess[str]) -> tuple[str | None, str | None]:
    text = (result.stderr or "").strip()
    try:
        parsed = json.loads(text) if text.startswith("{") else None
    except ValueError:
        parsed = None
    if not isinstance(parsed, dict):
        return None, None
    return _as_str(parsed.get("code")), _as_str(parsed.get("error"))


def _require_zero(result: subprocess.CompletedProcess[str], args: list[str]) -> None:
    if result.returncode == 0:
        return
    code, message = _cli_error(result)
    detail = message or _excerpt(result.stderr or result.stdout)
    raise RpcError(
        -32603, f"savvy {' '.join(args[:2])} exited {result.returncode}" + (f": {detail}" if detail else ""),
        {"code": f"SAVVY_{code.upper()}" if code else "SAVVY_COMMAND_FAILED", "retryable": False, "engineCode": code},
    )


def _task_call(command: list[str], run: Runner, args: list[str]) -> str:
    result = _run(command, args, runner=run, timeout=TASK_TIMEOUT_S)
    _require_zero(result, args)
    return result.stdout


def _snapshot(reply: Any) -> dict[str, Any]:
    """Map one Savvy task reply (snake_case) onto the desktop TaskSnapshot."""
    if not _is_record(reply):
        raise _invalid("task snapshot was not a JSON object")
    task_id = _first_str(reply, "taskId", "task_id")
    if not task_id:
        raise _invalid("task snapshot is missing taskId")
    raw_target = _as_str(reply.get("target"))
    if raw_target is not None and raw_target not in TARGETS:
        raise _invalid(f"task snapshot has unknown target: {raw_target}")
    raw_phase = reply.get("phase", reply.get("state", reply.get("status")))
    phase = _as_str(raw_phase)
    if phase not in TASK_PHASES:
        raise _invalid(f"task snapshot has unknown phase: {raw_phase!r}")
    return {
        "taskId": task_id, "phase": phase,
        "intent": _as_str(reply.get("intent")) or _as_str(reply.get("goal")) or "",
        "target": raw_target,
        "currentStep": _first_str(reply, "currentStep", "current_step"),
        "detail": _as_str(reply.get("detail")),
        "updatedAt": _iso(reply.get("updatedAt", reply.get("updated_at"))),
    }


def _engine_event_message(raw_kind: str, data: dict[str, Any]) -> str:
    if _as_str(data.get("message")):
        return str(data["message"])
    reason = _as_str(data.get("reason"))
    kind = _as_str(data.get("action_kind"))
    code = _as_str(data.get("reason_code"))
    if raw_kind == "task.created":
        goal = _as_str(data.get("goal")) or ""
        return f"task created: {goal}" if goal else "task created"
    if raw_kind in STATUS_EVENT_KINDS:
        return f"task {raw_kind[5:]}" + (f" ({code})" if code else "")
    if raw_kind == "action.result":
        base = f"{kind or 'action'} {_as_str(data.get('status')) or 'finished'}" + (f": {code}" if code else "")
        return f"{base} ({reason})" if reason else base
    if raw_kind == "action.blocked":
        return f"action {kind or 'action'} blocked" + (f": {reason}" if reason else "")
    if raw_kind == "approval.required":
        return "approval required" + (f" for {kind}" if kind else "") + (f": {reason}" if reason else "")
    if raw_kind == "approval.issued":
        return f"approval {_as_str(data.get('approval_id')) or 'approval'} issued"
    if raw_kind == "approval.granted":
        return "approval granted" + (f" for {kind}" if kind else "")
    if raw_kind == "approval.denied":
        return "approval denied" + (f": {reason}" if reason else "")
    if raw_kind == "task.input_requested":
        return _as_str(data.get("prompt")) or "input requested"
    if reason is not None:
        return reason
    encoded = json.dumps(data, sort_keys=True)
    return encoded if len(encoded) <= 480 else encoded[:480] + "…"


def _engine_approval_request(raw_kind: str, data: dict[str, Any], seq: int) -> dict[str, Any] | None:
    if raw_kind in ("approval.required", "approval.issued"):
        expires = _as_str(data.get("expires_at")) if raw_kind == "approval.issued" else None
        summary = _as_str(data.get("reason")) or _as_str(data.get("reason_code")) or (f"approval issued until {expires}" if expires else "")
        return {
            "id": _first_str(data, "approval_id", "action_hash") or f"event-{seq}",
            "action": _first_str(data, "action_kind", "action_hash") or "approval",
            "risk": _as_str(data.get("risk")) or "unknown",
            "summary": summary,
        }
    if raw_kind == "task.input_requested":
        return {"id": _as_str(data.get("request_id")) or f"request-{seq}", "action": "input_requested",
                "risk": "input", "summary": _as_str(data.get("prompt")) or ""}
    return None


_EVENT_KINDS = {
    "task.injected": ("action", "info"), "task.responded": ("action", "info"),
    "action.requested": ("action", "info"), "task.input_requested": ("approval_request", "warn"),
    "action.blocked": ("error", "error"), "approval.required": ("approval_request", "warn"),
    "approval.issued": ("approval_request", "info"), "approval.granted": ("status", "info"),
    "approval.denied": ("error", "error"), "artifact.stored": ("observation", "info"),
}


def _event_kind_level(raw_kind: str, data: dict[str, Any]) -> tuple[str, str]:
    if raw_kind in STATUS_EVENT_KINDS:
        return ("error", "error") if raw_kind == "task.failed" else ("status", "info")
    if raw_kind == "action.result":
        status = _as_str(data.get("status"))
        level = "warn" if status == "needs_approval" else "error" if status and status not in ("executed", "dry_run") else "info"
        return "action", level
    return _EVENT_KINDS.get(raw_kind, ("log", "info"))


def _parse_engine_event(value: Any, task_id: str) -> dict[str, Any]:
    if not _is_record(value):
        raise _invalid("task event was not a JSON object")
    seq = _as_number(value.get("seq"))
    if seq is None:
        raise _invalid("task event is missing numeric seq")
    raw_kind = _as_str(value.get("kind"))
    if not raw_kind:
        raise _invalid("task event is missing kind")
    data = value.get("data") if _is_record(value.get("data")) else {}
    kind, level = _event_kind_level(raw_kind, data)
    explicit_level = _as_str(value.get("level"))
    if explicit_level in EVENT_LEVELS:
        level = explicit_level
    return {"seq": int(seq), "taskId": _first_str(value, "taskId", "task_id") or task_id,
            "kind": kind, "level": level, "message": _engine_event_message(raw_kind, data),
            "at": _iso(value.get("at", value.get("ts"))),
            "approval": _engine_approval_request(raw_kind, data, int(seq))}


def _screenshot(value: Any, task_id: str) -> dict[str, Any]:
    if not _is_record(value):
        raise _invalid("screenshot was not a JSON object")
    media = _first_str(value, "mediaType", "media_type")
    media = "image/jpeg" if media == "image/jpg" else media
    if media not in ("image/png", "image/jpeg"):
        raise _invalid(f"screenshot has unsupported mediaType: {media!r}")
    sha = _first_str(value, "sha256", "artifact_sha256")
    seq = _as_number(value.get("seq"))
    shot_id = (_first_str(value, "id") or sha or _as_str(value.get("artifact_name"))
               or (f"artifact-{int(seq)}" if seq is not None else None))
    if not shot_id:
        raise _invalid("screenshot is missing id")
    item: dict[str, Any] = {
        "id": shot_id, "mediaType": media,
        "taskId": _first_str(value, "taskId", "task_id") or task_id,
        "capturedAt": _iso(value.get("capturedAt", value.get("ts", value.get("captured_at")))),
    }
    if sha:
        item["sha256"] = sha
    return item


# -- operations --------------------------------------------------------------


def _health(cli: list[str] | None, runner: Runner) -> dict[str, Any]:
    if cli is None:
        return {"available": False, "reason": NO_ENGINE_REASON, "engine": None, "version": None}
    result = _run(cli, ["doctor", "--json"], runner=runner, timeout=DOCTOR_TIMEOUT_S)
    if result.returncode != 0:
        return {"available": False, "engine": None, "version": None,
                "reason": f"savvy doctor --json exited {result.returncode}: {_excerpt(result.stderr or result.stdout)}"}
    doctor = _parse_json(result.stdout)
    if not _is_record(doctor) or not isinstance(doctor.get("ok"), bool):
        raise _invalid(f"doctor reply has no boolean ok: {_excerpt(result.stdout)}")
    return {"available": doctor["ok"], "engine": "savvy", "version": None,
            "reason": None if doctor["ok"] else "savvy doctor reported a failed check"}


def _capture_works(cli: list[str], runner: Runner) -> bool:
    """Screenshot capability is only claimed when a real capture succeeds.

    ``task screenshots --help`` exits 0 even on a dry-run adapter whose
    ``capture()`` refuses, so probe against a throwaway task state directory.
    """
    directory = tempfile.mkdtemp(prefix="dirgha-savvy-probe-")
    try:
        started = _run(cli, ["task", "start", "--goal", PROBE_GOAL, "--state-dir", directory],
                       runner=runner, timeout=PROBE_TIMEOUT_S)
        try:
            reply = _parse_json(started.stdout) if started.returncode == 0 else None
        except RpcError:
            reply = None
        task_id = reply.get("task_id") if _is_record(reply) else None
        if not isinstance(task_id, str) or not task_id:
            return False
        captured = _run(cli, ["task", "screenshots", "--capture", "--task-id", task_id,
                              "--state-dir", directory], runner=runner, timeout=PROBE_TIMEOUT_S)
        return captured.returncode == 0
    finally:
        shutil.rmtree(directory, ignore_errors=True)


def _capabilities(cli: list[str], runner: Runner) -> dict[str, Any]:
    health = _health(cli, runner)
    if not health["available"]:
        raise RpcError(-32603, health["reason"] or "Savvy engine unavailable",
                       {"code": "SAVVY_UNAVAILABLE", "retryable": False})
    task_control = _run(cli, ["task", "--help"], runner=runner, timeout=PROBE_TIMEOUT_S).returncode == 0
    return {"engine": "savvy", "version": None, "dryRunDefault": True, "taskControl": task_control,
            "approvals": True, "screenshots": task_control and _capture_works(cli, runner),
            "surfaces": list(TARGETS)}


def _run_events(task_id: str, intent: str, status: str, steps: list[dict[str, Any]],
                final_text: str, reason: str, at: str) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []

    def push(kind: str, level: str, message: str) -> None:
        events.append({"seq": len(events) + 1, "taskId": task_id, "kind": kind,
                       "level": level, "message": message, "at": at, "approval": None})

    push("status", "info", f"savvy run started: {intent}")
    for index, step in enumerate(steps):
        action = step.get("action") if _is_record(step.get("action")) else {}
        name = _as_str(action.get("name")) or _as_str(step.get("action_raw")) or "step"
        step_status = _as_str(step.get("status")) or "unknown"
        step_reason = _as_str(step.get("reason"))
        push("action", "info" if step_status in ("executed", "ok", "done") else "warn",
             f"{step.get('index', index)}. {name} {step_status}" + (f": {step_reason}" if step_reason else ""))
    outcome = final_text or reason
    push("status", "info" if status == "done" else "warn",
         f"savvy run finished: {status}" + (f" ({outcome})" if outcome else ""))
    return events


def _run_instruction(cli: list[str], runner: Runner, engine: Mapping[str, str], intent: str,
                     target: str | None, requested_task_id: str | None) -> dict[str, Any]:
    global _RUN_SEQ
    args = ["run", "--instruction", intent, "--json"]
    for flag, key in (("--model", "model"), ("--base-url", "baseUrl"), ("--api-key-env", "apiKeyEnv")):
        if engine.get(key):
            args += [flag, engine[key]]
    result = _run(cli, args, runner=runner, timeout=RUN_TIMEOUT_S)
    if result.returncode != 0 and not (result.stdout or "").lstrip().startswith("{"):
        raise RpcError(-32603, f"savvy run exited {result.returncode}: {_excerpt(result.stderr or result.stdout)}",
                       {"code": "SAVVY_COMMAND_FAILED", "retryable": False})
    payload = _parse_json(result.stdout)
    if not _is_record(payload):
        raise _invalid("savvy run reply was not a JSON object")
    status = _as_str(payload.get("status")) or "unknown"
    _RUN_SEQ += 1
    task_id = requested_task_id or f"run-{_RUN_SEQ}"
    steps = [s for s in payload.get("steps") or [] if _is_record(s)] if isinstance(payload.get("steps"), list) else []
    last_action = steps[-1].get("action") if steps and _is_record(steps[-1].get("action")) else {}
    final_text = _as_str(payload.get("final_text")) or ""
    reason = _as_str(payload.get("reason")) or ""
    at = _iso(datetime.now(timezone.utc).timestamp()) or ""
    snapshot = {"taskId": task_id, "phase": "completed" if status == "done" else "failed",
                "intent": intent, "target": target, "currentStep": _as_str(last_action.get("name")),
                "detail": final_text or reason or None, "updatedAt": at}
    _RUNS[task_id] = {"snapshot": snapshot,
                      "events": _run_events(task_id, intent, status, steps, final_text, reason, at)}
    return snapshot


def _refuse_run_control(task_id: str, verb: str) -> None:
    raise RpcError(
        -32603, f"task {task_id} was executed by savvy run and is already finished; {verb} is not available for it",
        {"code": "SAVVY_UNSUPPORTED", "retryable": False},
    )


# -- public RPC surface ------------------------------------------------------


def handle_savvy_task(params: Mapping[str, Any] | None, *, cli: list[str] | None = None,
                      runner: Runner | None = None, env: Mapping[str, str] | None = None,
                      config_path: Path | str | None = None) -> dict[str, Any]:
    """Dispatch one ``savvy/task`` RPC call and return a JSON-ready result."""
    if not isinstance(params, Mapping):
        raise RpcError(-32602, "savvy/task params must be an object")
    op = params.get("op")
    if not isinstance(op, str):
        raise RpcError(-32602, "savvy/task requires a string op")
    run = _default_runner if runner is None else runner
    command = cli if cli is not None else _resolve_cli(env=env, config_path=config_path)

    if op == "health":
        return _health(command, run)
    if op == "capabilities":
        return _capabilities(_require_cli(command), run)

    task_id = params.get("taskId")
    if not isinstance(task_id, str) or not task_id:
        raise RpcError(-32602, "savvy/task requires a taskId", {"code": "SAVVY_INVALID_TASK_ID"})
    if not TASK_ID_RE.match(task_id):
        raise RpcError(-32602, "taskId must be 1-64 letters, digits, dots, dashes or underscores",
                       {"code": "SAVVY_INVALID_TASK_ID", "retryable": False})
    run_record = _RUNS.get(task_id)

    if op == "start":
        intent = _require_text(params, "intent", "savvy/task start requires a non-empty intent")
        target = params.get("target")
        if target is not None and target not in TARGETS:
            raise RpcError(-32602, f"target must be one of {'|'.join(TARGETS)}")
        command = _require_cli(command)
        engine = _engine_selection(config_path)
        if engine.get("baseUrl"):
            return _run_instruction(command, run, engine, intent.strip(), target, task_id)
        reply = _task_call(command, run, ["task", "start", "--goal", intent.strip(), "--task-id", task_id])
        return _snapshot(_parse_json(reply))

    if op in ("status", "pause", "stop"):
        if run_record is not None:
            if op != "pause":
                return run_record["snapshot"]
            _refuse_run_control(task_id, op)
        command = _require_cli(command)
        return _snapshot(_parse_json(_task_call(command, run, ["task", op, "--task-id", task_id])))

    if op == "inject":
        text = _require_text(params, "text", "savvy/task inject requires non-empty text")
        if run_record is not None:
            _refuse_run_control(task_id, "inject")
        command = _require_cli(command)
        _task_call(command, run, ["task", "inject", "--task-id", task_id, "--message", text])
        return _task_snapshot(command, run, task_id)

    if op == "respond":
        approval_id = _require_text(params, "approvalId", "savvy/task respond requires an approvalId")
        decision = params.get("decision")
        if decision not in ("approve", "deny"):
            raise RpcError(-32602, "savvy/task respond decision must be approve or deny")
        if run_record is not None:
            _refuse_run_control(task_id, "respond")
        command = _require_cli(command)
        _task_call(command, run, ["task", "respond", "--task-id", task_id, "--request-id", approval_id, "--message", decision])
        return _task_snapshot(command, run, task_id)

    if op == "events":
        after = _as_number(params.get("after"))
        limit = _as_number(params.get("limit"))
        if run_record is not None:
            matching = [e for e in run_record["events"] if e["seq"] > (after or 0)]
            return {"events": matching[: int(limit)] if limit is not None else matching}
        command = _require_cli(command)
        args = ["task", "events", "--task-id", task_id]
        if after is not None:
            args += ["--after", str(int(after))]
        if limit is not None:
            args += ["--limit", str(int(limit))]
        parsed = _parse_json(_task_call(command, run, args))
        if not _is_record(parsed) or not isinstance(parsed.get("events"), list):
            raise _invalid("events reply has no events array")
        resolved = _as_str(parsed.get("task_id")) or task_id
        return {"events": [_parse_engine_event(item, resolved) for item in parsed["events"]]}

    if op == "screenshots":
        if run_record is not None:
            return {"screenshots": []}
        command = _require_cli(command)
        parsed = _parse_json(_task_call(command, run, ["task", "screenshots", "--task-id", task_id]))
        if not _is_record(parsed) or not isinstance(parsed.get("screenshots"), list):
            raise _invalid("screenshots reply has no screenshots array")
        resolved = _as_str(parsed.get("task_id")) or task_id
        return {"screenshots": [_screenshot(item, resolved) for item in parsed["screenshots"]]}

    raise RpcError(-32602, f"unknown savvy/task op {op!r}")


def _task_snapshot(command: list[str], run: Runner, task_id: str) -> dict[str, Any]:
    """Read the full snapshot after a verb whose reply omits goal/updated_at."""
    return _snapshot(_parse_json(_task_call(command, run, ["task", "status", "--task-id", task_id])))
