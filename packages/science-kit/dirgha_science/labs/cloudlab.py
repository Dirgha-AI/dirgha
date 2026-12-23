"""Cloud-lab instrument adapter + measurement ingestion (wet-loop seam).

A physical lab (e.g. a cloud-lab foundry API) plugs in behind the campaign
`Instrument` callable: submit a JobSpec-shaped experiment, await the run,
ingest measurements with chain-of-custody hashes. This module defines the
interface and a deterministic fake; real transports are credentials-gated
and fail closed (see providers_cloud.py). Nothing here manufactures
anything — Science designs, verifies, and receipts; the lab executes.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from typing import Any, Protocol

from .campaign import Measurement


def _hash(payload: Any) -> str:
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()
    ).hexdigest()


@dataclass(frozen=True)
class CloudRun:
    run_ref: str
    status: str  # completed | failed
    outputs: dict[str, Any]


class CloudLabUnavailable(RuntimeError):
    pass


class CloudLab(Protocol):
    """Minimal cloud-lab surface: submit one experiment, fetch its result."""

    name: str

    def submit(self, experiment: dict[str, Any]) -> CloudRun: ...


class FakeCloudLab:
    """Deterministic stand-in: value = hidden quadratic optimum at x0.

    Records every submission so tests can assert provenance/chaining.
    """

    name = "fake-cloud-lab"

    def __init__(self, optimum: float = 0.7) -> None:
        self.optimum = optimum
        self.submissions: list[dict[str, Any]] = []

    def submit(self, experiment: dict[str, Any]) -> CloudRun:
        self.submissions.append(dict(experiment))
        x = float(experiment.get("x", 0.0))
        value = -((x - self.optimum) ** 2)
        ref = "fake-" + _hash(experiment)[:12]
        return CloudRun(run_ref=ref, status="completed", outputs={"value": value, "x": x})


def cloud_instrument(lab: CloudLab, *, sample_prefix: str = "sample") -> Any:
    """Adapt a CloudLab to the campaign Instrument callable.

    The sample dict becomes the experiment payload (plus campaign step
    context passed through unchanged); the measurement carries the cloud
    run reference inside its raw hash so receipts can trace provenance.
    """

    def _instrument(sample: dict[str, Any]) -> Measurement:
        run = lab.submit(dict(sample))
        if run.status != "completed":
            raise CloudLabUnavailable(f"cloud lab run {run.run_ref} ended status={run.status}")
        value = float(run.outputs["value"])
        raw = _hash({"run_ref": run.run_ref, "outputs": run.outputs, "sample": sample})
        return Measurement(
            sample_id=f"{sample_prefix}-{run.run_ref}",
            value=value,
            unit=str(run.outputs.get("unit", "")),
            raw_sha256=raw,
        )

    return _instrument


def ingest_measurements(measurements: list[Measurement], *, source: str) -> list[dict[str, Any]]:
    """Chain-of-custody ingestion: each measurement becomes a hashed record."""

    records: list[dict[str, Any]] = []
    prev = "GENESIS"
    for m in measurements:
        entry = {
            "sample_id": m.sample_id,
            "value": m.value,
            "unit": m.unit,
            "raw_sha256": m.raw_sha256,
            "source": source,
            "prev_hash": prev,
        }
        entry["record_hash"] = _hash(entry)
        prev = entry["record_hash"]
        records.append(entry)
    return records
