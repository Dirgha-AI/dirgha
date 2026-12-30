"""Cost-aware routing: policy gates first, then cheapest, deterministically."""

from __future__ import annotations

import pytest

from dirgha_science.labs.policy import PROVIDERS
from dirgha_science.labs.routing import DEFAULT_COSTS, ProviderCost, choose_provider


def _costs(**entries: tuple[float | None, int]) -> dict[str, ProviderCost]:
    return {name: ProviderCost(name, cost, tier) for name, (cost, tier) in entries.items()}


def test_default_costs_cover_exactly_the_registered_providers() -> None:
    assert set(DEFAULT_COSTS) == PROVIDERS
    for name, entry in DEFAULT_COSTS.items():
        assert entry.name == name
    for name in ("local-process", "local-container", "opencode", "self-hosted-k8s", "fake"):
        assert DEFAULT_COSTS[name].est_cost_usd == 0.0
    # Cloud cost is unknown in this build, not free.
    assert DEFAULT_COSTS["runpod"].est_cost_usd is None
    assert DEFAULT_COSTS["daytona"].est_cost_usd is None


def test_provider_cost_fields() -> None:
    entry = ProviderCost("runpod", 0.25, 3)
    assert entry.name == "runpod"
    assert entry.est_cost_usd == 0.25
    assert entry.latency_tier == 3
    assert entry["est_cost_usd"] == 0.25


def test_cheapest_allowed_wins() -> None:
    costs = _costs(runpod=(0.01, 5), **{"local-process": (1.0, 0)})
    result = choose_provider("public", candidates=["local-process", "runpod"], costs=costs)
    assert result.allowed is True
    assert result.provider == "runpod"
    assert result.cost == costs["runpod"]


def test_known_cost_beats_unknown_cost_even_with_worse_latency() -> None:
    # None (unknown) sorts as +inf, ahead of latency in the ordering.
    costs = _costs(runpod=(None, 0), **{"local-process": (0.5, 9)})
    result = choose_provider("public", candidates=["runpod", "local-process"], costs=costs)
    assert result.provider == "local-process"


def test_tie_break_latency_then_name_is_order_independent() -> None:
    costs = _costs(**{"local-process": (0.0, 2), "local-container": (0.0, 1)})
    forward = choose_provider(
        "public", candidates=["local-process", "local-container"], costs=costs
    )
    backward = choose_provider(
        "public", candidates=["local-container", "local-process"], costs=costs
    )
    assert forward.provider == backward.provider == "local-container"

    tied = _costs(**{"local-container": (0.0, 1), "fake": (0.0, 1)})
    forward = choose_provider("public", candidates=["local-container", "fake"], costs=tied)
    backward = choose_provider("public", candidates=["fake", "local-container"], costs=tied)
    assert forward.provider == backward.provider == "fake"  # alphabetical last resort


def test_clinical_never_cloud_even_if_cloud_is_cheapest() -> None:
    costs = _costs(
        runpod=(0.0, 0),
        daytona=(0.0, 0),
        **{"local-process": (10.0, 9)},
    )
    result = choose_provider(
        "clinical",
        candidates=["runpod", "daytona", "local-process"],
        costs=costs,
    )
    assert result.allowed is True
    assert result.provider == "local-process"
    assert result.denials == {
        "runpod": "placement_prohibited",
        "daytona": "placement_prohibited",
    }
    assert "placement_prohibited" in result.reason


@pytest.mark.parametrize("data_class", ["clinical", "personal", "deidentified"])
def test_non_public_never_cloud(data_class: str) -> None:
    result = choose_provider(data_class, candidates=["runpod", "daytona"])
    assert result.allowed is False
    assert result.provider is None


def test_deidentified_cloud_denial_code_is_contract_required() -> None:
    result = choose_provider("deidentified", candidates=["runpod"])
    assert result.allowed is False
    assert result.provider is None
    assert result.reason == "no_allowed_provider:contract_required"


def test_all_denied_joins_denial_codes() -> None:
    result = choose_provider("clinical", candidates=["runpod", "daytona"])
    assert result.allowed is False
    assert result.provider is None
    assert result.reason == "no_allowed_provider:placement_prohibited,placement_prohibited"
    assert result.excluded == (
        ("runpod", "placement_prohibited"),
        ("daytona", "placement_prohibited"),
    )


def test_empty_candidates_is_all_denied() -> None:
    result = choose_provider("public", candidates=[])
    assert result.allowed is False
    assert result.provider is None
    assert result.reason == "no_allowed_provider:no_candidates"


def test_unknown_candidate_excluded_with_reason_tracked() -> None:
    result = choose_provider("public", candidates=["mystery-cloud", "local-process"])
    assert result.allowed is True
    assert result.provider == "local-process"
    assert result.excluded == (("mystery-cloud", "unknown_provider"),)
    assert result.denials == {"mystery-cloud": "unknown_provider"}
    assert "unknown_provider" in result.reason

    only_unknown = choose_provider("public", candidates=["mystery-cloud"])
    assert only_unknown.allowed is False
    assert only_unknown.provider is None
    assert only_unknown.reason == "no_allowed_provider:unknown_provider"


def test_unknown_data_class_denies_everything() -> None:
    result = choose_provider("secret", candidates=["local-process"])
    assert result.allowed is False
    assert result.reason == "no_allowed_provider:unknown_data_class"


def test_default_candidates_pick_local_process_for_every_class() -> None:
    # candidates=None -> all registered providers; zero-cost local-process
    # also has the best (lowest) default latency tier.
    for data_class in ("public", "deidentified", "personal", "clinical"):
        result = choose_provider(data_class)
        assert result.allowed is True
        assert result.provider == "local-process"


def test_explicit_costs_missing_candidate_is_unknown_not_free() -> None:
    result = choose_provider(
        "public",
        candidates=["local-process", "runpod"],
        costs={"runpod": ProviderCost("runpod", 0.01, 0)},
    )
    assert result.provider == "runpod"


def test_provider_cost_candidates_carry_their_costs() -> None:
    result = choose_provider(
        "public",
        candidates=[
            ProviderCost("fake", 0.1, 9),
            ProviderCost("local-process", 5.0, 0),
        ],
    )
    assert result.provider == "fake"


def test_duplicate_candidates_are_deduped() -> None:
    result = choose_provider(
        "clinical", candidates=["local-process", "local-process", "runpod", "runpod"]
    )
    assert result.provider == "local-process"
    assert result.excluded == (("runpod", "placement_prohibited"),)


def test_result_supports_attribute_and_mapping_access() -> None:
    result = choose_provider("public", candidates=["local-process"])
    assert result.provider == result["provider"] == "local-process"
    assert result.allowed is True and result["allowed"] is True
    assert result.reason == result["reason"]
    assert result.reason_code == "allowed"
    assert "provider" in result
    assert result.get("missing", "fallback") == "fallback"
    assert dict(result)["provider"] == "local-process"
    assert result == {
        "provider": "local-process",
        "allowed": True,
        "reason": result.reason,
    }
