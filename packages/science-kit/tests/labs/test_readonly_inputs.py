"""Local provider read-only inputs: mutation/intact flags, missing-input gate.

``JobResult.usage`` is ``dict[str, int]`` in the contract/schema, so the
``input_mutated`` / ``inputs_intact`` flags are the integer ``1``.
"""

from __future__ import annotations

import shutil

import pytest

from dirgha_science.labs.contracts import DataClass, JobSpec
from dirgha_science.labs.providers import LocalProcessProvider, PlacementDenied


def _spec(**overrides) -> JobSpec:
    base = dict(
        job_id="job-readonly",
        tool="echo",
        image_digest="sha256:test",
        inputs=["hello-sandbox"],
        data_class=DataClass.PUBLIC,
        timeout_seconds=10,
    )
    base.update(overrides)
    return JobSpec(**base)


@pytest.mark.skipif(shutil.which("python3") is None, reason="python3 not on PATH")
def test_readonly_mutation_is_flagged(tmp_path) -> None:
    target = tmp_path / "input.txt"
    target.write_text("original\n")
    code = f"import pathlib; pathlib.Path({str(target)!r}).write_text('mutated\\n')"
    spec = _spec(tool="python3", inputs=["-c", code])

    result = LocalProcessProvider().run(spec, readonly_paths=(target,))

    assert target.read_text() == "mutated\n"
    # Recorded exit code is untouched; mutation is reported side-band.
    assert result.exit_code == 0
    assert result.usage["input_mutated"] == 1
    assert "inputs_intact" not in result.usage
    assert f"INPUT_MUTATED:{target}" in result.artifacts


@pytest.mark.skipif(shutil.which("echo") is None, reason="echo not on PATH")
def test_readonly_intact_is_flagged(tmp_path) -> None:
    target = tmp_path / "input.txt"
    target.write_text("original\n")

    result = LocalProcessProvider().run(_spec(), readonly_paths=(str(target),))

    assert result.exit_code == 0
    assert result.usage["inputs_intact"] == 1
    assert "input_mutated" not in result.usage
    assert not any(a.startswith("INPUT_MUTATED:") for a in result.artifacts)
    assert target.read_text() == "original\n"


@pytest.mark.skipif(shutil.which("python3") is None, reason="python3 not on PATH")
def test_readonly_missing_at_start_denied_before_spawn(tmp_path) -> None:
    missing = tmp_path / "does-not-exist.txt"
    sentinel = tmp_path / "spawned.txt"
    code = f"import pathlib; pathlib.Path({str(sentinel)!r}).write_text('spawned\\n')"
    spec = _spec(tool="python3", inputs=["-c", code])

    with pytest.raises(PlacementDenied) as excinfo:
        LocalProcessProvider().run(spec, readonly_paths=(missing,))

    assert str(excinfo.value) == f"readonly_input_missing:{missing}"
    assert not sentinel.exists()


@pytest.mark.skipif(shutil.which("python3") is None, reason="python3 not on PATH")
def test_readonly_deletion_during_run_is_flagged_as_mutated(tmp_path) -> None:
    target = tmp_path / "input.txt"
    target.write_text("original\n")
    code = f"import pathlib; pathlib.Path({str(target)!r}).unlink()"
    spec = _spec(tool="python3", inputs=["-c", code])

    result = LocalProcessProvider().run(spec, readonly_paths=(target,))

    assert result.exit_code == 0
    assert result.usage["input_mutated"] == 1
    assert f"INPUT_MUTATED:{target}" in result.artifacts


@pytest.mark.skipif(shutil.which("echo") is None, reason="echo not on PATH")
def test_default_readonly_paths_preserves_current_behavior() -> None:
    result = LocalProcessProvider().run(_spec())

    assert result.exit_code == 0
    assert result.usage == {}
    assert not any(a.startswith("INPUT_MUTATED:") for a in result.artifacts)
