"""Lifelines survival backend: absent path, validation parity, present path.

Absent-backend behaviour is simulated deterministically by monkeypatching
``importlib.util.find_spec`` (passes even where lifelines is installed);
validation is backend-independent and runs first (mirroring the clean
room); the present path is gated with ``importorskip``.
"""

from __future__ import annotations

import importlib.util
import math
import subprocess
import sys
from pathlib import Path

import pytest

from dirgha_science.labs import survival_backend as backend
from dirgha_science.labs.survival import kaplan_meier as clean_km
from dirgha_science.labs.survival_backend import (
    BackendUnavailable,
    SurvivalBackendUnavailable,
    available,
    cox_ph,
    kaplan_meier_lifelines,
)

REPO_ROOT = Path(__file__).resolve().parents[2]

# Hand-checked small case (see tests/labs/test_survival.py):
# (5,event) (6,censored) (6,event) (9,event) (10,censored)
# -> times [5, 6, 9], survival [0.8, 0.6, 0.3], median 9.
DURATIONS = [5, 6, 6, 9, 10]
EVENTS = [1, 0, 1, 1, 0]

COX_DURATIONS = [2, 5, 7, 10, 3, 4, 9, 12]
COX_EVENTS = [1] * 8
COX_COVARIATES = {"x": [0, 0, 0, 0, 1, 1, 1, 1]}


def _patch_find_spec(monkeypatch: pytest.MonkeyPatch, present: set[str]) -> None:
    """find_spec returns a dummy spec only for names in ``present``."""

    def fake_find_spec(name, package=None):  # noqa: ANN001 - test double
        return object() if name in present else None

    monkeypatch.setattr(importlib.util, "find_spec", fake_find_spec)


# ---------------------------------------------------------------------------
# Availability / absent-backend path
# ---------------------------------------------------------------------------


def test_available_reflects_find_spec(monkeypatch: pytest.MonkeyPatch) -> None:
    _patch_find_spec(monkeypatch, present=set())
    assert available() is False
    _patch_find_spec(monkeypatch, present={"lifelines"})
    assert available() is True


def test_absent_backend_raises_backend_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_find_spec(monkeypatch, present=set())
    assert available() is False
    with pytest.raises(BackendUnavailable, match="lifelines"):
        kaplan_meier_lifelines(DURATIONS, EVENTS)
    # Never fabricates: the clean-room-named alias must fail the same way.
    with pytest.raises(BackendUnavailable):
        backend.kaplan_meier(DURATIONS, EVENTS)


def test_absent_cox_raises_backend_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_find_spec(monkeypatch, present=set())
    with pytest.raises(BackendUnavailable, match="lifelines"):
        cox_ph(COX_DURATIONS, COX_EVENTS, COX_COVARIATES)


def test_cox_pandas_missing_raises_named_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # lifelines discoverable, pandas not: the lazy pandas import gate
    # must fail with BackendUnavailable before any DataFrame is built.
    _patch_find_spec(monkeypatch, present={"lifelines"})
    assert available() is True
    with pytest.raises(BackendUnavailable, match="pandas"):
        cox_ph(COX_DURATIONS, COX_EVENTS, COX_COVARIATES)


def test_present_but_unimportable_raises_backend_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    if importlib.util.find_spec("lifelines") is not None:
        pytest.skip("lifelines is actually importable in this environment")
    _patch_find_spec(monkeypatch, present={"lifelines", "pandas"})
    assert available() is True
    with pytest.raises(BackendUnavailable, match="failed to import lifelines"):
        kaplan_meier_lifelines(DURATIONS, EVENTS)
    with pytest.raises(BackendUnavailable, match="failed to import lifelines"):
        cox_ph(COX_DURATIONS, COX_EVENTS, COX_COVARIATES)


