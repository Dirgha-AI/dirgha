"""Radiomics-lite: hand-verifiable features on synthetic arrays."""

from __future__ import annotations

import math

import numpy as np
import pytest

from dirgha_science.labs.radiomics_lite import extract_features


def test_constant_image_features() -> None:
    feats = extract_features(np.full((4, 4), 7.0))
    assert feats["mean"] == 7.0
    assert feats["std"] == 0.0
    assert feats["skewness"] == 0.0
    assert feats["voxel_count"] == 16.0
    assert feats["entropy_bits"] == 0.0


def test_known_values_2x2() -> None:
    feats = extract_features([[1.0, 2.0], [3.0, 4.0]])
    assert feats["mean"] == 2.5
    assert feats["min"] == 1.0 and feats["max"] == 4.0
    assert feats["p50"] == 2.5
    # population std of [1,2,3,4] = sqrt(1.25)
    assert feats["std"] == pytest.approx(math.sqrt(1.25))
    assert feats["shape_axis0"] == 2.0


def test_mask_restricts_and_shape_bbox() -> None:
    image = np.zeros((3, 3))
    mask = np.zeros((3, 3), dtype=int)
    mask[1, 1] = 1
    mask[1, 2] = 1
    image[1, 1] = 10.0
    image[1, 2] = 20.0
    feats = extract_features(image, mask)
    assert feats["voxel_count"] == 2.0
    assert feats["mean"] == 15.0
    assert feats["bbox_axis0_size"] == 1.0
    assert feats["bbox_axis1_size"] == 2.0


def test_rejects_bad_inputs() -> None:
    with pytest.raises(ValueError):
        extract_features([])
    with pytest.raises(ValueError):
        extract_features(np.zeros((2, 2)), mask=np.zeros((3, 3)))
    with pytest.raises(ValueError):
        extract_features(np.zeros((2, 2)), mask=np.zeros((2, 2)))
    with pytest.raises(ValueError):
        extract_features([1.0, 2.0, 3.0])  # 1D not supported
