"""Parallel job scheduler over one provider.

Semantics: policy is checked for every spec *before* any dispatch (fail fast,
nothing runs on a denied batch); jobs run with bounded parallelism; results
merge deterministically sorted by job_id regardless of completion order;
every result is appended to a JSONL job ledger.
"""

from __future__ import annotations

import json
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from .contracts import JobResult, JobSpec
from .policy import decide
from .providers import PlacementDenied, Provider


class BatchDenied(RuntimeError):
    def __init__(self, denied: list[str]) -> None:
        super().__init__("placement denied: " + ", ".join(denied))
        self.denied = denied


def _precheck(specs: list[JobSpec], provider: Provider) -> None:
    denied: list[str] = []
    for spec in specs:
        decision = decide(provider=provider.name, data_class=spec.data_class.value)
        if not decision.allowed:
            denied.append(f"{spec.job_id}:{decision.reason_code}")
    if denied:
        raise BatchDenied(denied)


def run_batch(
    specs: list[JobSpec],
    provider: Provider,
    *,
    max_parallel: int = 4,
    ledger_path: Path | None = None,
) -> list[JobResult]:
    if max_parallel < 1:
        raise ValueError("max_parallel must be >= 1")
    _precheck(specs, provider)

    def _one(spec: JobSpec) -> JobResult:
        return provider.run(spec)

    with ThreadPoolExecutor(max_workers=max_parallel) as pool:
        results = list(pool.map(_one, specs))
    results.sort(key=lambda r: r.job_id)

    if ledger_path is not None:
        ledger_path.parent.mkdir(parents=True, exist_ok=True)
        with ledger_path.open("a", encoding="utf-8") as handle:
            for result in results:
                handle.write(json.dumps(result.model_dump(mode="json"), sort_keys=True) + "\n")
    return results
