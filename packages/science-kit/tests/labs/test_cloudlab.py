"""Cloud-lab adapter: campaign closes through a (fake) wet lab, provenance chained."""

from __future__ import annotations

from dirgha_science.labs.campaign import run_campaign
from dirgha_science.labs.cloudlab import FakeCloudLab, cloud_instrument, ingest_measurements


def test_campaign_learns_through_cloud_lab() -> None:
    lab = FakeCloudLab(optimum=0.7)
    proposed = iter([0.0, 0.5, 0.9, 0.72])
    campaign = run_campaign(
        "wet-campaign",
        proposer=lambda step, hist: {"x": next(proposed)},
        instrument=cloud_instrument(lab),
        max_experiments=4,
    )
    assert campaign.best_value == -((0.72 - 0.7) ** 2)
    assert len(lab.submissions) == 4
    assert campaign.best_sample.startswith("sample-fake-")


def test_ingestion_chains_custody() -> None:
    lab = FakeCloudLab()
    instrument = cloud_instrument(lab)
    measurements = [instrument({"x": x}) for x in (0.2, 0.8)]
    records = ingest_measurements(measurements, source="fake-cloud-lab")
    assert records[0]["prev_hash"] == "GENESIS"
    assert records[1]["prev_hash"] == records[0]["record_hash"]
    assert all(len(r["record_hash"]) == 64 for r in records)


def test_failed_cloud_run_raises_named() -> None:
    from dirgha_science.labs.cloudlab import CloudLabUnavailable, cloud_instrument

    class BrokenLab:
        name = "broken"

        def submit(self, experiment):
            from dirgha_science.labs.cloudlab import CloudRun

            return CloudRun(run_ref="r1", status="failed", outputs={})

    campaign = run_campaign(
        "wet-fail",
        proposer=lambda step, hist: {"x": 0.1},
        instrument=cloud_instrument(BrokenLab()),
        max_experiments=2,
    )
    assert campaign.best_value is None
    assert [s["status"] for s in campaign.steps] == ["failed", "failed"]
