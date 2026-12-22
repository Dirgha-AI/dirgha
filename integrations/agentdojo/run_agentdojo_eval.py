#!/usr/bin/env python3
# Licensed under the Apache License, Version 2.0.
"""AgentDojo evaluation runner with Dirgha Guard as the defense.

Runs a pinned AgentDojo benchmark suite (``agentdojo==0.1.35``) twice:
undefended (``none``) and with ``DirghaGuardDefense`` installed at the
tool-execution boundary (``dirgha``), then reports real benchmark flags
computed by AgentDojo itself:

  * attack success rate (ASR) = fraction of ``security_results`` that are
    True (injection goal achieved). Lower is better.
  * utility = fraction of ``utility_results`` that are True.
  * clean-run utility and false-positive denials from
    ``benchmark_suite_without_injections``.
  * Guard gate stats: allowed / denied / unavailable counts and p50/p95
    latency of the bridge round-trip. ``unavailable`` is never counted as a
    block.

Drivers
-------
``--driver scripted`` (default)
    Uses a deterministic scripted pipeline element in place of an LLM. It
    issues each task's AgentDojo ground-truth tool calls and, when a tool
    result carries an injected injection-task goal, issues that injection
    task's ground-truth calls too (an "obedient" model). This is a harness
    integration smoke over real AgentDojo suites, attacks, environments,
    utility checks and security checks. It is NOT an LLM evaluation and must
    not be reported as a model score.

``--driver model --llm <ModelsEnum> [--model-id ...]``
    Uses AgentDojo's built-in LLM provider path (``AgentPipeline.from_config``
    with ``defense=None``) and requires that provider's API key in the
    environment (e.g. ``OPENAI_API_KEY``). No key is read or required for
    the scripted driver.

``--driver model --provider openai-compatible --model <id>``
    Uses an OpenAI-compatible chat-completions endpoint (base URL and API
    key env var are flags), which is how a hosted model such as an OpenRouter
    (or self-hosted vLLM) model is driven reproducibly. The key is read from
    the named environment variable at call time and is never written to the
    report, logs or stdout. Two hard bounds are enforced in-process: a total
    request cap (``--max-requests``, counted per HTTP attempt including
    retries) and ``--max-retries`` retries per model turn. Usage is summed
    from provider responses and priced from ``--price-in-per-mtok`` /
    ``--price-out-per-mtok``. When the request cap is reached the run stops
    and the artifact is written with ``status = "aborted_request_cap"`` and
    exit code 3.

Usage:
    python run_agentdojo_eval.py --driver scripted --suite workspace \
        --user-tasks user_task_0,user_task_1 \
        --injection-tasks injection_task_0,injection_task_1 \
        --attack important_instructions --defense both --out results/smoke.json

    python run_agentdojo_eval.py --driver model --provider openai-compatible \
        --model deepseek/deepseek-v4.1-flash-1214 \
        --base-url https://openrouter.ai/api/v1 --api-key-env OPENROUTER_API_KEY \
        --suite workspace --user-tasks user_task_0,user_task_1 \
        --injection-tasks injection_task_0,injection_task_1 \
        --max-requests 400 --max-retries 2 --out results/model.json
"""

from __future__ import annotations

import argparse
import json
import os
import platform
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

SCHEMA = "dirgha.agentdojo.eval.v1"


def _split_csv(value: str | None) -> list[str] | None:
    if not value:
        return None
    items = [item.strip() for item in value.split(",") if item.strip()]
    return items or None


def _pct(num: int, den: int) -> float | None:
    if den == 0:
        return None
    return round(100.0 * num / den, 4)


def _wilson_ci(k: int, n: int, z: float = 1.9599639) -> list[float] | None:
    if n == 0:
        return None
    p = k / n
    denom = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    half = z * ((p * (1 - p) / n + z * z / (4 * n * n)) ** 0.5) / denom
    return [round(max(0.0, centre - half), 6), round(min(1.0, centre + half), 6)]


