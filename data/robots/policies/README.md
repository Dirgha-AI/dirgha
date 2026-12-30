# Robot policies

A policy is a directory under `data/robots/policies/<id>/` holding:

- `policy.py` — a Python module defining `act(observation) -> [horizon, dof]`; and
- `policy.json` — the contract `dirgha_policy_load` returns: observation keys and
  shapes, action kind/shape/range, `chunk_horizon`, `control_hz`, `normalisation`
  and `dof`.

The sidecar (`plugins/robotics-physical-ai/mujoco_eval_sidecar.py`) refuses a policy
module that resolves outside the workspace, and the module's SHA-256 is prefixed to the
evaluation trace material so `repro_hash` commits to the policy code that ran.

A `lerobot` backend is optional: without LeRobot installed, loading such a policy fails
with `policy_backend_missing` instead of producing a score.

## Conformance pack

| policy | task | verdict | failure mode |
|---|---|---|---|
| `hold` | `trivial_v1` | PASS | `NONE` |
| `hold` | `reach_v1` | FAIL | `TARGET_MISSED` |
| `scripted_reacher` | `reach_v1` | PASS | `NONE` |
| `random` | `reach_v1` | FAIL | `TARGET_MISSED` |
| `overspeed` | `reach_v1` | FAIL | `JOINT_VELOCITY_EXCEEDED` |

Run it with `mujoco_eval_sidecar.py --mode policy-conformance`, or `pytest -k policy`.
