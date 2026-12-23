"""Conformance policy `overspeed`: asks for a target the arm cannot reach.

The command sits far outside the joint range so the PD servo saturates and the
joints pass the velocity limit; the verdict must name `JOINT_VELOCITY_EXCEEDED`.
"""

import numpy as np


def act(observation):
    dof = len(observation["qpos"])
    return np.full((1, dof), 10.0, dtype=np.float64)
