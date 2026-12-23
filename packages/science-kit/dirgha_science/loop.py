"""Investigation loop (M1): propose → sealed-eval → keep-best, budget-enforced.

Budgets come from spec.json (wallclock_s) and the max_steps cap. Every attempt
is recorded in the hash-chained envelope; the ledger event carries steps and
wallclock (LLM adapters add tokens/usd in later milestones — recorded honestly,
never fabricated).
"""
from __future__ import annotations

import json
import os
import shutil
import time
from datetime import datetime, timezone
from pathlib import Path

from . import sandbox as _sandbox
from .agents import make_worker
from .envelope import RunEnvelope, verify_run
from .sandbox import docker_available
from .metering import cross_check_budget
from .scan import scan_program
from .task import check_conformance, load_task, run_evaluator
from .toolregistry import ToolRegistry

_ORIGINAL_DOCKER_AVAILABLE = docker_available


def _docker_available() -> bool:
    """Resolve docker probe, honoring monkeypatches on either module.

    Tests may patch ``dirgha_science.loop.docker_available`` or
    ``dirgha_science.sandbox.docker_available``; prefer an explicitly patched
    loop-namespace name, otherwise defer to the sandbox module.
    """
    loop_fn = globals().get("docker_available")
    if loop_fn is not None and loop_fn is not _ORIGINAL_DOCKER_AVAILABLE:
        return bool(loop_fn())
    return bool(_sandbox.docker_available())


def run_loop(task_dir, worker_name: str, out_dir, key: bytes | None = None,
             ed25519_private=None, ed25519_public=None, max_steps: int = 200,
             agent_command: str | None = None, require_evidence: bool = False,
             provider_usage=None, tools: ToolRegistry | None = None) -> dict:
    """Run the investigation loop.

    Container isolation by default for untrusted tasks: after loading the
    task, if it is not trusted and ``SCIENCE_SANDBOX`` is unset, set it to
    ``docker`` for the duration of this call when docker is available, then
    restore the previous environment. If docker is unavailable the run
    continues but is marked ``sandbox_blocked`` (a ``sandbox_unavailable``
    event is recorded and the paper header is BLOCKED, like
    ``paper_blocked``). An explicitly set ``SCIENCE_SANDBOX`` is respected
    unchanged; trusted tasks always run unchanged in process mode.

    Thread-safety: this mutates process-wide ``os.environ`` in-process, so
    concurrent ``run_loop`` calls in the same process (especially with
    differing trust/env) are not safe — call it from one thread at a time.
    """
    probe_task = load_task(task_dir)
    previous_sandbox = os.environ.get("SCIENCE_SANDBOX")
    sandbox_blocked = False
    sandbox_reason: str | None = None
    sandbox_set_by_us = False
    if not probe_task.spec.trusted and previous_sandbox is None:
        if _docker_available():
            os.environ["SCIENCE_SANDBOX"] = "docker"
            sandbox_set_by_us = True
        else:
            sandbox_blocked = True
            sandbox_reason = (
                "docker unavailable: untrusted task requires container "
                "isolation but docker CLI/daemon is not available")
    try:
        return _run_loop_impl(
            task_dir, worker_name, out_dir, key=key,
            ed25519_private=ed25519_private, ed25519_public=ed25519_public,
            max_steps=max_steps, agent_command=agent_command,
            require_evidence=require_evidence,
            sandbox_blocked=sandbox_blocked, sandbox_reason=sandbox_reason,
            provider_usage=provider_usage, tools=tools)
    finally:
        if sandbox_set_by_us:
            if previous_sandbox is None:
                os.environ.pop("SCIENCE_SANDBOX", None)
            else:
                os.environ["SCIENCE_SANDBOX"] = previous_sandbox


