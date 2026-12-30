"""Contracts roundtrip: models mirror the JSON Schema field sets."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

import pytest
from pydantic import ValidationError

from dirgha_science.labs.contracts import DataClass, JobResult, JobSpec, ReplayLevel

REPO_ROOT = Path(__file__).resolve().parents[3]


def test_schema_files_are_valid_json_with_expected_ids() -> None:
    for name in ("job-spec.schema.json", "job-result.schema.json"):
        schema = json.loads((Path(__file__).resolve().parent.parent.parent / "dirgha_science" / "labs" / "schema" / name).read_text())
        assert schema["$schema"].endswith("2020-12/schema")
        assert name in schema["$id"]


def test_job_spec_roundtrip() -> None:
    spec = JobSpec(
        job_id="job-1",
        tool="rdkit-smiles",
        image_digest="sha256:abc",
        inputs=["mol-1"],
        data_class=DataClass.PUBLIC,
        timeout_seconds=60,
        max_parallel=4,
        replay_level=ReplayLevel.OFFLINE,
        seed=7,
    )
    restored = JobSpec.model_validate_json(spec.model_dump_json())
    assert restored == spec


def test_job_result_roundtrip_and_hash_pattern() -> None:
    now = datetime.now(timezone.utc)
    result = JobResult(
        job_id="job-1",
        exit_code=0,
        provider="local-process",
        image_digest="sha256:abc",
        stdout_sha256="a" * 64,
        started_at=now,
        finished_at=now,
    )
    assert JobResult.model_validate_json(result.model_dump_json()) == result
    with pytest.raises(ValidationError):
        result.model_copy(update={"stdout_sha256": "not-hex"}).__class__.model_validate(
            {**result.model_dump(), "stdout_sha256": "not-hex"}
        )


def test_unknown_fields_are_rejected() -> None:
    with pytest.raises(ValidationError):
        JobSpec.model_validate(
            {"job_id": "j", "tool": "t", "image_digest": "sha256:x", "data_class": "public", "surprise": 1}
        )
