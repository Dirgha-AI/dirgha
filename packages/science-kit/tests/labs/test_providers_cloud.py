"""Cloud adapters deny before network; opencode command construction is exact."""

from __future__ import annotations

import dirgha_science.labs.providers_cloud as pc
from dirgha_science.labs.contracts import DataClass, JobSpec
from dirgha_science.labs.providers import PlacementDenied


def _spec(data_class: DataClass = DataClass.PUBLIC) -> JobSpec:
    return JobSpec(job_id="j1", tool="t", image_digest="sha256:x", data_class=data_class)


def test_cloud_denies_policy_before_credentials(monkeypatch) -> None:
    monkeypatch.delenv("RUNPOD_API_KEY", raising=False)
    cloud = pc.CloudProvider("runpod")
    try:
        cloud.run(_spec(DataClass.CLINICAL))
        raised = ""
    except PlacementDenied as exc:
        raised = str(exc)
    assert raised.startswith("placement_prohibited")


def test_cloud_denies_missing_credentials_without_network(monkeypatch) -> None:
    monkeypatch.delenv("DAYTONA_API_KEY", raising=False)
    cloud = pc.CloudProvider("daytona")
    try:
        cloud.run(_spec())
        raised = ""
    except PlacementDenied as exc:
        raised = str(exc)
    assert raised.startswith("missing_credentials")


def test_cloud_with_key_still_refuses_to_fake_dispatch(monkeypatch) -> None:
    monkeypatch.setenv("RUNPOD_API_KEY", "test-key-not-used")
    cloud = pc.CloudProvider("runpod")
    try:
        cloud.run(_spec())
        raised = ""
    except PlacementDenied as exc:
        raised = str(exc)
    assert raised.startswith("transport_not_implemented")


def test_opencode_command_matches_runner_shape() -> None:
    provider = pc.OpencodeProvider()
    cmd = provider.build_command(_spec(), "do the job")
    assert cmd[:2] == ["opencode", "run"]
    assert "--format" in cmd and "json" in cmd
    assert provider.model == "opencode/subq-savant-1.4-free"
    assert cmd[-1] == "do the job"


def test_opencode_missing_binary_denies_named(monkeypatch) -> None:
    monkeypatch.setattr(pc.shutil, "which", lambda _: None)
    provider = pc.OpencodeProvider()
    try:
        provider.run(_spec())
        raised = ""
    except PlacementDenied as exc:
        raised = str(exc)
    assert raised.startswith("tool_not_found")
