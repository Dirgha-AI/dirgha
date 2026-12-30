"""Clean-room radiomics-lite: shape + first-order + texture features (numpy).

Replicates the *feature contract* of radiomics extraction (cf. PyRadiomics,
BSD-3-Clause) with a small honest subset implemented from scratch:
shape features, first-order intensity statistics, and a distance-1
horizontal GLCM-lite (contrast, homogeneity, energy).
Not a PyRadiomics replacement — no gray-level discretization standards,
no IBSI compliance claim. Plug-compatible backend swap point.
"""

from __future__ import annotations

from typing import Any

import numpy as np


def _as_array(image: Any) -> np.ndarray:
    arr = np.asarray(image, dtype=float)
    if arr.ndim not in (2, 3):
        raise ValueError(f"image must be 2D or 3D, got ndim={arr.ndim}")
    if arr.size == 0:
        raise ValueError("image is empty")
    return arr


def extract_features(image: Any, mask: Any = None) -> dict[str, float]:
    arr = _as_array(image)
    if mask is not None:
        m = np.asarray(mask)
        if m.shape != arr.shape:
            raise ValueError(f"mask shape {m.shape} != image shape {arr.shape}")
        values = arr[m.astype(bool)]
        voxel_count = int(values.size)
        if voxel_count == 0:
            raise ValueError("mask selects no voxels")
        coords = np.argwhere(m.astype(bool))
    else:
        values = arr.ravel()
        voxel_count = int(values.size)
        coords = None

    features: dict[str, float] = {"voxel_count": float(voxel_count)}
    if coords is not None:
        extents = coords.max(axis=0) - coords.min(axis=0) + 1
        for axis, extent in enumerate(extents):
            features[f"bbox_axis{axis}_size"] = float(extent)
    for axis, size in enumerate(arr.shape):
        features[f"shape_axis{axis}"] = float(size)

    features["mean"] = float(values.mean())
    features["std"] = float(values.std())
    features["min"] = float(values.min())
    features["max"] = float(values.max())
    for q in (10, 25, 50, 75, 90):
        features[f"p{q}"] = float(np.percentile(values, q))
    centered = values - values.mean()
    features["skewness"] = float((centered**3).mean() / (values.std() ** 3)) if values.std() > 0 else 0.0
    features["kurtosis_excess"] = (
        float((centered**4).mean() / (values.std() ** 4) - 3.0) if values.std() > 0 else 0.0
    )
    hist, _ = np.histogram(values, bins=16)
    probs = hist / hist.sum()
    features["entropy_bits"] = float(-(probs[probs > 0] * np.log2(probs[probs > 0])).sum())
    features["uniformity"] = float((probs**2).sum())

    # GLCM-lite: horizontal neighbor pairs on the quantized (16-level) image.
    lo, hi = float(values.min()), float(values.max())
    if hi > lo:
        q = np.clip(((arr - lo) / (hi - lo) * 15).astype(int), 0, 15)
        left, right = q[:, :-1].ravel(), q[:, 1:].ravel()
        if mask is not None:
            m2 = np.asarray(mask).astype(bool)
            keep = (m2[:, :-1] & m2[:, 1:]).ravel()
            left, right = left[keep], right[keep]
        if left.size:
            diff = (left - right).astype(float)
            features["glcm_contrast"] = float((diff**2).mean())
            features["glcm_homogeneity"] = float((1.0 / (1.0 + diff**2)).mean())
            same = float((left == right).mean())
            features["glcm_energy_proxy"] = same
    return features
