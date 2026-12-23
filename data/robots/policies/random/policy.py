"""Conformance policy `random`: deterministic noise that never reaches the target.

The sample is seeded by (seed, episode, step) from the observation, so a run is
reproducible. The amplitude is small enough that the velocity limit holds and
the failure mode is `TARGET_MISSED`, not `JOINT_VELOCITY_EXCEEDED`.
"""

import numpy as np


def act(observation):
    rng = np.random.default_rng([int(observation["seed"]), int(observation["episode"]), int(observation["step"])])
    dof = len(observation["qpos"])
    return rng.uniform(-0.5, 0.5, size=(1, dof))
