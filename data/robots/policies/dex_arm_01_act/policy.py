"""DEX ARM 01 ACT policy entry.

The contract in policy.json selects the optional LeRobot backend, which loads
the ACT checkpoint from checkpoints/act (salik/dex-arm-01-act: 27-DoF state and
action, 7 environment features, 100-step chunks at 30 Hz). This module holds no
policy code; it exists so the policy directory resolves like every other
workspace policy and its SHA-256 commits the contract's identity.
"""
