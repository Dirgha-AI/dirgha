"""Showcase: full-vision loop runs deterministically end-to-end offline."""

from __future__ import annotations

from dirgha_science.labs.showcase import run_showcase


def test_showcase_end_to_end() -> None:
    result = run_showcase()
    assert len(result["hypotheses_ranked"]) == 3
    assert result["campaign_steps"] == 3
    assert result["campaign_best_sample"] in result["hypotheses_ranked"]
    assert result["report_chars"] > 500
    if result["receipt"] is not None:
        assert result["receipt"]["verified"] is True


def test_showcase_is_deterministic() -> None:
    assert run_showcase()["canonical"] == run_showcase()["canonical"]
