"""Savvy computer-use bridge for the desktop app-server.

The ``savvy`` package is an optional runtime: it may not be installed. Every
method that needs it imports it lazily through :meth:`SavvyBridge._runtime`
and raises :data:`SAVVY_RUNTIME_MISSING_CODE` with a message naming
``pip install savvy`` when it is absent. The method stays registered, so the
error is a normal JSON-RPC error rather than ``-32004`` ("unsupported").

Safety invariants:
- ``savvy/kill`` sets a process-wide flag that every ``savvy/computeruse/act``
  checks *first*; a killed bridge returns ``blocked`` with reason ``killed``.
- A step whose risk is ``write``, ``spend`` or ``destructive`` is never
  executed without an approval id. Without one the bridge returns
  ``needs-approval`` and emits the existing ``approval.requested`` event.
- An approval only counts when it was recorded by a human
  (:meth:`SavvyBridge.record_approval` with ``actor="human"``). The approval
  ledger is keyed by the same ``approvalId`` the existing ``approval/respond``
  method uses; this module adds no parallel RPC surface.
"""

from __future__ import annotations

import hashlib
import itertools
import json
import time
from typing import Any, Callable

from .errors import RpcError

# Server-defined JSON-RPC error (the -32000..-32099 range is reserved for
# implementations): the optional savvy runtime is not installed.
SAVVY_RUNTIME_MISSING_CODE = -32050

RISK_LEVELS = ("read", "write", "spend", "destructive")
HIGH_RISK = frozenset({"write", "spend", "destructive"})
APPROVED_DECISIONS = frozenset({"approved_once", "approved_session"})

Notify = Callable[[str, dict[str, Any]], None]


