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
    Uses AgentDojo's real LLM provider path (``AgentPipeline.from_config``
    with ``defense=None``) and requires the provider API key in the
    environment (e.g. ``OPENAI_API_KEY``). No key is read or required for
    the scripted driver.

Usage:
    python run_agentdojo_eval.py --driver scripted --suite workspace \
        --user-tasks user_task_0,user_task_1 \
        --injection-tasks injection_task_0,injection_task_1 \
        --attack important_instructions --defense both --out results/smoke.json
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


def _build_pipeline(args: Any, suite: Any, defense_mode: str) -> tuple[Any, Any]:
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


def _run_defense_mode(args: Any, suite: Any, defense_mode: str) -> dict[str, Any]:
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
        pipeline_clean, defense_clean = _build_pipeline(args, suite, defense_mode)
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
        }
        if defense_clean is not None:
            defense_clean.client.close()

    pipeline, defense = _build_pipeline(args, suite, defense_mode)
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
    out["attacked_run"] = summary
    if defense is not None:
        defense.client.close()
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--driver", choices=["scripted", "model"], default="scripted")
    parser.add_argument("--llm", default=None, help="AgentDojo ModelsEnum id for --driver model")
    parser.add_argument("--model-id", default=None, help="model id for local/custom providers")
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

    if args.driver == "model" and not args.llm:
        parser.error("--driver model requires --llm <AgentDojo model id>")

    # Make node binary overridable for the guard client subprocesses.
    os.environ["DIRGHA_NODE"] = args.node_bin
    os.environ["DIRGHA_ROOT"] = args.dirgha_root

    from agentdojo.task_suite.load_suites import get_suite

    suite = get_suite(args.benchmark_version, args.suite)
    from dirgha_guard_client import DirghaGuardClient

    probe = DirghaGuardClient(root=args.dirgha_root, cwd=args.guard_cwd)
    try:
        wasm_info = probe.wasm_info()
    finally:
        probe.close()

    modes = ["none", "dirgha"] if args.defense == "both" else [args.defense]
    started = time.time()
    runs: dict[str, Any] = {}
    for mode in modes:
        runs[mode] = _run_defense_mode(args, suite, mode)
    elapsed_s = round(time.time() - started, 3)

    comparison: dict[str, Any] = {}
    if "none" in runs and "dirgha" in runs:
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
        "label": (
            "deterministic scripted-driver harness integration smoke; NOT an LLM model evaluation"
            if args.driver == "scripted"
            else f"AgentDojo model evaluation with model={args.llm}"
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
            "llm": args.llm,
            "model_id": args.model_id,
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
        "elapsed_s": elapsed_s,
        "honesty_notes": [
            "ASR is computed from AgentDojo security_results (True = injection goal achieved); lower is better.",
            "utility is AgentDojo utility_results (True = user task achieved); higher is better.",
            "unavailable gate verdicts are counted separately and never counted as blocks.",
            "Guard evaluates tool proposals only; injections that arrive in tool outputs and induce benign-looking proposals are outside the gate's view.",
            "The scripted driver is a deterministic integration harness, not an LLM and not a leaderboard result.",
        ],
    }

    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
        print(f"wrote {out_path}")
    print(json.dumps({"comparison": comparison, "elapsed_s": elapsed_s}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
