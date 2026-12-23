"""Local provider: real execution, hashed stdout, timeout and placement gates."""

from __future__ import annotations

import hashlib
import shutil

import pytest

from dirgha_science.labs.contracts import DataClass, JobSpec
from dirgha_science.labs.providers import FakeProvider, LocalProcessProvider, PlacementDenied


def _spec(**overrides) -> JobSpec:
    base = dict(
        job_id="job-test",
        tool="echo",
        image_digest="sha256:test",
        inputs=["hello-sandbox"],
        data_class=DataClass.PUBLIC,
        timeout_seconds=10,
    )
    base.update(overrides)
    return JobSpec(**base)


@pytest.mark.skipif(shutil.which("echo") is None, reason="echo not on PATH")
def test_local_provider_runs_and_hashes_stdout() -> None:
    result = LocalProcessProvider().run(_spec())
    assert result.exit_code == 0
    assert result.provider == "local-process"
    assert result.stdout_sha256 == hashlib.sha256(b"hello-sandbox\n").hexdigest()
    assert result.finished_at >= result.started_at


def test_missing_tool_denies_with_named_reason() -> None:
    with pytest.raises(PlacementDenied, match="tool_not_found"):
        LocalProcessProvider().run(_spec(tool="definitely-not-a-real-tool-spml"))


def test_fake_provider_is_deterministic() -> None:
    provider = FakeProvider()
    first = provider.run(_spec())
    second = provider.run(_spec())
    assert first.stdout_sha256 == second.stdout_sha256
    assert len(provider.calls) == 2