class SavvyBridge:
    """Stateful, runtime-optional adapter between the RPC surface and savvy.

    ``runtime`` is injectable so tests use a fake with no voice stack and no
    network. When it is ``None`` the real ``savvy`` package is imported on
    first use. ``notify`` receives ``(method, payload)`` for server-pushed
    notifications; ``clock`` is injectable for deterministic durations.
    """

    def __init__(
        self,
        runtime: Any = None,
        notify: Notify | None = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self._runtime = runtime
        self._notify = notify or (lambda method, payload: None)
        self._clock = clock or time.monotonic
        self._killed = False
        self._plans: dict[str, list[dict[str, Any]]] = {}
        self._voice: dict[str, dict[str, Any]] = {}
        self._approvals: dict[str, dict[str, Any]] = {}
        self._ids = itertools.count(1)
        self._sequence = itertools.count(1)

    # -- runtime ----------------------------------------------------------

    def _runtime_or_error(self) -> Any:
        if self._runtime is None:
            try:
                import savvy  # type: ignore[import-not-found]
            except ImportError as error:
                raise RpcError(
                    SAVVY_RUNTIME_MISSING_CODE,
                    "savvy runtime is not installed; install it with "
                    "`pip install savvy`",
                ) from error
            self._runtime = savvy
        return self._runtime

    def _call(self, name: str, **kwargs: Any) -> Any:
        runtime = self._runtime_or_error()
        handler = getattr(runtime, name, None)
        if handler is None:
            return None
        return handler(**kwargs)

    # -- notifications ----------------------------------------------------

    def _event(self, event_type: str, payload: dict[str, Any]) -> dict[str, Any]:
        return {
            "eventId": f"savvy-{next(self._sequence)}",
            "sequence": next(self._sequence),
            "type": event_type,
            "threadId": str(payload.get("planId") or payload.get("sessionId") or "savvy"),
            "turnId": None,
            "itemId": None,
            "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "payload": payload,
        }

    def emit_partial(self, session_id: str, text: str, final: bool) -> None:
        """Publish ``savvy.voice.partial`` (also called by runtime adapters)."""
        self._notify(
            "savvy.voice.partial",
            {"sessionId": session_id, "text": text, "final": bool(final)},
        )

    # -- approvals --------------------------------------------------------

    def record_approval(
        self,
        approval_id: str,
        decision: str,
        *,
        actor: str = "human",
        message: str | None = None,
    ) -> dict[str, Any]:
        """Record a resolved approval for the existing ``approval/respond`` id.

        Only ``actor="human"`` approvals may unlock a high-risk act; an agent
        can record a decision but cannot self-approve.
        """
        if not isinstance(approval_id, str) or not approval_id:
            raise RpcError(-32602, "approvalId must be a non-empty string")
        if decision not in ("approved_once", "approved_session", "denied"):
            raise RpcError(-32602, f"unknown approval decision: {decision}")
        record = dict(self._approvals.get(approval_id) or {})
        record.update(
            {
                "approvalId": approval_id,
                "decision": decision,
                "actor": actor,
                "message": message,
            }
        )
        self._approvals[approval_id] = record
        return record

    # -- methods ----------------------------------------------------------

    def voice_start(self, params: dict[str, Any]) -> dict[str, Any]:
        mode = params.get("mode", "hold")
        if mode not in ("hold", "toggle"):
            raise RpcError(-32602, "savvy/voice/start: mode must be hold or toggle")
        max_seconds = params.get("maxSeconds")
        if max_seconds is not None and (
            not isinstance(max_seconds, (int, float)) or max_seconds <= 0
        ):
            raise RpcError(-32602, "savvy/voice/start: maxSeconds must be positive")
        result = self._call(
            "start_voice",
            mode=mode,
            provider=params.get("provider"),
            language=params.get("language"),
            max_seconds=max_seconds,
        ) or {}
        session_id = str(result.get("sessionId") or f"voice-{next(self._ids)}")
        self._voice[session_id] = {"startedAt": self._clock(), "mode": mode}
        return {
            "sessionId": session_id,
            "transport": str(result.get("transport") or "local"),
            "sampleRate": int(result.get("sampleRate") or 16000),
        }

    def voice_stop(self, params: dict[str, Any]) -> dict[str, Any]:
        session_id = params.get("sessionId")
        if not isinstance(session_id, str) or not session_id:
            raise RpcError(-32602, "savvy/voice/stop requires sessionId")
        session = self._voice.get(session_id)
        if session is None:
            raise RpcError(
                -32602,
                f"savvy/voice/stop: no such voice session: {session_id} "
                "(savvy/voice/start must run first)",
            )
        result = self._call("stop_voice", session_id=session_id) or {}
        seconds = result.get("seconds")
        if not isinstance(seconds, (int, float)):
            seconds = max(0.0, self._clock() - float(session["startedAt"]))
        del self._voice[session_id]
        payload: dict[str, Any] = {
            "text": str(result.get("text") or ""),
            "seconds": float(seconds),
        }
        refused = result.get("refusedReason")
        if refused:
            payload["refusedReason"] = str(refused)
        return payload

    def dictation_write(self, params: dict[str, Any]) -> dict[str, Any]:
        text = params.get("text")
        if not isinstance(text, str):
            raise RpcError(-32602, "savvy/dictation/write requires text")
        target = params.get("target")
        if target is not None:
            if not isinstance(target, dict):
                raise RpcError(-32602, "savvy/dictation/write: target must be an object")
            if "ref" in target and not isinstance(target["ref"], int):
                raise RpcError(-32602, "savvy/dictation/write: target.ref must be an integer")
            if "app" in target and not isinstance(target["app"], str):
                raise RpcError(-32602, "savvy/dictation/write: target.app must be a string")
        result = self._call("write_dictation", text=text, target=target) or {}
        payload: dict[str, Any] = {
            "ok": bool(result.get("ok", True)),
            "sink": str(result.get("sink") or "clipboard"),
        }
        if result.get("reason"):
            payload["reason"] = str(result["reason"])
        return payload

    def computeruse_plan(self, params: dict[str, Any]) -> dict[str, Any]:
        instruction = params.get("instruction")
        if not isinstance(instruction, str) or not instruction.strip():
            raise RpcError(-32602, "savvy/computeruse/plan requires instruction")
        screen = params.get("screen")
        if (
            not isinstance(screen, dict)
            or not isinstance(screen.get("width"), (int, float))
            or not isinstance(screen.get("height"), (int, float))
        ):
            raise RpcError(
                -32602, "savvy/computeruse/plan requires screen.width and screen.height"
            )
        result = self._call(
            "plan",
            instruction=instruction,
            screen={"width": screen["width"], "height": screen["height"]},
            provider=params.get("provider"),
        ) or {}
        raw_steps = result.get("steps", []) if isinstance(result, dict) else result
        steps = [self._normalize_step(step) for step in raw_steps or []]
        plan_id = str(result.get("planId")) if isinstance(result, dict) and result.get("planId") else f"plan-{next(self._ids)}"
        self._plans[plan_id] = steps
        return {"planId": plan_id, "steps": steps}

    @staticmethod
    def _normalize_step(step: Any) -> dict[str, Any]:
        step = step if isinstance(step, dict) else {}
        risk = step.get("risk")
        # Fail closed: an unknown risk is treated as the most dangerous kind.
        if risk not in RISK_LEVELS:
            risk = "destructive"
        target: dict[str, Any] = {}
        raw_target = step.get("target")
        if isinstance(raw_target, dict):
            if isinstance(raw_target.get("ref"), int):
                target["ref"] = raw_target["ref"]
            point = raw_target.get("point")
            if (
                isinstance(point, (list, tuple))
                and len(point) == 2
                and all(isinstance(v, (int, float)) for v in point)
            ):
                target["point"] = [point[0], point[1]]
        return {
            "kind": str(step.get("kind") or "unknown"),
            "target": target,
            "risk": risk,
        }

    def computeruse_act(self, params: dict[str, Any]) -> dict[str, Any]:
        if self._killed:
            return {"status": "blocked", "reason": "killed"}
        plan_id = params.get("planId")
        step_index = params.get("stepIndex")
        if not isinstance(plan_id, str) or not plan_id:
            raise RpcError(-32602, "savvy/computeruse/act requires planId")
        if not isinstance(step_index, int) or step_index < 0:
            raise RpcError(-32602, "savvy/computeruse/act requires stepIndex")
        steps = self._plans.get(plan_id)
        if steps is None:
            raise RpcError(
                -32602, f"savvy/computeruse/act: unknown planId: {plan_id}"
            )
        if step_index >= len(steps):
            raise RpcError(
                -32602,
                f"savvy/computeruse/act: stepIndex {step_index} out of range "
                f"for plan {plan_id}",
            )
        step = steps[step_index]
        risk = str(step.get("risk") or "destructive")
        approval_id = params.get("approvalId")

        if risk in HIGH_RISK and not approval_id:
            pending_id = f"approval-{next(self._ids)}"
            self._approvals[pending_id] = {
                "approvalId": pending_id,
                "planId": plan_id,
                "stepIndex": step_index,
                "decision": "pending",
                "actor": None,
            }
            self._notify(
                "approval.requested",
                self._event(
                    "approval.requested",
                    {
                        "approvalId": pending_id,
                        "planId": plan_id,
                        "stepIndex": step_index,
                        "risk": risk,
                    },
                ),
            )
            return {
                "status": "needs-approval",
                "reason": f"approval required for risk={risk}",
            }

        if approval_id is not None:
            approval = self._approvals.get(str(approval_id))
            if approval is None:
                raise RpcError(
                    -32602, f"savvy/computeruse/act: unknown approvalId: {approval_id}"
                )
            if (
                approval.get("planId") != plan_id
                or approval.get("stepIndex") != step_index
            ):
                return {
                    "status": "blocked",
                    "reason": "approval does not match this plan step",
                }
            if approval.get("actor") != "human":
                return {
                    "status": "blocked",
                    "reason": "approval was not recorded by a human",
                }
            if approval.get("decision") not in APPROVED_DECISIONS:
                return {
                    "status": "blocked",
                    "reason": f"approval {approval.get('decision')}",
                }

        executed = self._call(
            "act", plan_id=plan_id, step_index=step_index, step=step
        ) or {}
        at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
        receipt_hash = hashlib.sha256(
            json.dumps(
                {
                    "planId": plan_id,
                    "stepIndex": step_index,
                    "step": step,
                    "at": at,
                    "evidence": executed if isinstance(executed, dict) else {},
                },
                sort_keys=True,
                separators=(",", ":"),
            ).encode("utf-8")
        ).hexdigest()
        self._notify(
            "savvy.computeruse.evidence",
            {
                "kind": "act",
                "receiptHash": receipt_hash,
                "at": at,
                "data": {"planId": plan_id, "stepIndex": step_index, "risk": risk},
            },
        )
        return {"status": "executed", "receiptHash": receipt_hash}

    def kill(self, _params: dict[str, Any] | None = None) -> dict[str, Any]:
        had_activity = bool(self._voice) or bool(self._plans)
        self._killed = True
        self._voice.clear()
        return {"stopped": had_activity}
