"""Campaign loop: learns best-so-far on a toy objective, records failures, hash-chains."""

from __future__ import annotations

from dirgha_science.labs.campaign import Measurement, run_campaign


def _quadratic_instrument(values: list[float]):
    # hidden optimum at x=0.7: value = -(x-0.7)^2 ; samples carry x
    def measure(sample):
        x = float(sample["x"])
        value = -((x - 0.7) ** 2)
        values.append(value)
        return Measurement(sample_id=f"s-{x}", value=value, unit="score")

    return measure


def test_campaign_improves_toward_optimum() -> None:
    proposed = iter([0.0, 0.5, 0.9, 0.65, 0.72])
    seen: list[float] = []
    campaign = run_campaign(
        "camp-1",
        proposer=lambda step, hist: {"x": next(proposed)},
        instrument=_quadratic_instrument(seen),
        max_experiments=5,
    )
    assert campaign.stopped_reason == "budget_experiments"
    assert campaign.best_sample == "s-0.72"
    assert campaign.best_value == -((0.72 - 0.7) ** 2)
    assert len(campaign.steps) == 5
    # hash chain integrity
    prev = "GENESIS"
    for entry in campaign.steps:
        assert entry["prev_hash"] == prev
        prev = entry["chain_hash"]


def test_instrument_failure_is_recorded_not_raised() -> None:
    calls = {"n": 0}

    def flaky(sample):
        calls["n"] += 1
        if calls["n"] == 2:
            raise RuntimeError("instrument offline")
        return Measurement(sample_id="s", value=float(calls["n"]))

    campaign = run_campaign(
        "camp-2",
        proposer=lambda step, hist: {"i": step},
        instrument=flaky,
        max_experiments=3,
    )
    statuses = [s["status"] for s in campaign.steps]
    assert statuses == ["improved", "failed", "improved"]
    assert campaign.best_value == 3.0


def test_proposer_failure_stops_honestly() -> None:
    def bad_proposer(step, hist):
        raise ValueError("no more ideas")

    campaign = run_campaign("camp-3", bad_proposer, lambda s: Measurement("x", 1.0), max_experiments=3)
    assert campaign.stopped_reason == "proposer_failed"
    assert campaign.steps[0]["status"] == "failed"
