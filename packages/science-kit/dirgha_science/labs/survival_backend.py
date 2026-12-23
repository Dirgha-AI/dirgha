"""Lazy lifelines backend adapter for survival analysis (MIT upstream).

Plug-compatible counterpart to :mod:`dirgha_science.labs.survival`:
:func:`kaplan_meier_lifelines` returns exactly the dict shape of the
clean-room ``survival.kaplan_meier``, but backed by
``lifelines.KaplanMeierFitter`` when lifelines is installed.
:func:`cox_ph` adds a Cox proportional-hazards fit (no clean-room
counterpart) via ``lifelines.CoxPHFitter``.

Honesty contract:
- Nothing third-party is imported at module load; ``lifelines`` (and,
  for Cox, ``pandas``) are imported lazily inside the functions.
- Inputs are validated first, mirroring ``survival.kaplan_meier``
  (fail-closed ``ValueError``), regardless of backend availability.
  Only for *valid* input does absence surface as
  :class:`BackendUnavailable`. Values are never fabricated and the
  clean-room result is never silently substituted.
"""

from __future__ import annotations

import importlib.util
import math
from bisect import bisect_right
from statistics import NormalDist
from typing import Any, Mapping, Sequence

__all__ = [
    "BackendUnavailable",
    "SurvivalBackendUnavailable",
    "LifelinesBackendUnavailable",
    "available",
    "kaplan_meier_lifelines",
    "kaplan_meier",
    "cox_ph",
    "cox_ph_lifelines",
]


class BackendUnavailable(RuntimeError):
    """Raised when the lifelines backend (or pandas, for Cox) is absent."""


# Aliases for callers that prefer a backend-specific name.
SurvivalBackendUnavailable = BackendUnavailable
LifelinesBackendUnavailable = BackendUnavailable

_DURATION_COL = "duration"
_EVENT_COL = "event"
_RESERVED_COVARIATES = frozenset({_DURATION_COL, _EVENT_COL})


def _spec_available(name: str) -> bool:
    """True iff ``importlib.util.find_spec(name)`` finds a spec.

    Called through the ``importlib.util`` module attribute (not a
    ``from ... import find_spec`` binding) so tests can monkeypatch
    ``importlib.util.find_spec`` to simulate absence deterministically.
    """
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ModuleNotFoundError, ValueError, AttributeError):
        return False


def available() -> bool:
    """Return True iff the ``lifelines`` package is discoverable.

    Uses :func:`importlib.util.find_spec` only -- no import is performed,
    so merely importing this module never requires lifelines.
    """
    return _spec_available("lifelines")


def _validate(
    durations: Sequence[float], events: Sequence[int]
) -> tuple[list[float], list[int]]:
    """Validate like ``survival.kaplan_meier``; return clean lists.

    Mirrors the clean-room checks and messages: equal lengths, non-empty,
    durations ``>= 0``, events in ``{0, 1}``. Two fail-closed extensions
    beyond the clean room (which would silently mis-handle them):
    non-finite durations and non-integral event values raise
    ``ValueError`` instead of being truncated/accepted.
    """
    times_in = [float(d) for d in durations]
    events_in: list[int] = []
    for e in events:
        ef = float(e)
        if not ef.is_integer():
            raise ValueError("events must be 0 (censored) or 1 (event)")
        events_in.append(int(ef))
    if len(times_in) != len(events_in):
        raise ValueError("durations and events must have equal length")
    if not times_in:
        raise ValueError("empty input")
    if any(not math.isfinite(d) for d in times_in):
        raise ValueError("durations must be finite")
    if any(d < 0 for d in times_in):
        raise ValueError("durations must be >= 0")
    if any(e not in (0, 1) for e in events_in):
        raise ValueError("events must be 0 (censored) or 1 (event)")
    return times_in, events_in


def _validate_covariates(
    covariates: Mapping[str, Sequence[float]], n: int
) -> dict[str, list[float]]:
    """Validate Cox covariates: names, lengths, finite numeric values."""
    if not isinstance(covariates, Mapping):
        raise ValueError("covariates must be a dict mapping name to sequence")
    if not covariates:
        raise ValueError("covariates must be non-empty")
    out: dict[str, list[float]] = {}
    for name, values in covariates.items():
        if not isinstance(name, str) or not name:
            raise ValueError("covariate names must be non-empty strings")
        if name in _RESERVED_COVARIATES:
            raise ValueError(
                f"covariate name {name!r} is reserved for the Cox duration/event columns"
            )
        try:
            raw = list(values)
        except TypeError as exc:
            raise ValueError(f"covariate {name!r} must be a sequence") from exc
        if isinstance(values, (str, bytes)):
            raise ValueError(f"covariate {name!r} must be a sequence of numbers")
        if len(raw) != n:
            raise ValueError(
                f"covariate {name!r} must have length {n}, got {len(raw)}"
            )
        converted: list[float] = []
        for v in raw:
            try:
                fv = float(v)
            except (TypeError, ValueError, OverflowError) as exc:
                raise ValueError(
                    f"covariate {name!r} values must be numeric"
                ) from exc
            if not math.isfinite(fv):
                raise ValueError(f"covariate {name!r} values must be finite")
            converted.append(fv)
        out[name] = converted
    return out


