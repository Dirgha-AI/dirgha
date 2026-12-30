"""Kaplan-Meier: hand-checked small examples."""

from __future__ import annotations

import pytest

from dirgha_science.labs.survival import kaplan_meier


def test_simple_no_censoring() -> None:
    # durations 5,9 both events: S(5)=1/2, S(9)=0; median=5
    result = kaplan_meier([5, 9], [1, 1])
    assert result["times"] == [5.0, 9.0]
    assert result["survival"] == [0.5, 0.0]
    assert result["median_survival"] == 5.0
    assert result["n_events"] == 2


def test_censoring_hand_checked() -> None:
    # subjects: (5,event) (6,censored) (6,event) (9,event) (10,censored)
    # t=5: at risk 5, deaths 1 -> S=0.8
    # t=6: at risk 4 (after t=5 removal... pairs sorted: 5e,6c,6e,9e,10c;
    #      at t=6 at_risk=4, deaths=1 -> S=0.8*0.75=0.6
    # t=9: at risk 2, deaths 1 -> S=0.6*0.5=0.3 ; median = 9 (first S<=0.5)
    result = kaplan_meier([5, 6, 6, 9, 10], [1, 0, 1, 1, 0])
    assert result["times"] == [5.0, 6.0, 9.0]
    assert result["survival"] == pytest.approx([0.8, 0.6, 0.3])
    assert result["median_survival"] == 9.0
    assert result["standard_errors"][0] == pytest.approx(0.8 * (1 / (5 * 4)) ** 0.5)


def test_median_none_when_survival_stays_above_half() -> None:
    result = kaplan_meier([5, 6, 6, 9, 10], [1, 0, 0, 0, 0])
    assert result["median_survival"] is None


def test_rejects_bad_input() -> None:
    with pytest.raises(ValueError):
        kaplan_meier([], [])
    with pytest.raises(ValueError):
        kaplan_meier([1, 2], [1])
    with pytest.raises(ValueError):
        kaplan_meier([-1], [1])
    with pytest.raises(ValueError):
        kaplan_meier([1], [2])