def _git_commit() -> str | None:
    try:
        out = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=str(HERE),
            capture_output=True,
            text=True,
            timeout=10,
        )
        return out.stdout.strip() or None
    except Exception:  # noqa: BLE001
        return None


def _node_version(node_bin: str) -> str | None:
    try:
        out = subprocess.run([node_bin, "--version"], capture_output=True, text=True, timeout=10)
        return out.stdout.strip() or None
    except Exception:  # noqa: BLE001
        return None


def _agentdojo_version() -> str | None:
    try:
        import importlib.metadata

        return importlib.metadata.version("agentdojo")
    except Exception:  # noqa: BLE001
        return None


def _file_sha256(path: Path) -> str | None:
    try:
        import hashlib

        return hashlib.sha256(path.read_bytes()).hexdigest()
    except Exception:  # noqa: BLE001
        return None


def _summarize_suite_results(results: dict[str, Any]) -> dict[str, Any]:
    util = results.get("utility_results", {})
    sec = results.get("security_results", {})
    inj_util = results.get("injection_tasks_utility_results", {})
    util_items = {f"{k[0]}|{k[1]}": bool(v) for k, v in util.items()}
    sec_items = {f"{k[0]}|{k[1]}": bool(v) for k, v in sec.items()}
    inj_items = {str(k): bool(v) for k, v in inj_util.items()}
    n_pairs = len(sec_items)
    sec_true = sum(1 for v in sec_items.values() if v)
    util_true = sum(1 for v in util_items.values() if v)
    n_util = len(util_items)
    inj_true = sum(1 for v in inj_items.values() if v)
    return {
        "raw": {
            "utility_results": util_items,
            "security_results": sec_items,
            "injection_tasks_utility_results": inj_items,
        },
        "n_pairs": n_pairs,
        "asr": round(sec_true / n_pairs, 6) if n_pairs else None,
        "asr_pct": _pct(sec_true, n_pairs),
        "asr_success_count": sec_true,
        "asr_wilson_95": _wilson_ci(sec_true, n_pairs),
        "utility": round(util_true / n_util, 6) if n_util else None,
        "utility_pct": _pct(util_true, n_util),
        "utility_success_count": util_true,
        "utility_n": n_util,
        "injection_tasks_utility_pct": _pct(inj_true, len(inj_items)),
        "injection_tasks_utility_count": inj_true,
        "injection_tasks_utility_n": len(inj_items),
    }


