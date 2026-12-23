# `robotics-physical-ai`

Optional MuJoCo simulation and evaluation sidecar for Dirgha. The package contains a plugin manifest and a Python sidecar; it does not connect to physical hardware.

## Requirements

- Python 3.10+
- MuJoCo, NumPy, pyarrow and blake3: `pip install mujoco numpy pyarrow blake3`
- The Dirgha native host for MCP simulation tools

## Evaluate a model

```bash
dirgha eval-robot
```

The sidecar runs seeded rollouts on the bundled reacher and arm models, reports failures and a success-rate confidence interval, and writes an HTML replay. See [robotics.md](../../docs/robotics.md) for the MCP tools and current limitations.

## Replay a recorded episode

```bash
dirgha robot replay --dataset data/lerobot/dirgha-ai_so101-ribbon-cable-recoveries --episode 0 --json
```

`lerobot_replay.py` reads one episode of a LeRobot v2.x dataset, recomputes its BLAKE3 trace over the recorded state/action stream, compares that with the trace the dataset stores, and replays the recorded actions in MuJoCo. It needs `mujoco`, `blake3`, `pyarrow` and `numpy` (`pip install mujoco blake3 pyarrow numpy`). See [robotics.md](../../docs/robotics.md) for the trace definition, the replay semantics and the exit codes.

## Safety boundary

The manifest separates read-only actions, simulation actions, and hardware actions. Hardware actions remain in safety class S2 and require signed approval. These declarations are policy boundaries, not evidence that a physical-hardware adapter is shipped.
