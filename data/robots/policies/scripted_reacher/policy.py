"""Conformance policy `scripted_reacher`: analytic two-link inverse kinematics.

The baseline that must pass `reach_v1`. It solves the two-link geometry of the
bundled `dirgha_2dof_reacher` for the observation's `target_pos` and commands
that joint position; the sidecar's PD servo turns the command into torques.
"""

import math

import numpy as np

LINK1_M = 0.4
LINK2_M = 0.35


def solve_ik(x, y):
    radius_sq = x * x + y * y
    cos_q2 = max(-1.0, min(1.0, (radius_sq - LINK1_M * LINK1_M - LINK2_M * LINK2_M) / (2.0 * LINK1_M * LINK2_M)))
    q2 = math.acos(cos_q2)
    q1 = math.atan2(y, x) - math.atan2(LINK2_M * math.sin(q2), LINK1_M + LINK2_M * cos_q2)
    return q1, q2


def act(observation):
    target = observation["target_pos"]
    q1, q2 = solve_ik(float(target[0]), float(target[1]))
    return np.array([[q1, q2]], dtype=np.float64)
