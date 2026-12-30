"""Conformance policy `hold`: the zero command.

Passes the trivial task (the arm already sits on the target) and must fail
`reach_v1` with `TARGET_MISSED`; if it ever passes the reach task the
evaluation is not measuring the policy.
"""

import numpy as np


def act(observation):
    dof = len(observation["qpos"])
    return np.zeros((1, dof), dtype=np.float64)