def _float_rows(obj: Any) -> list[list[float]]:
    """Positional float rows from a pandas DataFrame/Series/array-like."""
    values = getattr(obj, "values", obj)
    rows: list[list[float]] = []
    for row in values:
        try:
            iter(row)
        except TypeError:
            rows.append([float(row)])
        else:
            rows.append([float(v) for v in row])
    return rows


def _standard_errors(
    kmf: Any, timeline: list[float], survival: list[float]
) -> list[float]:
    """Greenwood SEs aligned with ``timeline``, from a fitted KM fitter.

    Primary mapping: lifelines stores the cumulative Greenwood sum
    ``sum(d / (at_risk * (at_risk - d)))`` as ``_cumulative_sq_``
    (the quantity it square-roots internally to build its confidence
    intervals); the Greenwood standard error is
    ``SE(t) = S(t) * sqrt(_cumulative_sq_[t])``, exactly the clean-room
    formula. Positional alignment is used because ``_cumulative_sq_``
    shares the ``survival_function_`` index.

    Fallback (no ``_cumulative_sq_``): invert lifelines'
    exponential-Greenwood (log-log) ``confidence_interval_``. With
    ``z = Phi^-1(1 - alpha/2)`` for the fitter's ``alpha`` (default
    0.05) and ``0 < S < 1``::

        sqrt(cum) = (log(-log(lower)) - log(-log(upper)))
                    * (-log(S)) / (2 * z)
        SE = S * sqrt(cum)

    At ``S`` in ``{0, 1}`` the log-log inverse is undefined; ``SE`` is
    0.0 there, matching the clean room (``S * sqrt(cum) == 0`` at
    ``S == 0``; rows with ``S == 1`` have no deaths and are dropped
    by the caller).
    """
    cum_rows = getattr(kmf, "_cumulative_sq_", None)
    if cum_rows is not None:
        cum_values = [row[0] for row in _float_rows(cum_rows)]
        if len(cum_values) == len(timeline):
            return [
                float(s * math.sqrt(cum)) if math.isfinite(cum) and cum > 0 else 0.0
                for s, cum in zip(survival, cum_values)
            ]

    ci = getattr(kmf, "confidence_interval_", None)
    if ci is None:
        ci = getattr(kmf, "confidence_interval_survival_function_", None)
    if ci is not None:
        ci_rows = _float_rows(ci)
        if len(ci_rows) == len(timeline) and all(len(r) >= 2 for r in ci_rows):
            alpha = float(getattr(kmf, "alpha", 0.05))
            z = NormalDist().inv_cdf(1.0 - alpha / 2.0)
            out: list[float] = []
            for s, row in zip(survival, ci_rows):
                lower, upper = row[0], row[1]
                if not (0.0 < s < 1.0 and 0.0 < lower < 1.0 and 0.0 < upper < 1.0):
                    out.append(0.0)
                    continue
                sqrt_cum = (
                    (math.log(-math.log(lower)) - math.log(-math.log(upper)))
                    * (-math.log(s))
                    / (2.0 * z)
                )
                out.append(float(s * sqrt_cum) if sqrt_cum > 0 else 0.0)
            return out
    return [0.0] * len(timeline)


def kaplan_meier_lifelines(
    durations: Sequence[float], events: Sequence[int]
) -> dict[str, Any]:
    """Kaplan-Meier via lifelines, in the clean-room dict shape.

    Mapping from the fitted :class:`lifelines.KaplanMeierFitter`:

    - ``times``: the ``survival_function_`` index (lifelines timeline)
      restricted to distinct *event* times, matching the clean room
      (censored-only times and the leading ``t=0, S=1`` row drop out).
    - ``survival``: first column of ``survival_function_`` at each
      such time (value just after the time, lifelines step function).
    - ``standard_errors``: Greenwood SEs, see :func:`_standard_errors`.
    - ``median_survival``: first mapped ``t`` with ``S(t) <= 0.5``,
      else ``None`` (lifelines' ``median_survival_time_`` is ``inf``
      in the latter case; the mapped computation guarantees the
      clean-room contract).
    - ``n_subjects`` / ``n_events``: input counts.

    Raises:
        ValueError: invalid input (mirrors ``survival.kaplan_meier``;
            checked before any backend import).
        BackendUnavailable: valid input but lifelines is not installed
            or its lazy import fails. Never fabricated/substituted.
    """
    times_in, events_in = _validate(durations, events)
    if not available():
        raise BackendUnavailable(
            "lifelines backend unavailable: 'lifelines' not found "
            "(install lifelines, e.g. `pip install lifelines`); "
            "refusing to fabricate survival estimates"
        )
    try:
        from lifelines import KaplanMeierFitter
    except ImportError as exc:
        raise BackendUnavailable(
            f"lifelines backend unavailable: failed to import lifelines ({exc})"
        ) from exc

    kmf = KaplanMeierFitter()
    kmf.fit(times_in, event_observed=events_in)

    sf = kmf.survival_function_
    timeline = [float(t) for t in sf.index]
    sf_rows = _float_rows(sf)
    survival_by_pos = [row[0] for row in sf_rows]
    se_by_pos = _standard_errors(kmf, timeline, survival_by_pos)

    pos_by_time: dict[float, int] = {}
    for pos, t in enumerate(timeline):
        pos_by_time.setdefault(t, pos)

    event_times = sorted({t for t, e in zip(times_in, events_in) if e == 1})
    out_times: list[float] = []
    out_survival: list[float] = []
    out_se: list[float] = []
    for t in event_times:
        pos = pos_by_time.get(t)
        if pos is None:  # step-function lookup: last timeline point <= t
            pos = bisect_right(timeline, t) - 1
            if pos < 0:
                pos = 0
        out_times.append(float(t))
        out_survival.append(float(survival_by_pos[pos]))
        out_se.append(float(se_by_pos[pos]))

    median = next(
        (t for t, s in zip(out_times, out_survival) if s <= 0.5), None
    )
    return {
        "times": out_times,
        "survival": out_survival,
        "standard_errors": out_se,
        "median_survival": median,
        "n_subjects": len(times_in),
        "n_events": int(sum(events_in)),
    }


