"""Experiment registry: append-only provenance for datasets, experiments, artifacts.

The registry is a JSONL journal, one record per line::

    {"type": "dataset", "record": {...}}
    {"type": "experiment", "record": {...}}
    {"type": "artifact", "record": {...}}

The journal is never rewritten -- :meth:`ExperimentRegistry.append` only adds
lines -- so records accepted earlier cannot be mutated by later activity. The
id index is rebuilt from the journal on load. Ids are unique across the whole
registry: a duplicate is rejected before anything is written. Unknown lookups
return ``None`` (or an empty list) instead of raising.

Records are frozen dataclasses with tuple-valued id lists, so callers cannot
mutate what the registry has already accepted. ``to_dict``/``from_dict``
roundtrip every record through plain JSON. Stdlib only; a ``path`` of ``None``
keeps the registry in memory (the default for tests).
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterator

__all__ = [
    "Artifact",
    "Dataset",
    "DuplicateRecordError",
    "Experiment",
    "ExperimentRegistry",
    "Record",
    "RegistryError",
]


def _text(value: Any, field: str, *, allow_empty: bool = False) -> str:
    if not isinstance(value, str):
        raise TypeError(f"{field} must be a string, got {type(value).__name__}")
    if not allow_empty and not value.strip():
        raise ValueError(f"{field} must not be blank")
    return value


def _id_tuple(values: Any, field: str) -> tuple[str, ...]:
    if isinstance(values, str):
        raise TypeError(f"{field} must be a sequence of ids, not a bare string")
    try:
        items = tuple(values)
    except TypeError as exc:
        raise TypeError(f"{field} must be iterable, got {type(values).__name__}") from exc
    for item in items:
        _text(item, field)
    if len(set(items)) != len(items):
        raise ValueError(f"{field} must not contain duplicates")
    return items


def _optional_text(value: Any, field: str) -> str | None:
    if value is None:
        return None
    return _text(value, field)


def _require(payload: dict[str, Any], key: str) -> Any:
    if key not in payload:
        raise ValueError(f"missing required field: {key}")
    return payload[key]


@dataclass(frozen=True)
class Dataset:
    """A retrieved data source, pinned by hash and licence."""

    id: str
    url: str
    sha256: str
    licence: str = ""
    retrieved_at: str = ""

    def __post_init__(self) -> None:
        _text(self.id, "Dataset.id")
        _text(self.url, "Dataset.url")
        _text(self.sha256, "Dataset.sha256")
        _text(self.licence, "Dataset.licence", allow_empty=True)
        _text(self.retrieved_at, "Dataset.retrieved_at", allow_empty=True)

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "url": self.url,
            "sha256": self.sha256,
            "licence": self.licence,
            "retrieved_at": self.retrieved_at,
        }

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> Dataset:
        return cls(
            id=_require(payload, "id"),
            url=_require(payload, "url"),
            sha256=_require(payload, "sha256"),
            licence=payload.get("licence", ""),
            retrieved_at=payload.get("retrieved_at", ""),
        )


@dataclass(frozen=True)
class Experiment:
    """One experiment: the datasets and jobs it consumed, its campaign and seed."""

    id: str
    dataset_ids: tuple[str, ...] = ()
    job_ids: tuple[str, ...] = ()
    campaign_id: str | None = None
    seed: int | None = None
    status: str = "planned"

    def __post_init__(self) -> None:
        _text(self.id, "Experiment.id")
        object.__setattr__(self, "dataset_ids", _id_tuple(self.dataset_ids, "Experiment.dataset_ids"))
        object.__setattr__(self, "job_ids", _id_tuple(self.job_ids, "Experiment.job_ids"))
        object.__setattr__(self, "campaign_id", _optional_text(self.campaign_id, "Experiment.campaign_id"))
        if self.seed is not None and (isinstance(self.seed, bool) or not isinstance(self.seed, int)):
            raise TypeError("Experiment.seed must be an int or None")
        object.__setattr__(self, "status", _text(self.status, "Experiment.status"))

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "dataset_ids": list(self.dataset_ids),
            "job_ids": list(self.job_ids),
            "campaign_id": self.campaign_id,
            "seed": self.seed,
            "status": self.status,
        }

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> Experiment:
        return cls(
            id=_require(payload, "id"),
            dataset_ids=payload.get("dataset_ids", ()),
            job_ids=payload.get("job_ids", ()),
            campaign_id=payload.get("campaign_id"),
            seed=payload.get("seed"),
            status=payload.get("status", "planned"),
        )


@dataclass(frozen=True)
class Artifact:
    """A produced output (figure, table, model...) pinned by hash and locator."""

    id: str
    kind: str
    sha256: str
    locator: str

    def __post_init__(self) -> None:
        _text(self.id, "Artifact.id")
        _text(self.kind, "Artifact.kind")
        _text(self.sha256, "Artifact.sha256")
        _text(self.locator, "Artifact.locator")

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind,
            "sha256": self.sha256,
            "locator": self.locator,
        }

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> Artifact:
        return cls(
            id=_require(payload, "id"),
            kind=_require(payload, "kind"),
            sha256=_require(payload, "sha256"),
            locator=_require(payload, "locator"),
        )


Record = Dataset | Experiment | Artifact

_KIND_TO_CLASS: dict[str, type[Dataset] | type[Experiment] | type[Artifact]] = {
    "dataset": Dataset,
    "experiment": Experiment,
    "artifact": Artifact,
}


def _type_name(record: Record) -> str:
    if isinstance(record, Dataset):
        return "dataset"
    if isinstance(record, Experiment):
        return "experiment"
    if isinstance(record, Artifact):
        return "artifact"
    raise TypeError(f"not a registry record: {type(record).__name__}")


class RegistryError(ValueError):
    """The journal or a record violates a registry invariant (fail closed)."""


class DuplicateRecordError(RegistryError):
    """An id was appended twice; ids are unique across the whole registry."""


class ExperimentRegistry:
    """Append-only store of Dataset/Experiment/Artifact records.

    ``path`` is the JSONL journal. ``None`` (the default) keeps everything in
    memory, which is what tests use. Loading an existing journal rebuilds the
    id index; a malformed line or duplicate id fails closed with
    :class:`RegistryError`.
    """

    def __init__(self, path: str | Path | None = None) -> None:
        self._path = Path(path) if path is not None else None
        self._records: list[Record] = []
        self._by_id: dict[str, Record] = {}
        if self._path is not None:
            self._load()

    # -- introspection -----------------------------------------------------

    @property
    def path(self) -> Path | None:
        return self._path

    def __len__(self) -> int:
        return len(self._records)

    def __iter__(self) -> Iterator[Record]:
        return iter(self._records)

    def records(self) -> list[Record]:
        """All records in append order (a copy; records themselves are frozen)."""

        return list(self._records)

    # -- append ------------------------------------------------------------

    def append(self, record: Record) -> Record:
        """Journal ``record`` and index it. A duplicate id writes nothing."""

        if not isinstance(record, (Dataset, Experiment, Artifact)):
            raise TypeError(f"not a registry record: {type(record).__name__}")
        if record.id in self._by_id:
            raise DuplicateRecordError(f"duplicate record id: {record.id!r}")
        if self._path is not None:
            self._append_line({"type": _type_name(record), "record": record.to_dict()})
        self._records.append(record)
        self._by_id[record.id] = record
        return record

    def _append_line(self, entry: dict[str, Any]) -> None:
        assert self._path is not None
        self._path.parent.mkdir(parents=True, exist_ok=True)
        line = json.dumps(entry, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
        with self._path.open("a", encoding="utf-8") as handle:
            handle.write(line + "\n")

    def _load(self) -> None:
        assert self._path is not None
        if not self._path.exists():
            return
        with self._path.open("r", encoding="utf-8") as handle:
            for lineno, raw in enumerate(handle, 1):
                line = raw.strip()
                if not line:
                    continue
                try:
                    entry = json.loads(line)
                except json.JSONDecodeError as exc:
                    raise RegistryError(f"{self._path}:{lineno}: invalid JSON: {exc}") from exc
                if not isinstance(entry, dict):
                    raise RegistryError(f"{self._path}:{lineno}: expected a JSON object")
                type_name = entry.get("type")
                record_cls = _KIND_TO_CLASS.get(type_name)
                if record_cls is None:
                    raise RegistryError(f"{self._path}:{lineno}: unknown record type {type_name!r}")
                payload = entry.get("record")
                if not isinstance(payload, dict):
                    raise RegistryError(f"{self._path}:{lineno}: record must be a JSON object")
                try:
                    record = record_cls.from_dict(payload)
                except (TypeError, ValueError) as exc:
                    raise RegistryError(
                        f"{self._path}:{lineno}: invalid {type_name} record: {exc}"
                    ) from exc
                if record.id in self._by_id:
                    raise DuplicateRecordError(
                        f"{self._path}:{lineno}: duplicate record id {record.id!r}"
                    )
                self._records.append(record)
                self._by_id[record.id] = record

    # -- queries (unknown -> None / empty, never raise) ---------------------

    def get(self, record_id: str) -> Record | None:
        return self._by_id.get(record_id)

    def get_dataset(self, dataset_id: str) -> Dataset | None:
        record = self._by_id.get(dataset_id)
        return record if isinstance(record, Dataset) else None

    def get_experiment(self, experiment_id: str) -> Experiment | None:
        record = self._by_id.get(experiment_id)
        return record if isinstance(record, Experiment) else None

    def get_artifact(self, artifact_id: str) -> Artifact | None:
        record = self._by_id.get(artifact_id)
        return record if isinstance(record, Artifact) else None

    def datasets(self) -> list[Dataset]:
        return [record for record in self._records if isinstance(record, Dataset)]

    def experiments(self) -> list[Experiment]:
        return [record for record in self._records if isinstance(record, Experiment)]

    def artifacts(self) -> list[Artifact]:
        return [record for record in self._records if isinstance(record, Artifact)]

    def by_status(self, status: str) -> list[Experiment]:
        """Experiments whose ``status`` matches exactly; unknown status -> []."""

        return [
            record
            for record in self._records
            if isinstance(record, Experiment) and record.status == status
        ]

    def experiments_by_status(self, status: str) -> list[Experiment]:
        return self.by_status(status)

    def query(self, *, kind: str | None = None, status: str | None = None) -> list[Record]:
        """Filter by record kind (``dataset``/``experiment``/``artifact``) and status.

        An unknown kind matches nothing rather than raising. ``status`` only
        applies to experiments; other record kinds never match it.
        """

        if kind is not None and kind not in _KIND_TO_CLASS:
            return []
        matches: list[Record] = []
        for record in self._records:
            if kind is not None and _type_name(record) != kind:
                continue
            if status is not None:
                if not isinstance(record, Experiment) or record.status != status:
                    continue
            matches.append(record)
        return matches

    # -- snapshot roundtrip -------------------------------------------------

    def to_dict(self) -> dict[str, Any]:
        """Grouped snapshot; use the journal itself to preserve cross-kind order."""

        return {
            "datasets": [record.to_dict() for record in self.datasets()],
            "experiments": [record.to_dict() for record in self.experiments()],
            "artifacts": [record.to_dict() for record in self.artifacts()],
        }

    @classmethod
    def from_dict(cls, payload: dict[str, Any]) -> ExperimentRegistry:
        """Rebuild an in-memory registry from a :meth:`to_dict` snapshot."""

        if not isinstance(payload, dict):
            raise TypeError(f"registry snapshot must be a dict, got {type(payload).__name__}")
        registry = cls()
        for type_name, key in (
            ("dataset", "datasets"),
            ("experiment", "experiments"),
            ("artifact", "artifacts"),
        ):
            entries = payload.get(key, [])
            if not isinstance(entries, list):
                raise TypeError(f"registry snapshot {key!r} must be a list")
            record_cls = _KIND_TO_CLASS[type_name]
            for entry in entries:
                if not isinstance(entry, dict):
                    raise TypeError(f"{key} entries must be dicts, got {type(entry).__name__}")
                registry.append(record_cls.from_dict(entry))
        return registry
