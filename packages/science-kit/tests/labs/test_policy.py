"""Placement matrix: every cell tested, unknowns denied."""

from __future__ import annotations

import pytest

from dirgha_science.labs.policy import DATA_CLASSES, PLACEMENT, PROVIDERS, decide


def test_every_registered_provider_has_a_kind_for_every_data_class() -> None:
    for provider in PROVIDERS:
        for data_class in DATA_CLASSES:
            decision = decide(provider=provider, data_class=data_class)
            assert decision.provider == provider
            assert decision.data_class == data_class


def test_local_and_self_hosted_allow_all_registered_classes() -> None:
    for provider in ("local-process", "local-container", "opencode", "self-hosted-k8s"):
        for data_class in DATA_CLASSES:
            assert decide(provider=provider, data_class=data_class).allowed, (provider, data_class)


@pytest.mark.parametrize("provider", ["runpod", "daytona"])
def test_cloud_allows_public_only(provider: str) -> None:
    assert decide(provider=provider, data_class="public").allowed
    assert decide(provider=provider, data_class="personal").reason_code == "placement_prohibited"
    assert decide(provider=provider, data_class="clinical").reason_code == "placement_prohibited"
    assert decide(provider=provider, data_class="deidentified").reason_code == "contract_required"


def test_unknown_provider_and_class_deny_closed() -> None:
    assert decide(provider="mystery-cloud", data_class="public").reason_code == "unknown_provider"
    assert decide(provider="local-process", data_class="secret").reason_code == "unknown_data_class"
    assert decide(provider="", data_class="").allowed is False


def test_matrix_table_matches_decide() -> None:
    for (kind, data_class), allowed in PLACEMENT.items():
        provider = {"local": "local-process", "self-hosted": "self-hosted-k8s", "cloud": "runpod"}[kind]
        assert decide(provider=provider, data_class=data_class).allowed is allowed
