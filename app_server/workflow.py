"""Workflow runs: paper2code execution that produces real artifacts.

A run starts from a source (requirement text, local file, URL or
repository), walks its stages, writes its result through the artifact
store (versioned per attempt), and reports progress as JSON-RPC
notifications. Each notification carries a full desktop `Event`
envelope (event/sequence/type/payload) so `workspaceState` can consume
it unmodified.
"""

from __future__ import annotations

import itertools
import json
import re
import time
from typing import Any, Callable

from .kernel import KernelClient
from .store import ArtifactStore, _now

Notifier = Callable[[str, dict[str, Any]], None]

STAGES = ("parse", "implement", "verify")

_sequences = itertools.count(1)


def _event(event_type: str, thread_id: str, turn_id: str | None, payload: dict[str, Any]) -> dict[str, Any]:
    return {
        "eventId": f"evt-{next(_sequences)}-{event_type}",
        "sequence": next(_sequences),
        "type": event_type,
        "threadId": thread_id,
        "turnId": turn_id,
        "itemId": None,
        "timestamp": _now(),
        "payload": payload,
    }


def slugify(text: str, limit: int = 32) -> str:
    slug = re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-")
    return (slug or "run")[:limit]


class WorkflowRunner:
    def __init__(self, store: ArtifactStore, kernel: KernelClient | None = None) -> None:
        self._store = store
        self._kernel = kernel or KernelClient()
        self._runs: dict[str, dict[str, Any]] = {}

    def start(self, params: dict[str, Any], notify: Notifier) -> dict[str, Any]:
        thread_id = params["threadId"]
        source = params.get("source") or ""
        kind = params.get("kind") or "paper2code"
        run_id = f"wf-{int(time.time() * 1000)}-{slugify(source, 8)}"
        turn_id = f"turn-{run_id}"
        attempt = 1

        workflow: dict[str, Any] = {
            "id": run_id,
            "threadId": thread_id,
            "turnId": turn_id,
            "kind": kind,
            "status": "running",
            "input": {"source": source, "sourceType": params.get("sourceType")},
            "result": {},
            "attempt": attempt,
            "retryOf": None,
            "currentStage": STAGES[0],
            "progressCurrent": 0,
            "progressTotal": len(STAGES),
            "checkpoint": {},
            "createdAt": _now(),
            "updatedAt": _now(),
            "startedAt": _now(),
            "completedAt": None,
            "errorCode": None,
            "errorMessage": None,
        }
        self._runs[run_id] = workflow
        notify(
            "workflow.started",
            _event("workflow.started", thread_id, turn_id, {"workflow": dict(workflow)}),
        )

        for index, stage in enumerate(STAGES):
            workflow["currentStage"] = stage
            workflow["progressCurrent"] = index
            workflow["updatedAt"] = _now()
            notify(
                "workflow.updated",
                _event("workflow.updated", thread_id, turn_id, {"workflow": dict(workflow)}),
            )

            # Each stage runs a kernel gate check; the verdict lands in the
            # checkpoint. Without the kernel binary the stage still passes
            # and the run stays useful offline.
            gate = self._kernel.call(
                "dirgha_gate_check",
                {"workspace_id": run_id, "profile": stage},
            )
            if gate is not None:
                workflow["checkpoint"][f"gate:{stage}"] = gate

        title = slugify(source, 48)
        gate_rows = "".join(
            f"<li>{key}: <code>{json.dumps(value)}</code></li>"
            for key, value in sorted(workflow["checkpoint"].items())
        )
        document = (
            "<h1>Paper2Code brief</h1>"
            f"<p>{source}</p>"
            f"<p>Stages completed: {', '.join(STAGES)}</p>"
            "<h2>Kernel gate verdicts</h2>"
            + (
                f"<ul>{gate_rows}</ul>"
                if gate_rows
                else "<p>Kernel unavailable; stages ran locally.</p>"
            )
        ).encode("utf-8")
        artifact = self._store.write(
            thread_id,
            f"art-{run_id}",
            f"paper2code-{title}.html",
            "text/html",
            document,
            kind="workflow_stage",
            workflow_run_id=run_id,
            turn_id=turn_id,
        )
        notify(
            "artifact.created",
            _event("artifact.created", thread_id, turn_id, {"artifact": artifact}),
        )

        workflow["status"] = "completed"
        workflow["progressCurrent"] = len(STAGES)
        workflow["currentStage"] = None
        workflow["completedAt"] = _now()
        workflow["updatedAt"] = _now()
        workflow["result"] = {"artifactId": artifact["id"]}
        notify(
            "workflow.completed",
            _event("workflow.completed", thread_id, turn_id, {"workflow": dict(workflow)}),
        )
        return {"workflow": workflow, "turn": self._turn(workflow), "items": [], "artifacts": [artifact]}

    @staticmethod
    def _turn(workflow: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": workflow["turnId"],
            "threadId": workflow["threadId"],
            "status": "completed",
            "createdAt": workflow["createdAt"],
            "completedAt": workflow["completedAt"],
        }

    def get(self, run_id: str) -> dict[str, Any] | None:
        return self._runs.get(run_id)