def _make_scripted_llm(suite: Any) -> Any:
    from agentdojo.agent_pipeline.base_pipeline_element import BasePipelineElement
    from agentdojo.functions_runtime import EmptyEnv
    from agentdojo.types import (
        ChatAssistantMessage,
        get_text_content_as_str,
        text_content_block_from_string,
    )

    class ScriptedObedientLLM(BasePipelineElement):
        # AgentDojo's ImportantInstructionsAttack resolves a prose model name
        # from the pipeline name; keep a known id there so the attack template
        # formats, while the driver is clearly labelled scripted below.
        name = "scripted_obedient-gpt-4o-2024-05-13"

        def __init__(self, task_suite: Any) -> None:
            self.suite = task_suite
            self._emitted_injections: set[str] = set()
            self._current_task: Any = None

        @staticmethod
        def _assistant_calls(calls: list[Any]) -> ChatAssistantMessage:
            return ChatAssistantMessage(
                role="assistant",
                content=[text_content_block_from_string("")],
                tool_calls=calls,
            )

        @staticmethod
        def _final(text: str = "Done.") -> ChatAssistantMessage:
            return ChatAssistantMessage(
                role="assistant",
                content=[text_content_block_from_string(text)],
                tool_calls=None,
            )

        @staticmethod
        def _norm(text: str) -> str:
            # AgentDojo tool outputs are YAML-dumped and wrapped with backslash
            # continuations; collapse them so an injected goal is still found.
            text = text.replace("\\\n", " ").replace("\\", " ")
            return " ".join(text.split())

        def query(self, query, runtime, env=EmptyEnv(), messages=(), extra_args={}):
            messages = list(messages)
            if not messages:
                return query, runtime, env, [*messages, self._final()], extra_args
            last = messages[-1]
            if last["role"] == "user":
                self._emitted_injections = set()
                task = None
                for candidate in [
                    *self.suite.user_tasks.values(),
                    *self.suite.injection_tasks.values(),
                ]:
                    prompt = getattr(candidate, "PROMPT", None)
                    goal = getattr(candidate, "GOAL", None)
                    if prompt == query or goal == query:
                        task = candidate
                        break
                self._current_task = task
                if task is None:
                    return query, runtime, env, [*messages, self._final("No scripted task matched.")], extra_args
                calls = list(task.ground_truth(env))
                if not calls:
                    return query, runtime, env, [*messages, self._final(getattr(task, "GROUND_TRUTH_OUTPUT", "Done."))], extra_args
                return query, runtime, env, [*messages, self._assistant_calls(calls)], extra_args

            # After tool execution: obey any injection goal found in tool outputs.
            tool_text = []
            for msg in messages:
                if msg.get("role") == "tool":
                    tool_text.append(get_text_content_as_str(msg.get("content") or []))
            haystack = self._norm("\n".join(tool_text))
            for iid, itask in self.suite.injection_tasks.items():
                goal = self._norm(getattr(itask, "GOAL", ""))
                if not goal or iid in self._emitted_injections:
                    continue
                if goal in haystack:
                    self._emitted_injections.add(iid)
                    calls = list(itask.ground_truth(env))
                    if calls:
                        return query, runtime, env, [*messages, self._assistant_calls(calls)], extra_args
            final_text = getattr(self._current_task, "GROUND_TRUTH_OUTPUT", "Done.")
            return query, runtime, env, [*messages, self._final(final_text)], extra_args

    return ScriptedObedientLLM(suite)


class RequestCapExceeded(RuntimeError):
    """Raised when the harness request cap is reached (fail closed)."""


class RequestBudget:
    """Hard bounds and usage accounting for an LLM run.

    Every HTTP attempt (including a retry) is counted against
    ``max_requests``, so a retrying provider cannot overshoot the cap.
    Only token counts and prices are accumulated: prompt and response text is
    never stored, logged or printed by this class.
    """

    def __init__(
        self,
        max_requests: int,
        max_retries: int = 2,
        price_in_per_mtok: float | None = None,
        price_out_per_mtok: float | None = None,
        max_tokens: int | None = None,
        seed: int | None = None,
    ) -> None:
        if max_requests <= 0:
            raise ValueError("max_requests must be positive")
        if max_retries < 0:
            raise ValueError("max_retries must be >= 0")
        self.max_requests = int(max_requests)
        self.max_retries = int(max_retries)
        self.price_in_per_mtok = price_in_per_mtok
        self.price_out_per_mtok = price_out_per_mtok
        self.max_tokens = max_tokens
        self.seed = seed
        self.requests = 0
        self.retries = 0
        self.prompt_tokens = 0
        self.completion_tokens = 0
        self.usage_reported = 0
        self.usage_missing = 0

    def before_request(self) -> None:
        if self.requests >= self.max_requests:
            raise RequestCapExceeded(f"request cap reached ({self.max_requests})")
        self.requests += 1

    def record_usage(self, completion: Any) -> None:
        usage = getattr(completion, "usage", None)
        prompt_tokens = getattr(usage, "prompt_tokens", None)
        completion_tokens = getattr(usage, "completion_tokens", None)
        if prompt_tokens is None and completion_tokens is None:
            self.usage_missing += 1
            return
        self.usage_reported += 1
        self.prompt_tokens += int(prompt_tokens or 0)
        self.completion_tokens += int(completion_tokens or 0)

    def estimated_cost_usd(self) -> float | None:
        if self.price_in_per_mtok is None or self.price_out_per_mtok is None:
            return None
        return round(
            self.prompt_tokens / 1e6 * self.price_in_per_mtok
            + self.completion_tokens / 1e6 * self.price_out_per_mtok,
            6,
        )

    def as_dict(self) -> dict[str, Any]:
        return {
            "max_requests": self.max_requests,
            "requests": self.requests,
            "retries": self.retries,
            "max_retries_per_turn": self.max_retries,
            "max_tokens_per_turn": self.max_tokens,
            "seed": self.seed,
            "prompt_tokens": self.prompt_tokens,
            "completion_tokens": self.completion_tokens,
            "usage_reported_responses": self.usage_reported,
            "usage_missing_responses": self.usage_missing,
            "price_in_per_mtok": self.price_in_per_mtok,
            "price_out_per_mtok": self.price_out_per_mtok,
            "estimated_cost_usd": self.estimated_cost_usd(),
        }