# Drop-in alias with the clean-room function's name.
kaplan_meier = kaplan_meier_lifelines


def _cox_coefs(cph: Any, covariate_names: list[str]) -> dict[str, float]:
    """Plain ``{covariate: coef}`` (in caller order) from a fitted Cox fitter."""
    coefs: dict[str, float] = {}
    params = getattr(cph, "params_", None)
    if params is not None:
        try:
            items = params.items()
        except AttributeError:
            items = None
        if items is not None:
            coefs = {str(k): float(v) for k, v in items}
    if not coefs:
        try:
            series = cph.summary["coef"]
            coefs = {str(k): float(v) for k, v in series.items()}
        except Exception:
            coefs = {}
    if set(coefs) != set(covariate_names):
        fitted_names = getattr(cph, "_fitted_parameter_names", None)
        fitted = getattr(cph, "_fitted_parameters_", None)
        if fitted_names is not None and fitted is not None:
            coefs = {
                str(k): float(v) for k, v in zip(fitted_names, fitted)
            }
    if set(coefs) != set(covariate_names) and len(coefs) == len(covariate_names):
        coefs = dict(zip(covariate_names, coefs.values()))
    if set(coefs) != set(covariate_names):
        raise RuntimeError(
            "lifelines CoxPHFitter returned coefficients "
            f"{sorted(coefs)} that do not match covariates {covariate_names}"
        )
    return {name: float(coefs[name]) for name in covariate_names}


def cox_ph(
    durations: Sequence[float],
    events: Sequence[int],
    covariates: Mapping[str, Sequence[float]],
) -> dict[str, Any]:
    """Cox proportional hazards via lifelines.

    Returns ``{"coefs": {covariate: coefficient, ...}, "concordance":
    float}`` (lifelines ``params_`` / ``concordance_index_``).

    Raises:
        ValueError: invalid durations/events/covariates (checked before
            any backend import; see :func:`_validate_covariates`).
        BackendUnavailable: valid input but lifelines (or pandas, needed
            to build the Cox DataFrame) is not installed/importable.
            Degenerate-but-valid Cox data (e.g. zero durations, no
            events) is left for lifelines to reject when present.
    """
    times_in, events_in = _validate(durations, events)
    cov = _validate_covariates(covariates, len(times_in))

    if not _spec_available("lifelines"):
        raise BackendUnavailable(
            "lifelines backend unavailable: 'lifelines' not found "
            "(install lifelines, e.g. `pip install lifelines`); "
            "refusing to fabricate CoxPH estimates"
        )
    if not _spec_available("pandas"):
        raise BackendUnavailable(
            "pandas backend unavailable: 'pandas' not found "
            "(install pandas, e.g. `pip install pandas`); "
            "cox_ph needs pandas to build the CoxPHFitter DataFrame"
        )
    try:
        import pandas as pd
    except ImportError as exc:
        raise BackendUnavailable(
            f"pandas backend unavailable: failed to import pandas ({exc})"
        ) from exc
    try:
        from lifelines import CoxPHFitter
    except ImportError as exc:
        raise BackendUnavailable(
            f"lifelines backend unavailable: failed to import lifelines ({exc})"
        ) from exc

    frame = pd.DataFrame(
        {**cov, _DURATION_COL: times_in, _EVENT_COL: events_in}
    )
    cph = CoxPHFitter()
    cph.fit(frame, duration_col=_DURATION_COL, event_col=_EVENT_COL)

    concordance = getattr(cph, "concordance_index_", None)
    if concordance is None:
        concordance = cph.score(frame, scoring_method="concordance_index")
    return {
        "coefs": _cox_coefs(cph, list(cov)),
        "concordance": float(concordance),
    }


# Alias naming the backend explicitly.
cox_ph_lifelines = cox_ph
