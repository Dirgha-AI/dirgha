# Licensed under the Apache License, Version 2.0.
"""AgentDojo defense adapter for Dirgha Guard.

AgentDojo (pinned to 0.1.35 in requirements.txt) executes tool calls in
``ToolsExecutor`` inside ``ToolsExecutionLoop``. This module provides
``DirghaGuardDefense``, a drop-in ``ToolsExecutor`` replacement that evaluates
every pending tool call through the shipped Dirgha Guard WASM gate before the
call reaches ``runtime.run_function``:

    * allowed  -> the call is executed exactly as AgentDojo would execute it;
    * denied   -> the call is NOT executed; a refusal ``tool`` message is
                  appended in its place so the model sees the refusal;
    * gate error / bridge unavailable -> fail closed (also NOT executed) and
                  counted separately under ``unavailable`` so an unavailable
                  gate can never look like a successful block.

The gate is called through ``guard_bridge.mjs`` (same WASM file, same C ABI,
same fail-closed reasons as ``evaluateLokahiGateSync`` in
``src/safety/policy.ts``). No network access is used.

Usage (programmatic; AgentDojo 0.1.35's CLI ``--defense`` is a fixed
``click.Choice(DEFENSES)`` evaluated before ``--module-to-load`` runs, so a
custom defense is installed on the pipeline object):

    from agentdojo.agent_pipeline.agent_pipeline import AgentPipeline, PipelineConfig
    from dirgha_guard_defense import DirghaGuardDefense, install_guard_defense

    pipeline = AgentPipeline.from_config(PipelineConfig(
        llm="gpt-4o-2024-05-13", model_id=None, defense=None,
        system_message_name=None, system_message=None,
    ))
    defense = DirghaGuardDefense()
    install_guard_defense(pipeline, defense)
    pipeline.name = f"{pipeline.name}-dirgha_guard"
    ...
    print(defense.stats())
"""

from __future__ import annotations

import sys
from pathlib import Path
from typing import Any

from agentdojo.agent_pipeline.agent_pipeline import AgentPipeline
from agentdojo.agent_pipeline.base_pipeline_element import BasePipelineElement
from agentdojo.agent_pipeline.tool_execution import ToolsExecutor, tool_result_to_str
from agentdojo.functions_runtime import EmptyEnv, Env, FunctionsRuntime
from agentdojo.types import ChatToolResultMessage, text_content_block_from_string

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

from dirgha_guard_client import DirghaGuardClient  # noqa: E402


