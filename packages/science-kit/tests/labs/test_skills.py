"""Skill registry: fail-closed dispatch + routing table."""

from __future__ import annotations

import pytest

from dirgha_science.labs.skills import SkillError, default_registry, route_task


def test_registry_dispatch_radiomics_and_survival() -> None:
    registry = default_registry()
    assert registry.names() == ["radiomics", "survival"]
    feats = registry.dispatch("radiomics", {"image": [[1.0, 2.0], [3.0, 4.0]]})
    assert feats["mean"] == 2.5
    km = registry.dispatch("survival", {"durations": [5, 9], "events": [1, 1]})
    assert km["median_survival"] == 5.0  # S drops to 0.5 at t=5


def test_unknown_skill_and_task_deny_closed() -> None:
    registry = default_registry()
    with pytest.raises(SkillError, match="unknown_skill"):
        registry.dispatch("nope", {})
    with pytest.raises(SkillError, match="unknown_task_kind"):
        route_task("nope")


def test_routing_table() -> None:
    assert route_task("evidence") == "opencode"
    assert route_task("radiomics") == "skill:radiomics"
    assert route_task("survival") == "skill:survival"
    assert route_task("imaging") == "external:pending"
