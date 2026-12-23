"""Baseline program: Otsu-lite threshold segmentation of the phantom.

Loads phantom.npy from the task root (parents[1] of this file:
<task>/program_0/main.py -> <task>), averages the three channels, and
thresholds at the midpoint between min and max intensity.
"""
import json
from pathlib import Path

import numpy as np


def main() -> None:
    phantom_path = Path(__file__).resolve().parents[1] / "phantom.npy"
    phantom = np.load(phantom_path)
    image = phantom.mean(axis=2)
    threshold = (float(image.min()) + float(image.max())) / 2.0
    mask = (image > threshold).astype(int)
    print(json.dumps({"mask": mask.tolist()}))


if __name__ == "__main__":
    main()
