"""PyRadiomics backend adapter: absent path, parity math, present path.

The absent path is simulated deterministically by monkeypatching
``importlib.util.find_spec`` to return ``None`` (so it passes even on a
machine where pyradiomics happens to be installed), and the present
path is gated with ``importorskip`` (skipped where it is absent).
"""

from __future__ import annotations

import importlib.util
import math
import subprocess
import sys
from pathlib import Path

import numpy as np
import pytest

from dirgha_science.labs import radiomics_backend as backend
from dirgha_science.labs.radiomics_backend import (
    BackendUnavailable,
    available,
    compare_features,
    extract_features_full,
)

REPO_ROOT = Path(__file__).resolve().parents[2]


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
    _patch_find_spec(monkeypatch, present={"radiomics"})
    assert available() is True


def test_absent_backend_raises_backend_unavailable(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _patch_find_spec(monkeypatch, present=set())
    assert available() is False
    with pytest.raises(BackendUnavailable):
        extract_features_full(np.ones((4, 4)))
    with pytest.raises(BackendUnavailable):
        extract_features_full(np.ones((4, 4)), mask=np.ones((4, 4)))
    # Never fabricates: the alias must fail the same way.
    with pytest.raises(BackendUnavailable):
        backend.extract_features(np.ones((4, 4)))


def test_simpleitk_missing_raises_named_error(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # radiomics discoverable, SimpleITK not: guarded conversion must fail
    # with the simpleitk-missing message before any feature extraction.
    _patch_find_spec(monkeypatch, present={"radiomics"})
    assert available() is True
    with pytest.raises(BackendUnavailable, match="simpleitk missing"):
        extract_features_full(np.ones((4, 4)))


def test_import_is_lazy_no_radiomics_or_simpleitk_loaded() -> None:
    # Fresh interpreter: importing the adapter must not import the
    # (possibly absent / heavy) backends.
    code = (
        "import sys\n"
        "import dirgha_science.labs.radiomics_backend as b\n"
        "assert 'radiomics' not in sys.modules, 'radiomics imported eagerly'\n"
        "assert 'SimpleITK' not in sys.modules, 'SimpleITK imported eagerly'\n"
        "assert callable(b.available) and callable(b.extract_features_full)\n"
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
    # Cross-check against the real environment (not monkeypatched):
    # if find_spec says absent, available() is False and extraction
    # raises rather than returning values.
    if importlib.util.find_spec("radiomics") is None:
        assert available() is False
        with pytest.raises(BackendUnavailable):
            extract_features_full(np.ones((4, 4)))


# ---------------------------------------------------------------------------
# compare_features math (synthetic dicts, b is the reference)
# ---------------------------------------------------------------------------


def test_compare_features_identical_is_zero() -> None:
    a = {"mean": 2.5, "std": 0.0, "p50": -3.0}
    assert compare_features(a, dict(a)) == {"mean": 0.0, "std": 0.0, "p50": 0.0}


def test_compare_features_known_relative_diffs() -> None:
    a = {"x": 110.0, "y": 2.0, "z": -10.0}
    b = {"x": 100.0, "y": 1.0, "z": -5.0}
    out = compare_features(a, b)
    assert out["x"] == pytest.approx(10.0 / 100.0)
    assert out["y"] == pytest.approx(1.0 / 1.0)
    assert out["z"] == pytest.approx(5.0 / 5.0)


def test_compare_features_zero_reference_fallback() -> None:
    assert compare_features({"x": 0.0}, {"x": 0.0}) == {"x": 0.0}
    assert compare_features({"x": 5.0}, {"x": 0.0}) == {"x": 1.0}
    assert compare_features({"x": -5.0}, {"x": 0.0}) == {"x": 1.0}


def test_compare_features_only_common_numeric_keys() -> None:
    a = {"shared": 2.0, "only_a": 9.0, "text": "nope", "flag": True}
    b = {"shared": 1.0, "only_b": 9.0, "text": 1.0, "flag": 1.0}
    out = compare_features(a, b)
    assert out == {"shared": pytest.approx(1.0)}


def test_compare_features_accepts_ints_and_numpy_scalars() -> None:
    out = compare_features(
        {"i": 3, "n": np.float64(2.0)},
        {"i": 2, "n": np.float64(1.0)},
    )
    assert out["i"] == pytest.approx(0.5)
    assert out["n"] == pytest.approx(1.0)
    assert all(isinstance(v, float) for v in out.values())


def test_compare_features_empty_and_disjoint() -> None:
    assert compare_features({}, {}) == {}
    assert compare_features({"a": 1.0}, {"b": 1.0}) == {}


# ---------------------------------------------------------------------------
# Present-backend path (only runs where pyradiomics + SimpleITK exist)
# ---------------------------------------------------------------------------


def test_present_path_extracts_plain_float_dict() -> None:
    pytest.importorskip("radiomics")
    pytest.importorskip("SimpleITK")
    assert available() is True

    image = np.arange(8 * 8 * 8, dtype=float).reshape(8, 8, 8)
    mask = np.ones((8, 8, 8), dtype=np.uint8)
    feats = extract_features_full(image, mask)
    assert isinstance(feats, dict) and feats
    assert all(isinstance(k, str) for k in feats)
    assert all(isinstance(v, float) and math.isfinite(v) for v in feats.values())
    # Mask is optional: whole image is the ROI.
    feats_no_mask = extract_features_full(image)
    assert isinstance(feats_no_mask, dict) and feats_no_mask
