"""Lazy PyRadiomics backend adapter (BSD-3-Clause upstream PyRadiomics).

Plug-compatible counterpart to :mod:`dirgha_science.labs.radiomics_lite`:
same call shape -- ``extract_features_full(image, mask=None)`` -- but backed
by the real ``radiomics`` package when it (and SimpleITK) are installed.

Honesty contract:
- Nothing is imported at module load; ``radiomics``/``SimpleITK`` are
  imported lazily inside :func:`extract_features_full`.
- If the backend is absent, :class:`BackendUnavailable` is raised.
  Feature values are never fabricated or substituted with lite results.
- When present, a default-settings
  ``radiomics.featureextractor.RadiomicsFeatureExtractor`` is run via
  ``execute(image, mask)`` on SimpleITK images converted from the inputs,
  and its output is normalised to a plain ``dict[str, float]``
  (non-numeric and non-finite entries, e.g. diagnostics strings, skipped).
"""

from __future__ import annotations

import importlib.util
import math
from typing import Any, Mapping

import numpy as np

__all__ = [
    "BackendUnavailable",
    "RadiomicsBackendUnavailable",
    "available",
    "compare_features",
    "extract_features_full",
]


class BackendUnavailable(RuntimeError):
    """Raised when the PyRadiomics (or SimpleITK) backend is not available."""


# Alias for callers that prefer the longer, backend-specific name.
RadiomicsBackendUnavailable = BackendUnavailable


def _spec_available(name: str) -> bool:
    """True iff ``importlib.util.find_spec(name)`` finds a spec.

    Called through the ``importlib.util`` module attribute (not a
    ``from ... import find_spec`` binding captured at import time) so
    tests can monkeypatch ``importlib.util.find_spec`` to simulate an
    absent/present backend deterministically.
    """
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ModuleNotFoundError, ValueError, AttributeError):
        return False


def available() -> bool:
    """Return True iff the ``radiomics`` package is discoverable.

    Uses :func:`importlib.util.find_spec` only -- no import is performed,
    so merely importing this module never requires PyRadiomics.
    """
    return _spec_available("radiomics")


def _to_sitk_image(sitk: Any, array: np.ndarray) -> Any:
    """Convert a numpy array to a SimpleITK image when possible."""
    get_image = getattr(sitk, "GetImageFromArray", None)
    if callable(get_image):
        return get_image(array)
    return array


def _normalize(raw: Any) -> dict[str, float]:
    """Normalise a PyRadiomics result mapping to plain floats.

    Non-numeric values (diagnostics strings etc.), booleans, and
    non-finite floats are skipped. Keys are coerced to ``str``.
    """
    out: dict[str, float] = {}
    if raw is None:
        return out
    try:
        items = raw.items()
    except AttributeError:
        return out
    for key, value in items:
        if isinstance(value, bool):
            continue
        try:
            fval = float(value)  # handles int/float/numpy scalars
        except (TypeError, ValueError, OverflowError):
            continue
        if not math.isfinite(fval):
            continue
        out[str(key)] = fval
    return out


def extract_features_full(image: Any, mask: Any = None) -> dict[str, float]:
    """Extract PyRadiomics features from ``image``/``mask`` arrays.

    Mirrors ``radiomics_lite.extract_features(image, mask=None)`` in call
    shape, but returns the full PyRadiomics feature names/values as a
    plain ``dict[str, float]``.

    Raises:
        BackendUnavailable: if ``radiomics`` is not installed, if
            SimpleITK is not installed (``"simpleitk missing: ..."``),
            or if the lazy imports fail. Never returns fabricated values.
        ValueError: if the image is not 2D/3D, is empty, or the mask
            shape does not match the image shape.
    """
    # Backend checks first: absence must surface as BackendUnavailable
    # regardless of input validity, and never as fabricated features.
    if not available():
        raise BackendUnavailable(
            "pyradiomics backend unavailable: 'radiomics' not found "
            "(install pyradiomics, e.g. `pip install pyradiomics`); "
            "refusing to fabricate features"
        )
    if not _spec_available("SimpleITK"):
        raise BackendUnavailable(
            "simpleitk missing: 'SimpleITK' not found "
            "(install SimpleITK, e.g. `pip install SimpleITK`); "
            "cannot convert arrays for PyRadiomics"
        )

    # Lazy imports, only after find_spec says the packages exist.
    try:
        import SimpleITK as sitk
    except ImportError as exc:
        raise BackendUnavailable(
            "simpleitk missing: failed to import SimpleITK "
            f"({exc}); cannot convert arrays for PyRadiomics"
        ) from exc
    try:
        from radiomics.featureextractor import RadiomicsFeatureExtractor
    except ImportError as exc:
        raise BackendUnavailable(
            "pyradiomics backend unavailable: failed to import "
            f"radiomics.featureextractor ({exc})"
        ) from exc

    image_arr = np.asarray(image)
    if image_arr.ndim not in (2, 3):
        raise ValueError(f"image must be 2D or 3D, got ndim={image_arr.ndim}")
    if image_arr.size == 0:
        raise ValueError("image is empty")

    if mask is None:
        mask_arr: np.ndarray = np.ones(image_arr.shape, dtype=np.uint8)
    else:
        mask_arr = np.asarray(mask)
        if mask_arr.shape != image_arr.shape:
            raise ValueError(
                f"mask shape {mask_arr.shape} != image shape {image_arr.shape}"
            )
        if mask_arr.dtype == bool:
            mask_arr = mask_arr.astype(np.uint8)

    extractor = RadiomicsFeatureExtractor()  # default settings
    raw = extractor.execute(
        _to_sitk_image(sitk, image_arr),
        _to_sitk_image(sitk, mask_arr),
    )
    return _normalize(raw)


# Drop-in alias matching radiomics_lite.extract_features' name.
extract_features = extract_features_full


def compare_features(
    a: Mapping[str, Any], b: Mapping[str, Any]
) -> dict[str, float]:
    """Per-key relative differences between two feature dicts.

    For keys present in *both* dicts (with numeric, non-bool values)::

        rel_diff = abs(float(a[k]) - float(b[k])) / abs(float(b[k]))

    i.e. ``b`` is the reference. Fallbacks for a zero reference:
    if ``b[k] == 0`` and ``a[k] != 0`` the denominator is ``abs(a[k])``
    (giving ``1.0``); if both are zero the diff is ``0.0``.

    Keys present in only one dict, and non-numeric/non-finite entries,
    are omitted -- callers wanting coverage can diff ``a.keys() ^ b.keys()``
    themselves. Intended for lite-vs-full spot checks on shared keys.
    """
    out: dict[str, float] = {}
    for key, aval in a.items():
        if key not in b:
            continue
        if isinstance(aval, bool) or isinstance(b[key], bool):
            continue
        try:
            fa = float(aval)
            fb = float(b[key])
        except (TypeError, ValueError, OverflowError):
            continue
        if not (math.isfinite(fa) and math.isfinite(fb)):
            continue
        diff = abs(fa - fb)
        if fb != 0.0:
            out[str(key)] = diff / abs(fb)
        elif fa != 0.0:
            out[str(key)] = diff / abs(fa)  # == 1.0
        else:
            out[str(key)] = 0.0
    return out
