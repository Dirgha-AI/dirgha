"""Yash-pattern showcase: full loop offline, no patient data, deterministic."""

from __future__ import annotations

from dirgha_science.labs.showcase_yash import run_yash_showcase


def test_yash_showcase_end_to_end() -> None:
    result = run_yash_showcase()
    assert result["status"] == "synthesized"
    assert result["verify_passed"] is True
    assert result["archived_sources"] == 7
    assert result["campaign_steps"] >= 1
    assert all("popvax" in u or "rnafoundry" in u for u in result["sources"])
    if result["receipt_verified"] is not None:
        assert result["receipt_verified"] is True


def test_yash_showcase_deterministic() -> None:
    assert run_yash_showcase() == run_yash_showcase()
