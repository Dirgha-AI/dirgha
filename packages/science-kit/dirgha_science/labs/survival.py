"""Clean-room Kaplan-Meier survival estimator (numpy-free, stdlib only).

Product-limit estimator with Greenwood standard errors and median survival.
Replicates the standard KM contract (cf. lifelines, MIT) so a lifelines
backend can swap in behind the skill interface without caller changes.
Not a Cox model — no covariates, no proportional-hazards claim.
"""

from __future__ import annotations

import math
from typing import Any, Sequence


def kaplan_meier(durations: Sequence[float], events: Sequence[int]) -> dict[str, Any]:
    """Estimate survival from (duration, event=1/0) pairs.

    Returns distinct event times, survival just after each time, Greenwood
    standard errors, and median survival (first t with S(t) <= 0.5, else None).
    Fail-closed: mismatched lengths, negative durations, or event values
    outside {0, 1} raise ValueError; empty input raises ValueError.
    """

    times_in = [float(d) for d in durations]
    events_in = [int(e) for e in events]
    if len(times_in) != len(events_in):
        raise ValueError("durations and events must have equal length")
    if not times_in:
        raise ValueError("empty input")
    if any(d < 0 for d in times_in):
        raise ValueError("durations must be >= 0")
    if any(e not in (0, 1) for e in events_in):
        raise ValueError("events must be 0 (censored) or 1 (event)")

    pairs = sorted(zip(times_in, events_in))
    out_times: list[float] = []
    out_survival: list[float] = []
    out_se: list[float] = []
    survival = 1.0
    greenwood_sum = 0.0
    n = len(pairs)
    i = 0
    while i < n:
        t = pairs[i][0]
        at_risk = n - i
        deaths = 0
        j = i
        while j < n and pairs[j][0] == t:
            deaths += pairs[j][1]
            j += 1
        if deaths:
            survival *= 1.0 - deaths / at_risk
            if at_risk > deaths:
                greenwood_sum += deaths / (at_risk * (at_risk - deaths))
            se = survival * math.sqrt(greenwood_sum) if greenwood_sum > 0 else 0.0
            out_times.append(float(t))
            out_survival.append(float(survival))
            out_se.append(float(se))
        i = j

    median = next((t for t, s in zip(out_times, out_survival) if s <= 0.5), None)
    return {
        "times": out_times,
        "survival": out_survival,
        "standard_errors": out_se,
        "median_survival": median,
        "n_subjects": n,
        "n_events": int(sum(events_in)),
    }
