"""Closed-loop experiment campaigns (propose -> measure -> decide).

Clean-room implementation of the campaign pattern used by autonomous
labs (e.g. Exsilico's Make/Measure loop, verified from their public site
2026-12-15): a proposer suggests the next experiment, an instrument
measures it, and the controller keeps the best-so-far and decides whether
to continue within budget. Instruments are injected callables — the fake
in tests stands in for a physical robot; nothing here actuates hardware.

Every step is hash-chained into the campaign record (sha256 over the
canonical JSON of proposal + measurement), so a campaign can be replayed
and audited exactly like a Science run envelope entry.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from typing import Any, Callable


def _canonical(payload: Any) -> bytes:
    return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def _hash(payload: Any) -> str:
    return hashlib.sha256(_canonical(payload)).hexdigest()


@dataclass(frozen=True)
class Measurement:
    sample_id: str
    value: float
    unit: str = ""
    raw_sha256: str = ""


@dataclass
class Campaign:
    campaign_id: str
    steps: list[dict[str, Any]] = field(default_factory=list)
    best_value: float | None = None
    best_sample: str | None = None
    stopped_reason: str | None = None

    def record(self, step: dict[str, Any]) -> dict[str, Any]:
        prev = self.steps[-1]["chain_hash"] if self.steps else "GENESIS"
        entry = {**step, "prev_hash": prev}
        entry["chain_hash"] = _hash(entry)
        self.steps.append(entry)
        return entry

    def to_dict(self) -> dict[str, Any]:
        return {
            "campaign_id": self.campaign_id,
            "steps": self.steps,
            "best_value": self.best_value,
            "best_sample": self.best_sample,
            "stopped_reason": self.stopped_reason,
        }


# proposer(step_index, history) -> sample dict; instrument(sample) -> Measurement
Proposer = Callable[[int, list[dict[str, Any]]], dict[str, Any]]
Instrument = Callable[[dict[str, Any]], Measurement]


def run_campaign(
    campaign_id: str,
    proposer: Proposer,
    instrument: Instrument,
    *,
    max_experiments: int = 20,
    maximize: bool = True,
) -> Campaign:
    """Run a bounded propose->measure->decide loop. Failures are recorded,
    never raised past the loop: an instrument error lands as a failed step
    and the campaign decides again within budget."""

    if max_experiments < 1:
        raise ValueError("max_experiments must be >= 1")
    campaign = Campaign(campaign_id=campaign_id)
    for step in range(max_experiments):
        try:
            sample = proposer(step, campaign.steps)
        except Exception as exc:  # noqa: BLE001 - recorded, campaign stops honestly
            campaign.record({"step": step, "phase": "propose", "status": "failed", "error": f"{type(exc).__name__}: {exc}"})
            campaign.stopped_reason = "proposer_failed"
            break
        try:
            measurement = instrument(sample)
        except Exception as exc:  # noqa: BLE001
            campaign.record({"step": step, "phase": "measure", "status": "failed", "sample": sample, "error": f"{type(exc).__name__}: {exc}"})
            continue
        improved = (
            campaign.best_value is None
            or (measurement.value > campaign.best_value if maximize else measurement.value < campaign.best_value)
        )
        if improved:
            campaign.best_value = measurement.value
            campaign.best_sample = measurement.sample_id
        campaign.record(
            {
                "step": step,
                "phase": "measure",
                "status": "improved" if improved else "measured",
                "sample": sample,
                "measurement": {
                    "sample_id": measurement.sample_id,
                    "value": measurement.value,
                    "unit": measurement.unit,
                    "raw_sha256": measurement.raw_sha256,
                },
                "best_value": campaign.best_value,
            }
        )
    if campaign.stopped_reason is None:
        campaign.stopped_reason = "budget_experiments"
    return campaign
