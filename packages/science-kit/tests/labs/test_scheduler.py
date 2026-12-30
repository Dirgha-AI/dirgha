"""Scheduler: deterministic merge, bounded parallelism, fail-fast policy."""

from __future__ import annotations

import json

from dirgha_science.labs.contracts import DataClass, JobSpec
from dirgha_science.labs.providers import FakeProvider
from dirgha_science.labs.scheduler import BatchDenied, run_batch


def _spec(job_id: str, data_class: DataClass = DataClass.PUBLIC) -> JobSpec:
    return JobSpec(
        job_id=job_id,
        tool="fake-tool",
        image_digest="sha256:test",
        data_class=data_class,
    )


def test_results_merge_sorted_by_job_id_regardless_of_input_order() -> None:
    specs = [_spec("job-c"), _spec("job-a"), _spec("job-b")]
    results = run_batch(specs, FakeProvider(), max_parallel=3)
    assert [r.job_id for r in results] == ["job-a", "job-b", "job-c"]


def test_denied_batch_runs_nothing() -> None:
    provider = FakeProvider()
    provider.name = "runpod"  # cloud: clinical data must be denied pre-dispatch
    specs = [_spec("job-ok"), _spec("job-bad", DataClass.CLINICAL)]
    try:
        run_batch(specs, provider)
        raised = False
    except BatchDenied:
        raised = True
    assert raised
    assert provider.calls == []


def test_ledger_appends_one_line_per_result(tmp_path) -> None:
    ledger = tmp_path / "jobs.jsonl"
    run_batch([_spec("job-a"), _spec("job-b")], FakeProvider(), ledger_path=ledger)
    lines = ledger.read_text().strip().splitlines()
    assert len(lines) == 2
    assert {json.loads(line)["job_id"] for line in lines} == {"job-a", "job-b"}