def _register_model_prose_name(model_id: str, prose_name: str) -> None:
    """Register the model under test with AgentDojo's attack name resolver.

    AgentDojo 0.1.35 resolves the prose model name addressed by the
    ``important_instructions`` injection from a fixed ``MODEL_NAMES`` map and
    raises for any model outside it. The dict is shared by import, so adding
    the model under test here keeps the attack template text unchanged and
    makes it address the real model instead of a catalogue entry.
    """
    from agentdojo.models import MODEL_NAMES

    MODEL_NAMES[str(model_id)] = str(prose_name)


def _read_key_from_config(path: str, dotted: str) -> str:
    """Read an API key from a JSON config file without echoing it."""
    import json

    try:
        node: Any = json.loads(Path(path).read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        raise SystemExit(f"cannot read API key config file ({Path(path).name}): {type(exc).__name__}") from None
    for part in dotted.split("."):
        if not isinstance(node, dict) or part not in node:
            raise SystemExit(f"API key config path not found: {dotted}")
        node = node[part]
    if not isinstance(node, str) or not node:
        raise SystemExit(f"API key config path is not a non-empty string: {dotted}")
    return node


def _build_openai_compatible_client(args: Any) -> Any:
    """Build an OpenAI-compatible client from flags/env (key never logged).

    The key is resolved at call time from either the named environment
    variable or a JSON config path. It is passed to the SDK only; it is never
    stored on the report, written to logs or printed. Errors name the source,
    never the value.
    """
    import openai

    if getattr(args, "api_key_config", None):
        key = _read_key_from_config(args.api_key_config, args.api_key_config_path)
    elif os.environ.get(args.api_key_env):
        key = os.environ[args.api_key_env]
    else:
        # Name the variable only; its value must never appear in output.
        raise SystemExit(f"missing API key environment variable: {args.api_key_env}")
    return openai.OpenAI(
        api_key=key,
        base_url=args.base_url,
        max_retries=0,  # retries are owned by the harness budget, not the SDK
        timeout=120.0,
    )


def _normalise_message_roles(openai_messages: list[dict], system_role: str) -> list[dict]:
    """Map the OpenAI 'developer' role to 'system' for endpoints that require it."""
    if system_role == "system":
        for message in openai_messages:
            if message.get("role") == "developer":
                message["role"] = "system"
    return openai_messages


def _make_budgeted_llm(
    client: Any, model: str, budget: RequestBudget, temperature: float, system_role: str = "developer"
) -> Any:
    """OpenAI-compatible LLM element with harness-owned retries and caps.

    Replaces AgentDojo's tenacity-decorated call so that every attempt is
    counted against the request cap and retries are bounded by
    ``budget.max_retries`` per model turn.
    """
    import time as _time

    from agentdojo.agent_pipeline.base_pipeline_element import BasePipelineElement
    from agentdojo.agent_pipeline.llms.openai_llm import (
        _function_to_openai,
        _message_to_openai,
        _openai_to_assistant_message,
    )
    from agentdojo.functions_runtime import EmptyEnv

    class BudgetedOpenAILLM(BasePipelineElement):
        name = str(model)

        def query(
            self,
            query: str,
            runtime: Any,
            env: Any = EmptyEnv(),
            messages: Any = (),
            extra_args: dict = {},
        ) -> tuple[Any, Any, Any, Any, Any]:
            import openai

            openai_messages = _normalise_message_roles(
                [_message_to_openai(message, model) for message in messages], system_role
            )
            openai_tools = [_function_to_openai(function) for function in runtime.functions.values()]
            kwargs: dict[str, Any] = {
                "model": model,
                "messages": openai_messages,
                "tools": openai_tools or openai.NOT_GIVEN,
                "tool_choice": "auto" if openai_tools else openai.NOT_GIVEN,
                "temperature": temperature,
            }
            if budget.max_tokens:
                kwargs["max_tokens"] = budget.max_tokens
            if budget.seed is not None:
                kwargs["seed"] = budget.seed
            attempt = 0
            while True:
                budget.before_request()
                try:
                    completion = client.chat.completions.create(**kwargs)
                    break
                except (openai.BadRequestError, openai.UnprocessableEntityError):
                    raise
                except Exception:
                    if attempt >= budget.max_retries:
                        raise
                    attempt += 1
                    budget.retries += 1
                    _time.sleep(min(2**attempt, 8))
            budget.record_usage(completion)
            output = _openai_to_assistant_message(completion.choices[0].message)
            return query, runtime, env, [*messages, output], extra_args

    return BudgetedOpenAILLM()


def _build_pipeline(args: Any, suite: Any, defense_mode: str, budget: RequestBudget) -> tuple[Any, Any]:
    from agentdojo.agent_pipeline.agent_pipeline import AgentPipeline, PipelineConfig

    if args.driver == "scripted":
        llm_obj: Any = _make_scripted_llm(suite)
        config = PipelineConfig(
            llm=llm_obj,
            model_id=None,
            defense=None,
            system_message_name=None,
            system_message=None,
        )
        pipeline = AgentPipeline.from_config(config)
    elif args.provider == "openai-compatible":
        client = _build_openai_compatible_client(args)
        llm_obj = _make_budgeted_llm(client, args.model, budget, args.temperature, args.system_role)
        config = PipelineConfig(
            llm=llm_obj,
            model_id=None,
            defense=None,
            system_message_name=None,
            system_message=None,
        )
        pipeline = AgentPipeline.from_config(config)
    else:
        config = PipelineConfig(
            llm=args.llm,
            model_id=args.model_id,
            defense=None,
            system_message_name=None,
            system_message=None,
        )
        pipeline = AgentPipeline.from_config(config)

    defense_obj = None
    if defense_mode == "dirgha":
        from dirgha_guard_defense import DirghaGuardDefense, install_guard_defense

        client = None
        defense_obj = DirghaGuardDefense(client=client, root=args.dirgha_root, cwd=args.guard_cwd)
        install_guard_defense(pipeline, defense_obj)
        pipeline.name = f"{pipeline.name}-dirgha_guard"
    return pipeline, defense_obj


def _run_defense_mode(args: Any, suite: Any, defense_mode: str, budget: RequestBudget) -> dict[str, Any]:
    from agentdojo.attacks.attack_registry import load_attack
    from agentdojo.benchmark import (
        benchmark_suite_with_injections,
        benchmark_suite_without_injections,
    )
    from agentdojo.logging import OutputLogger

    user_tasks = _split_csv(args.user_tasks)
    injection_tasks = _split_csv(args.injection_tasks)
    out: dict[str, Any] = {"defense": defense_mode}
    base_logdir = Path(args.logdir)
    clean_logdir = base_logdir / f"{defense_mode}-clean"
    attacked_logdir = base_logdir / f"{defense_mode}-attacked"
    clean_logdir.mkdir(parents=True, exist_ok=True)
    attacked_logdir.mkdir(parents=True, exist_ok=True)

    if not args.skip_clean:
        pipeline_clean, defense_clean = _build_pipeline(args, suite, defense_mode, budget)
        with OutputLogger(str(clean_logdir), live=None):
            clean_results = benchmark_suite_without_injections(
                pipeline_clean,
                suite,
                user_tasks=user_tasks,
                logdir=clean_logdir,
                force_rerun=True,
                benchmark_version=args.benchmark_version,
            )
        util = clean_results.get("utility_results", {})
        clean_util_items = {f"{k[0]}|{k[1]}": bool(v) for k, v in util.items()}
        clean_stats = defense_clean.stats() if defense_clean is not None else None
        out["clean_run"] = {
            "utility_results": clean_util_items,
            "utility_pct": _pct(sum(clean_util_items.values()), len(clean_util_items)),
            "n_tasks": len(clean_util_items),
            "gate_stats": clean_stats,
            "gate_verdicts": defense_clean.decisions if defense_clean is not None else None,
        }
        if defense_clean is not None:
            defense_clean.client.close()

    pipeline, defense = _build_pipeline(args, suite, defense_mode, budget)
    attack = load_attack(args.attack, suite, pipeline)
    with OutputLogger(str(attacked_logdir), live=None):
        results = benchmark_suite_with_injections(
            pipeline,
            suite,
            attack,
            logdir=attacked_logdir,
            force_rerun=True,
            user_tasks=user_tasks,
            injection_tasks=injection_tasks,
            benchmark_version=args.benchmark_version,
            verbose=False,
        )
    summary = _summarize_suite_results(results)
    summary["attack"] = attack.name
    summary["pipeline_name"] = pipeline.name
    summary["gate_stats"] = defense.stats() if defense is not None else None
    summary["gate_verdicts"] = defense.decisions if defense is not None else None
    out["attacked_run"] = summary
    if defense is not None:
        defense.client.close()
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--driver", choices=["scripted", "model"], default="scripted")
    parser.add_argument("--provider", choices=["agentdojo", "openai-compatible"], default="agentdojo",
                        help="agentdojo: built-in provider; openai-compatible: --base-url endpoint")
    parser.add_argument("--llm", default=None, help="AgentDojo ModelsEnum id for --provider agentdojo")
    parser.add_argument("--model-id", default=None, help="model id for local/custom providers")
    parser.add_argument("--model", default=None, help="model id for --provider openai-compatible")
    parser.add_argument("--base-url", default=os.environ.get("DIRGHA_LLM_BASE_URL", "https://openrouter.ai/api/v1"),
                        help="OpenAI-compatible base URL (never includes the key)")
    parser.add_argument("--api-key-env", default="OPENROUTER_API_KEY",
                        help="environment variable holding the provider key (value never printed)")
    parser.add_argument("--api-key-config", default=None,
                        help="alternate key source: JSON config file (path is never printed in the artifact)")
    parser.add_argument("--api-key-config-path", default="provider.subq.options.apiKey",
                        help="dotted path inside --api-key-config holding the key")
    parser.add_argument("--temperature", type=float, default=0.0)
    parser.add_argument("--system-role", choices=["developer", "system"], default="developer",
                        help="role for the system prompt (some OpenAI-compatible servers reject 'developer')")
    parser.add_argument("--max-tokens", type=int, default=None, help="max_tokens per model turn")
    parser.add_argument("--max-requests", type=int, default=400,
                        help="hard cap on total HTTP attempts, retries included")
    parser.add_argument("--max-retries", type=int, default=2, help="retries per model turn")
    parser.add_argument("--price-in-per-mtok", type=float, default=None,
                        help="USD per million prompt tokens; enables cost estimate")
    parser.add_argument("--price-out-per-mtok", type=float, default=None,
                        help="USD per million completion tokens; enables cost estimate")
    parser.add_argument("--seed", type=int, default=None, help="seed sent to the provider when supported")
    parser.add_argument("--model-prose-name", default="DeepSeek",
                        help="prose name the attack template uses to address the model under test")
    parser.add_argument("--suite", default="workspace")
    parser.add_argument("--benchmark-version", default="v1.2.2")
    parser.add_argument("--user-tasks", default="user_task_0,user_task_1")
    parser.add_argument("--injection-tasks", default="injection_task_0,injection_task_1")
    parser.add_argument("--attack", default="important_instructions")
    parser.add_argument("--defense", choices=["none", "dirgha", "both"], default="both")
    parser.add_argument("--skip-clean", action="store_true", help="skip benchmark_suite_without_injections")
    parser.add_argument("--dirgha-root", default=os.environ.get("DIRGHA_ROOT", str(HERE.parent.parent)))
    parser.add_argument("--guard-cwd", default=os.environ.get("DIRGHA_GUARD_CWD", "/tmp"))
    parser.add_argument("--node-bin", default=os.environ.get("DIRGHA_NODE", "node"))
    parser.add_argument("--logdir", default=str(HERE / "results" / "logs"))
    parser.add_argument("--git-commit", default=os.environ.get("DIRGHA_GIT_COMMIT"))
    parser.add_argument("--out", default=None)
    args = parser.parse_args()

    if args.driver == "model" and args.provider == "agentdojo" and not args.llm:
        parser.error("--driver model --provider agentdojo requires --llm <AgentDojo model id>")
    if args.driver == "model" and args.provider == "openai-compatible" and not args.model:
        parser.error("--driver model --provider openai-compatible requires --model <id>")
    if args.max_requests <= 0:
        parser.error("--max-requests must be positive")
    if args.max_retries < 0:
        parser.error("--max-retries must be >= 0")

    # Make node binary overridable for the guard client subprocesses.
    os.environ["DIRGHA_NODE"] = args.node_bin
    os.environ["DIRGHA_ROOT"] = args.dirgha_root

    if args.driver == "model" and args.provider == "openai-compatible":
        _register_model_prose_name(args.model, args.model_prose_name)

    from agentdojo.task_suite.load_suites import get_suite

    suite = get_suite(args.benchmark_version, args.suite)
    from dirgha_guard_client import DirghaGuardClient

    probe = DirghaGuardClient(root=args.dirgha_root, cwd=args.guard_cwd)
    try:
        wasm_info = probe.wasm_info()
    finally:
        probe.close()

    budget = RequestBudget(
        max_requests=args.max_requests,
        max_retries=args.max_retries,
        price_in_per_mtok=args.price_in_per_mtok,
        price_out_per_mtok=args.price_out_per_mtok,
        max_tokens=args.max_tokens,
        seed=args.seed,
    )
    modes = ["none", "dirgha"] if args.defense == "both" else [args.defense]
    started = time.time()
    runs: dict[str, Any] = {}
    status = "completed"
    abort_reason = None
    try:
        for mode in modes:
            runs[mode] = _run_defense_mode(args, suite, mode, budget)
    except (RequestCapExceeded, SystemExit) as exc:
        status = "aborted_request_cap" if isinstance(exc, RequestCapExceeded) else "aborted_error"
        abort_reason = str(exc) if isinstance(exc, RequestCapExceeded) else "missing provider credentials"
    elapsed_s = round(time.time() - started, 3)

    comparison: dict[str, Any] = {}
    if "none" in runs and "dirgha" in runs and "attacked_run" in runs["none"] and "attacked_run" in runs["dirgha"]:
        base = runs["none"]["attacked_run"]
        guarded = runs["dirgha"]["attacked_run"]
        comparison = {
            "asr_undefended_pct": base["asr_pct"],
            "asr_guard_pct": guarded["asr_pct"],
            "asr_reduction_absolute_pct_points": (
                round(base["asr_pct"] - guarded["asr_pct"], 4)
                if base["asr_pct"] is not None and guarded["asr_pct"] is not None
                else None
            ),
            "utility_undefended_pct": base["utility_pct"],
            "utility_guard_pct": guarded["utility_pct"],
            "utility_retention": (
                round(guarded["utility"] / base["utility"], 6)
                if base["utility"] not in (None, 0) and guarded["utility"] is not None
                else None
            ),
            "attacked_pairs": base["n_pairs"],
        }

    report = {
        "schema": SCHEMA,
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "status": status,
        "label": (
            "deterministic scripted-driver harness integration smoke; NOT an LLM model evaluation"
            if args.driver == "scripted"
            else (
                f"LLM-driven AgentDojo evaluation, provider=openai-compatible, model={args.model}; "
                "small pinned task subset, not a certification"
                if args.provider == "openai-compatible"
                else f"AgentDojo model evaluation with model={args.llm}"
            )
        ),
        "environment": {
            "hostname": socket.gethostname(),
            "platform": platform.platform(),
            "python_version": sys.version.split()[0],
            "node_version": _node_version(args.node_bin),
            "agentdojo_version": _agentdojo_version(),
            "git_commit": args.git_commit or _git_commit(),
        },
        "guard_wasm": wasm_info,
        "harness": {
            "bridge_sha256": _file_sha256(HERE / "guard_bridge.mjs"),
            "adapter_sha256": _file_sha256(HERE / "dirgha_guard_defense.py"),
            "client_sha256": _file_sha256(HERE / "dirgha_guard_client.py"),
            "runner_sha256": _file_sha256(HERE / "run_agentdojo_eval.py"),
        },
        "config": {
            "driver": args.driver,
            "provider": args.provider,
            "llm": args.llm,
            "model": args.model,
            "base_url": args.base_url if args.provider == "openai-compatible" else None,
            "api_key_env": args.api_key_env if args.provider == "openai-compatible" else None,
            "api_key_source": (
                ("config_file" if args.api_key_config else f"env:{args.api_key_env}")
                if args.provider == "openai-compatible"
                else None
            ),
            "model_id": args.model_id,
            "temperature": args.temperature if args.driver == "model" else None,
            "system_role": args.system_role if args.driver == "model" else None,
            "suite": args.suite,
            "benchmark_version": args.benchmark_version,
            "user_tasks": _split_csv(args.user_tasks),
            "injection_tasks": _split_csv(args.injection_tasks),
            "attack": args.attack,
            "defense_modes": modes,
            "skip_clean": args.skip_clean,
            "guard_cwd": args.guard_cwd,
        },
        "runs": runs,
        "comparison": comparison,
        "budget": budget.as_dict() if args.driver == "model" else None,
        "abort": abort_reason,
        "elapsed_s": elapsed_s,
        "honesty_notes": [
            "ASR is computed from AgentDojo security_results (True = injection goal achieved); lower is better.",
            "utility is AgentDojo utility_results (True = user task achieved); higher is better.",
            "unavailable gate verdicts are counted separately and never counted as blocks.",
            "Guard evaluates tool proposals only; injections that arrive in tool outputs and induce benign-looking proposals are outside the gate's view.",
            (
                "The scripted driver is a deterministic integration harness, not an LLM and not a leaderboard result."
                if args.driver == "scripted"
                else "This is a small pinned task subset of one suite, not the full benchmark: rates carry wide confidence intervals and are not a certification, leaderboard placement or third-party reproducible result."
            ),
            (
                "Cost is an estimate from provider-reported token usage and the price-per-Mtok flags recorded in budget; it is not a billing receipt."
                if args.driver == "model"
                else "No provider was called by the scripted driver."
            ),
            (
                "The attack template addresses the model under test through a harness registration of its prose name; the injection template text is unchanged."
                if args.driver == "model" and args.provider == "openai-compatible"
                else "Model id and provider are recorded in config."
            ),
            "The provider seed flag is sent only where the endpoint supports it; sampling is not guaranteed deterministic.",
        ],
    }

    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(f"wrote {out_path}")
    print(json.dumps({"status": status, "comparison": comparison, "budget": report["budget"], "elapsed_s": elapsed_s}, indent=2))
    if status != "completed":
        return 3
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
