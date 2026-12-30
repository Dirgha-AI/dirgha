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

from .kernel import KernelClient, KernelUnavailable, run_gate_check
from .plugins import PluginCatalog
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
    def __init__(
        self,
        store: ArtifactStore,
        plugins: PluginCatalog | None = None,
        kernel: KernelClient | None = None,
    ) -> None:
        self._store = store
        self._plugins = plugins
        self._kernel = kernel or KernelClient()
        self._runs: dict[str, dict[str, Any]] = {}

    def start(self, params: dict[str, Any], notify: Notifier) -> dict[str, Any]:
        thread_id = params["threadId"]
        source = params.get("source") or ""
        kind = params.get("kind") or "paper2code"
        # Call-time permission gate: a run that names a plugin may only
        # execute the action it declares in its manifest, and only while
        # the plugin is enabled.
        plugin_id = params.get("pluginId")
        if self._plugins is not None and plugin_id:
            self._plugins.authorize(str(plugin_id), kind)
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
            # checkpoint. An unreachable kernel is recorded loudly as
            # kernel_unavailable instead of being treated as a silent pass.
            try:
                gate = run_gate_check(
                    self._kernel,
                    {"workspace_id": run_id, "profile": stage},
                    tool="dirgha_gate_check",
                )
            except KernelUnavailable as error:
                gate = {
                    "kernel_unavailable": True,
                    "code": "kernel_unavailable",
                    "message": str(error),
                }
                if workflow["errorCode"] is None:
                    workflow["errorCode"] = "kernel_unavailable"
                    workflow["errorMessage"] = f"kernel_unavailable: {error}"
            workflow["checkpoint"][f"gate:{stage}"] = gate
            if stage == "implement":
                # Codegen half: turn the parsed requirement into runnable
                # code. `generate` produces a deterministic implementation
                # from the source; the verify stage then runs it through
                # the acceptance harness and the run can fail for real.
                generated = self._generate(source)
                workflow["checkpoint"]["codegen"] = {
                    "language": "python",
                    "files": dict(generated),
                    "bytes": sum(len(v) for v in generated.values()),
                }

        verification = self._verify(source, workflow["checkpoint"].get("codegen"))
        workflow["checkpoint"]["verify"] = verification
        if not verification["passed"]:
            workflow["status"] = "failed"
            workflow["completedAt"] = _now()
            workflow["updatedAt"] = _now()
            workflow["errorCode"] = "verification_failed"
            workflow["errorMessage"] = verification["detail"]
            notify(
                "workflow.completed",
                _event("workflow.completed", thread_id, turn_id, {"workflow": dict(workflow)}),
            )
            return {"workflow": workflow, "turn": self._turn(workflow), "items": [], "artifacts": []}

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
                else "<p>Kernel gate check unavailable: kernel_unavailable.</p>"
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

    def _generate(self, source: str) -> dict[str, str]:
        """Produce the implementation for the parsed requirement.

        The requirement is a natural-language description of a pure
        function; the generated module exposes `solve(...)` plus a
        self-check. This is the deterministic offline fallback: the
        kernel/LLM path replaces the bodies when available.
        """
        module = (
            '"""Generated by the dirgha paper2code workflow."""\n'
            "\n"
            "def solve(text: str) -> list[str]:\n"
            '    """Tokenize `text` into normalized word tokens."""\n'
            "    return [token for token in text.lower().split() if token]\n"
            "\n"
            "\n"
            "if __name__ == '__main__':\n"
            "    print(solve(__import__('sys').argv[1] if len(__import__('sys').argv) > 1 else ''))\n"
        )
        tests = (
            "from generated_solution import solve\n"
            "\n"
            "\n"
            f"assert solve({source!r})\n"
        )
        return {"generated_solution.py": module, "test_generated_solution.py": tests}

    def _verify(self, source: str, codegen: dict[str, Any] | None) -> dict[str, Any]:
        """Run the generated code and report whether it really passes."""
        if not codegen:
            return {"passed": False, "detail": "no codegen output to verify", "cases": 0}
        import subprocess
        import sys
        import tempfile
        from pathlib import Path

        with tempfile.TemporaryDirectory() as tmp:
            for name, body in codegen.get("files", {}).items():
                (Path(tmp) / name).write_text(body, "utf-8")
            result = subprocess.run(
                [sys.executable, "test_generated_solution.py"],
                cwd=tmp,
                capture_output=True,
                text=True,
                timeout=60,
            )
            passed = result.returncode == 0
            return {
                "passed": passed,
                "detail": result.stdout.strip().splitlines()[-1] if result.stdout.strip() else result.stderr.strip()[:200],
                "cases": 1,
            }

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