def _run_loop_impl(task_dir, worker_name: str, out_dir, key: bytes | None = None,
                   ed25519_private=None, ed25519_public=None, max_steps: int = 200,
                   agent_command: str | None = None, require_evidence: bool = False,
                   sandbox_blocked: bool = False,
                   sandbox_reason: str | None = None,
                   provider_usage=None, tools: ToolRegistry | None = None) -> dict:
    start = time.perf_counter()
    task = load_task(task_dir)
    report = check_conformance(task)
    if not report.passed:
        return {"error": "conformance failed", "sandbox_blocked": bool(sandbox_blocked),
                **report.to_dict()}

    run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S") + "-" + task.evaluator_hash[:6]
    env = RunEnvelope(Path(out_dir) / task.spec.task_id / run_id, task,
                      agent=f"science-kit/{worker_name}", model="deterministic-worker-v1")
    env.record("task_loaded", task.hashes())
    if not task.spec.trusted:
        env.record("untrusted_task_warning", {
            "task_id": task.spec.task_id,
            "note": "evaluator executes as local code; receipts carry no trust endorsement"})
        if sandbox_blocked:
            env.record("sandbox_unavailable", {
                "reason": sandbox_reason or "docker unavailable for untrusted task"})
    env.record("conformance_checked", {"baseline_score": report.baseline_score,
                                       "broken_score": report.broken_score})
    baseline = run_evaluator(task, task.root / "program_0")
    env.record("baseline_evaluated", {"score": baseline.score, "exit_code": baseline.exit_code})

    def better(a, b) -> bool:  # is a better than b?
        if a is None:
            return False
        if b is None:
            return True
        return a > b if task.spec.direction == "maximize" else a < b

    best_score, best_dir = baseline.score, task.root / "program_0"
    worker = make_worker(worker_name, task, env.dir / "attempts", command=agent_command)

    def _eval_timeout() -> int:
        remaining = float(task.spec.budgets.get("wallclock_s", 600)) - (time.perf_counter() - start)
        return max(5, min(120, int(remaining))) if remaining > 0 else 5
    wallclock_budget = float(task.spec.budgets.get("wallclock_s", 600))
    steps = 0
    budget_hit = None
    total_tokens = 0
    total_usd = 0.0
    history: list = []
    for step in range(max_steps):
        if time.perf_counter() - start > wallclock_budget:
            budget_hit = "wallclock_s"
            break
        if tools is not None:
            # Optional registry gate: a registered `budget_check` tool may stop
            # the loop (recorded in the envelope); absence = unknown_tool = stop.
            gate = tools.call("budget_check", {"step": step})
            env.record("tool_budget_checked", {"step": step, "ok": gate.ok, "error": gate.error})
            if not gate.ok:
                budget_hit = f"tool_budget:{gate.error}"
                break
        prog_dir, meta = worker.propose(step)
        findings = scan_program(prog_dir)
        if findings:
            env.record("scan_blocked", {"step": step, "findings": findings})
            steps += 1
            history.append({"step": step, "score": None})
            continue
        result = run_evaluator(task, prog_dir, timeout=_eval_timeout())
        steps += 1
        env.record("attempt_scored", {"step": step, "score": result.score,
                                      "exit_code": result.exit_code, **meta})
        total_tokens += int(meta.get("tokens", 0) or 0)
        total_usd += float(meta.get("usd", 0.0) or 0.0)
        history.append({"step": step, "score": result.score})
        if better(result.score, best_score):
            best_score, best_dir = result.score, prog_dir
            env.record("solver_improved", {"step": step, "sealed_score": result.score})
    if budget_hit:
        env.record("budget_exceeded", {"budget": budget_hit, "steps": steps})

    # Persist winning program under a stable name for reproducibility.
    dest = env.dir / "attempts" / "best_program"
    if dest.exists():
        shutil.rmtree(dest)
    shutil.copytree(best_dir, dest)
    env.record("sealed_evaluation_best", {"score": best_score, "program": "attempts/best_program",
                                          "sealed": True})
    # Attach external evidence pack when the task ships one.
    has_external_evidence = (task.root / "evidence.json").is_file()
    if has_external_evidence:
        shutil.copyfile(task.root / "evidence.json", env.dir / "evidence" / "evidence.json")
        env.record_evidence("evidence/evidence.json")

    # Ablations phase: degrade the winner one factor at a time (worker-defined).
    ablations: list = []
    if hasattr(worker, "ablate"):
        for label, prog_dir in worker.ablate(env.dir / "attempts"):
            res = run_evaluator(task, prog_dir, timeout=_eval_timeout())
            ablations.append({"label": label, "score": res.score, "exit_code": res.exit_code})
            env.record("ablation_scored", {"label": label, "score": res.score})
    if ablations:
        (env.dir / "evidence" / "ablations.json").write_text(
            json.dumps(ablations, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        env.record_evidence("evidence/ablations.json")

    # Posthoc phase: summarise the search history from recorded attempts.
    best_step = next((h["step"] for h in history if h["score"] == best_score), None)
    posthoc = {
        "attempts": len(history),
        "baseline_score": baseline.score,
        "best_score": best_score,
        "delta_vs_baseline": (best_score - baseline.score)
        if best_score is not None and baseline.score is not None else None,
        "best_step": best_step,
    }
    (env.dir / "evidence" / "posthoc.json").write_text(
        json.dumps(posthoc, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    env.record("posthoc_analysis", posthoc)
    env.record_evidence("evidence/posthoc.json")

    result_payload = {"task_id": task.spec.task_id, "worker": worker_name,
                      "baseline_score": baseline.score, "best_score": best_score,
                      "steps": steps, "budget_exceeded": budget_hit}
    (env.dir / "evidence").mkdir(exist_ok=True)
    (env.dir / "evidence" / "solver-result.json").write_text(
        json.dumps(result_payload, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    env.record_evidence("evidence/solver-result.json")
    if tools is not None:
        (env.dir / "evidence" / "tools-history.json").write_text(
            json.dumps(tools.history, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        env.record_evidence("evidence/tools-history.json")
    # Pilot gate (M4): hard-fail paper when evidence is required but absent.
    paper_blocked = bool(require_evidence and not has_external_evidence and not ablations)
    if paper_blocked:
        env.record("paper_blocked", {"reason": "require_evidence with no evidence pack or ablations"})
    budget_check = cross_check_budget(total_tokens, total_usd, provider_usage)
    env.record("budget", {"steps": steps, **budget_check,
                          "wallclock_s": round(time.perf_counter() - start, 3),
                          "wallclock_budget_s": wallclock_budget,
                          "worker": "deterministic-cpu"})
    receipt = env.write_receipt(key=key, ed25519_key=ed25519_private)
    verified = verify_run(env.dir, key=key, public_key=ed25519_public, task_dir=task.root)
    (env.dir / "paper").mkdir(exist_ok=True)
    paper_lines = [
        f"# {task.spec.task_id} — investigation loop report", "",
        f"- worker: {worker_name} · steps: {steps}",
        f"- baseline (sealed): {baseline.score}",
        f"- best (sealed): {best_score}",
        f"- receipt head: `{receipt['head_hash']}` ({receipt['scheme']})",
        f"- verified offline: {verified.ok}", "",
    ]
    if sandbox_blocked:
        paper_lines.insert(0, "# BLOCKED — sandbox unavailable for untrusted task\n")
    if paper_blocked:
        paper_lines.insert(0, "# BLOCKED — no evidence attached (require_evidence pilot gate)\n")
    if ablations:
        paper_lines.append("## Ablations (winner degraded one factor at a time)")
        paper_lines += [f"- {a['label']}: {a['score']}" for a in ablations]
        paper_lines.append("")
    paper_lines += [
        "## Posthoc",
        f"- delta vs baseline: {posthoc['delta_vs_baseline']} · best step: {posthoc['best_step']} · attempts: {posthoc['attempts']}",
        "", "## Limitations",
        "- Deterministic worker (no LLM tokens spent); search guided by replica scoring, "
        "sealed evaluator authoritative.",
        "- Claims above link to evidence/ artifacts sealed under the receipt head hash.",
    ]
    (env.dir / "paper" / "paper.md").write_text("\n".join(paper_lines) + "\n", encoding="utf-8")
    return {"run_dir": str(env.dir), "baseline_score": baseline.score,
            "best_score": best_score, "steps": steps, "head_hash": receipt["head_hash"],
            "scheme": receipt["scheme"], "verified": verified.ok,
            "paper_blocked": paper_blocked, "sandbox_blocked": bool(sandbox_blocked)}
