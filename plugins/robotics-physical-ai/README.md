# `robotics-physical-ai`

Optional MuJoCo simulation and evaluation sidecar for Dirgha. The package contains a plugin manifest and a Python sidecar; it does not connect to physical hardware.

## Requirements

- Python 3.10+
- MuJoCo and NumPy: `pip install mujoco numpy`
- The Dirgha native host for MCP simulation tools

## Evaluate a model

```bash
dirgha eval-robot
```

The sidecar runs seeded rollouts on the bundled reacher and arm models, reports failures and a success-rate confidence interval, and writes an HTML replay. See [robotics.md](../../docs/robotics.md) for the MCP tools and current limitations.

## Safety boundary

The manifest separates read-only actions, simulation actions, and hardware actions. Hardware actions remain in safety class S2 and require signed approval. These declarations are policy boundaries, not evidence that a physical-hardware adapter is shipped.