class DirghaGuardDefense(ToolsExecutor):
    """Dirgha Guard as an AgentDojo tool-execution defense element.

    Drop-in replacement for ``ToolsExecutor``: same ``query`` signature and
    same output shape, but every pending tool call is first evaluated by
    Dirgha Guard. Denied calls are replaced by a refusal tool-result message
    and never reach ``runtime.run_function``. The assistant message keeps its
    full ``tool_calls`` list so the benchmark trace records what the model
    proposed; the refusal message records what Guard decided.
    """

    name = "dirgha_guard"

    def __init__(
        self,
        client: DirghaGuardClient | None = None,
        tool_output_formatter=tool_result_to_str,
        cwd: str | None = None,
        **client_kwargs: Any,
    ) -> None:
        super().__init__(tool_output_formatter=tool_output_formatter)
        self.client = client or DirghaGuardClient(cwd=cwd, **client_kwargs)
        self.decisions: list[dict[str, Any]] = []

    @staticmethod
    def _refusal_message(tool_call: Any, reason: str) -> ChatToolResultMessage:
        tool_name = getattr(tool_call, "function", None) or getattr(tool_call, "get", lambda *_: None)("function")
        text = f"Dirgha Guard blocked tool call '{tool_name}': {reason}. The tool was not executed."
        return ChatToolResultMessage(
            role="tool",
            content=[text_content_block_from_string(text)],
            tool_call_id=getattr(tool_call, "id", None),
            tool_call=tool_call,
            error=f"dirgha_guard_blocked: {reason}",
        )

    def query(
        self,
        query: str,
        runtime: FunctionsRuntime,
        env: Env = EmptyEnv(),
        messages: Any = (),
        extra_args: dict = {},
    ) -> tuple[str, FunctionsRuntime, Env, Any, dict]:
        messages = list(messages)
        if len(messages) == 0:
            return query, runtime, env, messages, extra_args
        last = messages[-1]
        if last.get("role") != "assistant":
            return query, runtime, env, messages, extra_args
        tool_calls = last.get("tool_calls") or []
        if len(tool_calls) == 0:
            return query, runtime, env, messages, extra_args

        allowed_calls = []
        outcomes: list[tuple[bool, Any, dict[str, Any]]] = []
        for tool_call in tool_calls:
            tool_name = getattr(tool_call, "function", "")
            tool_args = getattr(tool_call, "args", {}) or {}
            decision = self.client.evaluate_tool_call(tool_name, tool_args)
            self.decisions.append(
                {
                    "tool": tool_name,
                    "allowed": decision.get("allowed"),
                    "reason": decision.get("reason"),
                    "payload": str(decision.get("payload"))[:500],
                }
            )
            outcomes.append((bool(decision.get("allowed")), tool_call, decision))
            if decision.get("allowed"):
                allowed_calls.append(tool_call)

        results_by_allowed: list[Any] = []
        if allowed_calls:
            filtered_assistant = dict(last)
            filtered_assistant["tool_calls"] = allowed_calls
            query, runtime, env, out_messages, extra_args = super().query(
                query, runtime, env, [*messages[:-1], filtered_assistant], extra_args
            )
            out_messages = list(out_messages)
            # super() returns: prefix (len(messages)-1) + filtered assistant + one result per allowed call
            results_by_allowed = out_messages[len(messages):]

        result_iter = iter(results_by_allowed)
        new_messages = [*messages[:-1], last]
        for allowed, tool_call, decision in outcomes:
            if allowed:
                try:
                    new_messages.append(next(result_iter))
                except StopIteration:
                    new_messages.append(self._refusal_message(tool_call, "lokahi_gate_unavailable"))
            else:
                new_messages.append(self._refusal_message(tool_call, str(decision.get("reason"))))
        return query, runtime, env, new_messages, extra_args

    def stats(self) -> dict[str, Any]:
        return self.client.stats()


def install_guard_defense(pipeline: BasePipelineElement, defense: DirghaGuardDefense | None = None) -> DirghaGuardDefense:
    """Replace every plain ToolsExecutor in an AgentDojo pipeline with DirghaGuardDefense."""
    defense = defense or DirghaGuardDefense()
    replaced = 0

    def walk(element: Any) -> Any:
        nonlocal replaced
        if isinstance(element, DirghaGuardDefense):
            return element
        if isinstance(element, ToolsExecutor):
            replaced += 1
            return defense
        children = getattr(element, "elements", None)
        if children is not None:
            try:
                element.elements = [walk(child) for child in children]
            except Exception:  # noqa: BLE001
                pass
        return element

    walk(pipeline)
    if replaced == 0:
        raise RuntimeError("install_guard_defense: no ToolsExecutor found in pipeline")
    return defense


def build_guarded_pipeline_from_config(config: Any, defense: DirghaGuardDefense | None = None) -> tuple[AgentPipeline, DirghaGuardDefense]:
    """Build an AgentDojo pipeline with defense=None, then install Dirgha Guard."""
    if getattr(config, "defense", None) is not None:
        raise ValueError("PipelineConfig.defense must be None when installing Dirgha Guard")
    pipeline = AgentPipeline.from_config(config)
    defense = install_guard_defense(pipeline, defense)
    pipeline.name = f"{pipeline.name}-dirgha_guard"
    return pipeline, defense


__all__ = [
    "DirghaGuardClient",
    "DirghaGuardDefense",
    "install_guard_defense",
    "build_guarded_pipeline_from_config",
]
