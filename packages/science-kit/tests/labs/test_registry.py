"""Experiment registry: append-only JSONL journal, id/status queries, dedupe, roundtrip."""

from __future__ import annotations

import json
from dataclasses import FrozenInstanceError
from pathlib import Path

import pytest

from dirgha_science.labs.registry import (
    Artifact,
    Dataset,
    DuplicateRecordError,
    Experiment,
    ExperimentRegistry,
    RegistryError,
)


def _dataset(record_id: str = "ds-1") -> Dataset:
    return Dataset(
        id=record_id,
        url="https://example.org/data/cohort.csv",
        sha256="a" * 64,
        licence="CC-BY-4.0",
        retrieved_at="2026-12-15T00:00:00Z",
    )


def _experiment(record_id: str = "exp-1", status: str = "planned") -> Experiment:
    return Experiment(
        id=record_id,
        dataset_ids=("ds-1",),
        job_ids=("job-1",),
        campaign_id="camp-1",
        seed=7,
        status=status,
    )


def _artifact(record_id: str = "art-1") -> Artifact:
    return Artifact(
        id=record_id,
        kind="figure",
        sha256="b" * 64,
        locator="runs/circpack-mini/figures/score.png",
    )


def test_append_and_query_by_id() -> None:
    registry = ExperimentRegistry()
    assert registry.path is None
    dataset = registry.append(_dataset())
    experiment = registry.append(_experiment())
    artifact = registry.append(_artifact())

    assert len(registry) == 3
    assert registry.get("ds-1") is dataset
    assert registry.get_dataset("ds-1") == dataset
    assert registry.get_experiment("exp-1") == experiment
    assert registry.get_artifact("art-1") == artifact
    assert [type(record) for record in registry] == [Dataset, Experiment, Artifact]
    assert registry.datasets() == [dataset]
    assert registry.experiments() == [experiment]
    assert registry.artifacts() == [artifact]


def test_unknown_lookups_return_none_never_raise() -> None:
    registry = ExperimentRegistry()
    registry.append(_dataset())

    assert registry.get("missing") is None
    assert registry.get_dataset("missing") is None
    assert registry.get_experiment("missing") is None
    assert registry.get_artifact("missing") is None
    # known id, wrong kind
    assert registry.get_experiment("ds-1") is None
    assert registry.get_artifact("ds-1") is None
    assert registry.by_status("missing") == []
    assert registry.query(kind="missing") == []
    assert registry.query(status="missing") == []


def test_query_by_status() -> None:
    registry = ExperimentRegistry()
    registry.append(_experiment("exp-1", status="running"))
    registry.append(_experiment("exp-2", status="completed"))
    registry.append(_experiment("exp-3", status="running"))
    registry.append(_dataset())

    assert [e.id for e in registry.by_status("running")] == ["exp-1", "exp-3"]
    assert [e.id for e in registry.experiments_by_status("completed")] == ["exp-2"]
    assert [r.id for r in registry.query(status="completed")] == ["exp-2"]
    assert [r.id for r in registry.query(kind="dataset")] == ["ds-1"]
    assert registry.by_status("unknown") == []


def test_duplicate_id_rejected_and_nothing_written() -> None:
    registry = ExperimentRegistry()
    registry.append(_dataset())

    with pytest.raises(DuplicateRecordError):
        registry.append(_dataset())
    # ids are unique registry-wide, not per kind
    with pytest.raises(DuplicateRecordError):
        registry.append(Experiment(id="ds-1"))
    assert len(registry) == 1
    assert registry.get("ds-1") == _dataset()


def test_jsonl_journal_is_append_only(tmp_path: Path) -> None:
    path = tmp_path / "registry.jsonl"
    registry = ExperimentRegistry(path)
    registry.append(_dataset())
    first_line = path.read_text(encoding="utf-8").splitlines()[0]

    registry.append(_experiment())
    lines = path.read_text(encoding="utf-8").splitlines()

    assert len(lines) == 2
    assert lines[0] == first_line  # past record untouched
    entry = json.loads(lines[1])
    assert entry["type"] == "experiment"
    assert entry["record"]["id"] == "exp-1"
    assert entry["record"]["dataset_ids"] == ["ds-1"]


def test_reload_from_journal_roundtrips(tmp_path: Path) -> None:
    path = tmp_path / "registry.jsonl"
    first = ExperimentRegistry(path)
    first.append(_dataset())
    first.append(_experiment())
    first.append(_artifact())

    second = ExperimentRegistry(path)
    assert len(second) == 3
    assert [record.id for record in second] == ["ds-1", "exp-1", "art-1"]
    assert second.get_dataset("ds-1") == _dataset()
    assert second.get_experiment("exp-1") == _experiment()
    assert second.get_artifact("art-1") == _artifact()

    # appending after reload keeps extending the same journal
    second.append(_dataset("ds-2"))
    assert len(ExperimentRegistry(path)) == 4


def test_reload_rejects_duplicate_ids(tmp_path: Path) -> None:
    path = tmp_path / "registry.jsonl"
    line = json.dumps({"type": "dataset", "record": _dataset().to_dict()})
    path.write_text(line + "\n" + line + "\n", encoding="utf-8")

    with pytest.raises(DuplicateRecordError):
        ExperimentRegistry(path)


def test_malformed_journal_fails_closed(tmp_path: Path) -> None:
    path = tmp_path / "registry.jsonl"
    path.write_text("{not json}\n", encoding="utf-8")
    with pytest.raises(RegistryError):
        ExperimentRegistry(path)

    path.write_text(json.dumps({"type": "unknown", "record": {}}) + "\n", encoding="utf-8")
    with pytest.raises(RegistryError):
        ExperimentRegistry(path)


def test_record_roundtrips_through_dict() -> None:
    for record in (_dataset(), _experiment(), _artifact()):
        payload = record.to_dict()
        assert type(record).from_dict(payload) == record
        assert type(record).from_dict(json.loads(json.dumps(payload))) == record


def test_registry_snapshot_roundtrips() -> None:
    registry = ExperimentRegistry()
    registry.append(_dataset())
    registry.append(_experiment())
    registry.append(_artifact())

    snapshot = registry.to_dict()
    restored = ExperimentRegistry.from_dict(snapshot)

    assert restored.to_dict() == snapshot
    assert restored.get_dataset("ds-1") == _dataset()
    assert restored.get_experiment("exp-1") == _experiment()
    assert restored.get_artifact("art-1") == _artifact()


def test_records_are_frozen_and_id_lists_are_tuples() -> None:
    experiment = Experiment(id="exp-1", dataset_ids=["ds-1"], job_ids=["job-1"])
    assert experiment.dataset_ids == ("ds-1",)
    assert experiment.job_ids == ("job-1",)

    with pytest.raises(FrozenInstanceError):
        experiment.status = "done"  # type: ignore[misc]
    with pytest.raises(FrozenInstanceError):
        _dataset().licence = "MIT"  # type: ignore[misc]


def test_invalid_records_rejected() -> None:
    with pytest.raises(ValueError):
        Dataset(id="", url="https://example.org", sha256="a" * 64)
    with pytest.raises(ValueError):
        Experiment(id="exp-1", dataset_ids=("ds-1", "ds-1"))
    with pytest.raises(TypeError):
        Experiment(id="exp-1", dataset_ids="ds-1")  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        Experiment(id="exp-1", seed="7")  # type: ignore[arg-type]
    with pytest.raises(TypeError):
        ExperimentRegistry().append({"id": "ds-1"})  # type: ignore[arg-type]