def test_import_is_lazy_no_lifelines_or_pandas_loaded() -> None:
    # Fresh interpreter: importing the adapter must not import the
    # (possibly absent / heavy) backends.
    code = (
        "import sys\n"
        "import dirgha_science.labs.survival_backend as b\n"
        "assert 'lifelines' not in sys.modules, 'lifelines imported eagerly'\n"
        "assert 'pandas' not in sys.modules, 'pandas imported eagerly'\n"
        "assert callable(b.available) and callable(b.kaplan_meier_lifelines)\n"
        "assert callable(b.cox_ph)\n"
        "print('lazy-ok', b.available())\n"
    )
    proc = subprocess.run(
        [sys.executable, "-c", code],
        cwd=str(REPO_ROOT),
        capture_output=True,
        text=True,
        timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    assert "lazy-ok" in proc.stdout


def test_absent_in_this_env_matches_find_spec() -> None:
    # Cross-check against the real environment (not monkeypatched).
    if importlib.util.find_spec("lifelines") is None:
        assert available() is False
        with pytest.raises(BackendUnavailable):
            kaplan_meier_lifelines(DURATIONS, EVENTS)
        with pytest.raises(BackendUnavailable):
            cox_ph(COX_DURATIONS, COX_EVENTS, COX_COVARIATES)


def test_error_and_alias_names() -> None:
    assert issubclass(BackendUnavailable, RuntimeError)
    assert SurvivalBackendUnavailable is BackendUnavailable
    assert backend.LifelinesBackendUnavailable is BackendUnavailable
    assert backend.kaplan_meier is kaplan_meier_lifelines
    assert backend.cox_ph_lifelines is cox_ph


# ---------------------------------------------------------------------------
# Validation parity with the clean-room estimator (backend-independent)
# ---------------------------------------------------------------------------

_BAD_KM_CASES = [
    ([], []),
    ([1, 2], [1]),
    ([-1], [1]),
    ([1], [2]),
    ([1], [-1]),
]


@pytest.mark.parametrize(("durations", "events"), _BAD_KM_CASES)
def test_validation_parity_with_clean_room(durations, events) -> None:
    with pytest.raises(ValueError) as clean_exc:
        clean_km(durations, events)
    with pytest.raises(ValueError) as backend_exc:
        kaplan_meier_lifelines(durations, events)
    assert str(backend_exc.value) == str(clean_exc.value)


def test_validation_precedes_backend_absence(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Documented precedence: invalid input is ValueError even when the
    # backend is absent; BackendUnavailable is only for valid input.
    _patch_find_spec(monkeypatch, present=set())
    with pytest.raises(ValueError):
        kaplan_meier_lifelines([-1], [1])
    with pytest.raises(ValueError):
        cox_ph(COX_DURATIONS, COX_EVENTS, {"x": [0, 1]})


@pytest.mark.parametrize(
    ("durations", "events"),
    [
        ([float("nan")], [1]),
        ([float("inf")], [1]),
        ([1], [0.5]),
        ([1], [1.5]),
    ],
)
def test_rejects_nonfinite_and_nonintegral(durations, events) -> None:
    # Stricter than the clean room (which truncates 1.5 -> 1 and would
    # mishandle NaN): fail-closed ValueError.
    with pytest.raises(ValueError):
        kaplan_meier_lifelines(durations, events)


@pytest.mark.parametrize(("durations", "events"), _BAD_KM_CASES[:3])
def test_cox_validation_mirrors_km(durations, events) -> None:
    with pytest.raises(ValueError):
        cox_ph(durations, events, {"x": [0] * len(durations)})


def test_cox_covariate_validation() -> None:
    with pytest.raises(ValueError, match="non-empty"):
        cox_ph(COX_DURATIONS, COX_EVENTS, {})
    with pytest.raises(ValueError, match="length"):
        cox_ph(COX_DURATIONS, COX_EVENTS, {"x": [0, 1]})
    with pytest.raises(ValueError, match="reserved"):
        cox_ph(COX_DURATIONS, COX_EVENTS, {"duration": COX_COVARIATES["x"]})
    with pytest.raises(ValueError, match="reserved"):
        cox_ph(COX_DURATIONS, COX_EVENTS, {"event": COX_COVARIATES["x"]})
    with pytest.raises(ValueError, match="finite"):
        bad = [0, 0, 0, 0, float("nan"), 1, 1, 1]
        cox_ph(COX_DURATIONS, COX_EVENTS, {"x": bad})
    with pytest.raises(ValueError, match="non-empty strings"):
        cox_ph(COX_DURATIONS, COX_EVENTS, {"": COX_COVARIATES["x"]})
    with pytest.raises(ValueError, match="dict mapping"):
        cox_ph(COX_DURATIONS, COX_EVENTS, [("x", COX_COVARIATES["x"])])  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# Present-backend path (only runs where lifelines is installed)
# ---------------------------------------------------------------------------


def test_present_km_matches_clean_room_handchecked() -> None:
    pytest.importorskip("lifelines")
    assert available() is True

    expected = clean_km(DURATIONS, EVENTS)
    result = kaplan_meier_lifelines(DURATIONS, EVENTS)
    assert set(result) == {
        "times",
        "survival",
        "standard_errors",
        "median_survival",
        "n_subjects",
        "n_events",
    }
    # Hand-checked values and clean-room agreement.
    assert result["times"] == pytest.approx([5.0, 6.0, 9.0], abs=1e-9)
    assert result["survival"] == pytest.approx([0.8, 0.6, 0.3], abs=1e-9)
    assert result["times"] == pytest.approx(expected["times"], abs=1e-9)
    assert result["survival"] == pytest.approx(expected["survival"], abs=1e-9)
    assert result["standard_errors"] == pytest.approx(
        expected["standard_errors"], abs=1e-6
    )
    assert result["median_survival"] == 9.0
    assert result["n_subjects"] == 5
    assert result["n_events"] == 3


def test_present_km_simple_no_censoring() -> None:
    pytest.importorskip("lifelines")
    expected = clean_km([5, 9], [1, 1])
    result = kaplan_meier_lifelines([5, 9], [1, 1])
    assert result["times"] == pytest.approx(expected["times"], abs=1e-9)
    assert result["survival"] == pytest.approx([0.5, 0.0], abs=1e-9)
    assert result["standard_errors"] == pytest.approx(
        expected["standard_errors"], abs=1e-6
    )
    assert result["median_survival"] == 5.0
    assert result["n_subjects"] == 2
    assert result["n_events"] == 2


def test_present_km_all_censored_matches_clean_room() -> None:
    pytest.importorskip("lifelines")
    expected = clean_km(DURATIONS, [0] * len(DURATIONS))
    result = kaplan_meier_lifelines(DURATIONS, [0] * len(DURATIONS))
    assert result["times"] == expected["times"] == []
    assert result["survival"] == expected["survival"] == []
    assert result["standard_errors"] == expected["standard_errors"] == []
    assert result["median_survival"] is None
    assert result["n_subjects"] == expected["n_subjects"] == 5
    assert result["n_events"] == 0


def test_present_cox_ph_smoke() -> None:
    pytest.importorskip("lifelines")
    pytest.importorskip("pandas")
    assert available() is True

    result = cox_ph(COX_DURATIONS, COX_EVENTS, COX_COVARIATES)
    assert set(result) == {"coefs", "concordance"}
    assert set(result["coefs"]) == {"x"}
    coef = result["coefs"]["x"]
    assert isinstance(coef, float) and math.isfinite(coef)
    # x=1 subjects live longer (score at beta=0 is negative), so the
    # Cox coefficient (log hazard ratio) must be negative.
    assert coef < 0
    concordance = result["concordance"]
    assert isinstance(concordance, float) and math.isfinite(concordance)
    assert 0.0 <= concordance <= 1.0
