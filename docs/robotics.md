# Robotics and physical AI

> **Experimental:** excluded from the supported scope.

Dirgha runs robot work through the same harness and gate as code. Today that means simulation in MuJoCo. Real-robot adapters are on the roadmap.

## Requirements

- The Rust kernel (`npm run build:native`).
- Python 3.10+ with MuJoCo: `pip install mujoco numpy`.
- No GPU needed. On Linux without a display, set `MUJOCO_GL=osmesa`.

## Evaluate a policy

```bash
dirgha eval-robot
```

The sidecar (`plugins/robotics-physical-ai/mujoco_eval_sidecar.py`) runs seeded rollouts on the bundled models (`dirgha_2dof_reacher`, `so101_6dof_arm`, `dex_arm_01_tendon`), reports the success rate with a confidence interval, classifies each failure, and writes an HTML replay. If the sidecar can't be found, the command returns `sidecar_not_found` instead of a score.

## Replay a recorded episode

`dirgha robot replay` takes one episode of a LeRobot v2.x dataset, recomputes its BLAKE3 trace over the recorded state/action stream, compares it with the trace the dataset stores, and replays the recorded actions in MuJoCo through the same PD servo the evaluation suite uses.

```bash
dirgha robot replay --dataset data/lerobot/dirgha-ai_so101-ribbon-cable-recoveries --episode 0 --json
```

Flags: `--dataset <path>` or `--task <id>` (one is required), `--episode <n>` (task default, else 0), `--robot <builtin model id>` (default `so101_6dof_arm`), `--mjcf-path <file>`, `--model-path <dir>` (a licensed model bundle, below), `--tasks-dir <dir>`, `--python <bin>` (an interpreter with `mujoco`, `blake3`, `pyarrow` and `numpy`; otherwise `$DIRGHA_ROBOT_PYTHON`, then `.venv/bin/python3`, then `python3`), `--json`.

The report carries `trace.recorded_hash`, `trace.stored_hash`, `trace.stored_source`, `trace.first_mismatch_frame`, `replay.version`, `replay.model`, `replay.frames_replayed`, `replay.max_abs_state_error`, `replay.state_match`, `replay.deterministic`, and the top-level `trace_match`.

### Trace definition

```
frame_bytes(i) = float32le(observation.state[i]) || float32le(action[i])
trace(i)        = BLAKE3(frame_bytes(0) || ... || frame_bytes(i))
episode trace   = trace(last frame)
```

A dataset stores the rolling digest per frame in an `episode_trace_blake3` column, and a final digest in `meta/episodes.jsonl` is accepted instead. Because the digest is rolling, a changed byte in the state or action stream is localised to the first frame that differs instead of only failing at the end.

### Replay semantics

Frame 0 seeds the simulation from the recorded joint positions with zero velocity. Every later frame is the simulation state after applying the previous frame's action for `1 / (fps · timestep)` physics steps through a PD position servo (`kp = 6.0`, `kd = 2.2`, clipped to the model's `ctrlrange`). The last recorded action has no successor state, so `frames_replayed` is one less than the episode length. `state_match` requires the largest joint error to stay at or below 1e-4 rad.

Exit codes: 0 trace and replay both reproduce the recording · 1 trace mismatch or replay drift (including a task whose expected trace the dataset no longer produces) · 2 usage or malformed dataset or task spec · 3 no stored trace to compare against (indeterminate) · 4 replay unavailable, with a named reason (`python_not_found`, `python_dependencies_missing`, `mujoco_unavailable`, `model_invalid`, `model_not_found`, `model_licence_missing`, `model_provenance_missing`, `model_provenance_invalid`, `sidecar_not_found`). The verb never reports success with the replay skipped.

### Named tasks

A replay can be named instead of spelled out. `data/robots/tasks/<id>.json` fixes the dataset, the episode, the model and the trace the recording must reproduce:

```json
{
  "schema": "dirgha.robot_task/v1",
  "id": "ribbon_cable_recovery",
  "description": "Replay the recorded SO-101 ribbon-cable recovery …",
  "dataset": "data/lerobot/dirgha-ai_so101-ribbon-cable-recoveries",
  "episode": 0,
  "robot": { "model": "so101_6dof_arm", "model_path": null },
  "expected_trace": { "algorithm": "blake3", "frames": 140, "hash": "0f75bb6b…20ece" },
  "acceptance": { "trace_match": true, "state_match": true, "max_abs_state_error_max": 0.0001 }
}
```

```bash
dirgha robot replay --task ribbon_cable_recovery --json
```

Both `ribbon_cable_recovery` and `ribbon_cable_recovery_model_bundle` replay to the same golden trace: the second one loads its model from the bundle below, so the bundle path is a second source for one model, not a second model. Unknown keys in a spec are an error (`task_spec_invalid`) rather than an ignored field, and a spec whose pinned hash the dataset no longer produces exits 1 with `task.trace_matches_expected: false`. An unknown id is `task_not_found` and lists what is available.

### Model bundles and the licence check

`--model-path <dir>` takes a model from `data/robots/models/<name>/`, which must hold:

| File | Missing it |
|---|---|
| the model (`.xml`/`.mjcf`) | `model_bundle_incomplete` |
| `LICENSE` (non-empty) | `model_licence_missing` |
| `provenance.json` — licence id, source, import date, SHA-256 per file | `model_provenance_missing` |

A file whose SHA-256 no longer matches its record is `model_provenance_invalid`, so editing a model in place cannot pass as the model that was licensed. A bundle is imported with:

```bash
dirgha robot model import --from <dir> --name <name> --licence Apache-2.0 --source <url>
dirgha robot model list --json
```

The import refuses a source without licence text (`model_licence_missing`) or without a provenance record or `--licence`/`--source` (`model_provenance_missing`), and writes the hashes itself. `--force` replaces an existing bundle; without it, `model_exists` refuses. The same rules guard the MCP verbs `dirgha_sim_reset` and `dirgha_sim_step`, which accept `task` and `model_path` and resolve them before the sidecar starts, with `model_path_not_allowed` when the path escapes `data/robots/models/`.

The episode shipped in `data/lerobot/` is synthetic. It is generated by `plugins/robotics-physical-ai/scripts/make_lerobot_episode.py` from the bundled `so101_6dof_arm` model because the repository holds no physical recording. Replaying that episode is exact by construction (`max_abs_state_error: 0.0`), which is evidence that the trace and replay pipeline round-trips, not evidence that a policy or a physical arm behaves.

## Per-step gate and signed episode receipt

`dirgha_robot_episode_gate` (MCP) evaluates every step's action against the loaded
policy contract (`dirgha_policy_load`) and classifies it:

- `allow` — a finite action of the contract's `dof` inside `action.min`..`action.max`;
- `hold` — a zero action, meaning hold position (`zero_action`);
- `refuse` — a contract violation with a named reason (`action_dof_mismatch`,
  `action_non_finite`, or `action_out_of_range`).

The verdicts are recorded per step in a `dirgha.robot_episode/v1` receipt that
commits to the policy and contract SHA-256 (from R-03), the action stream, and the
verdict summary. The receipt is signed with the shared SAT dossier Ed25519 key
(`sat_dossier_ed25519.key` in the external SAT dossier key directory) and written
to `data/episodes/<episode_id>.json`.

Verify a receipt offline:

```bash
dirgha robot verify-receipt data/robots/receipts/robot_episode_v1.fixture.json
```

The verb needs no network. It recomputes the canonical SHA-256 digest over a
length-prefixed byte stream (never re-parsed JSON), re-runs every per-step verdict
against the embedded contract, checks the verdict summary, and verifies the Ed25519
signature with the embedded key. `--public-key <path>` pins a trusted public key
file instead; a key path inside the workspace or repo is refused as
`trusted_key_inside_workspace`. Failures are named — `digest_mismatch` for a
changed action byte, `signature_invalid`, `summary_mismatch`, `step_verdict_invalid`,
`schema_unsupported`, `trusted_key_mismatch` — and exit 1; malformed receipts or
usage errors exit 2.

## Drive a simulation from an agent

Over MCP (`dirgha-native-host --mcp`):

| Tool | Use |
|---|---|
| `dirgha_sim_reset` | Load a model and reset it |
| `dirgha_sim_step` | Apply an action for one or more steps |
| `dirgha_sim_observe` | Read the current state |
| `dirgha_gate_check` | Ask the gate whether a proposed robot action is allowed |
| `dirgha_policy_load` | Load a workspace policy and return its contract and SHA-256 |
| `dirgha_policy_infer` | Run the loaded policy's `act(observation)` in the sidecar |
| `dirgha_eval_run` | Run an evaluation (optionally driven by a policy) |
| `dirgha_replay_create` | Write an HTML replay |
| `dirgha_acceptance_run` | Run the acceptance scenarios |

Physical actions use safety class `S2HardwareOrCritical` and need a signed approval; see [safety.md](safety.md).

## Policies and the conformance pack

A policy is a directory under `data/robots/policies/<id>/` holding a `policy.py` that defines
`act(observation) -> [horizon, dof]` and a `policy.json` contract: observation keys and shapes,
action kind/shape/range, `chunk_horizon` (1 to 128), `control_hz`, `normalisation` and `dof`
(1 to 32). The contract is the source of the `dirgha_policy_load` response — no model call is
involved. A module that resolves outside the workspace is refused with
`policy_module_outside_workspace`.

`data/robots/policies/dex_arm_01_act/` holds the DEX ARM 01 ACT contract: 27-DoF joint positions, `observation.state` `[27]`, `observation.environment_state` `[7]`, 100-step chunks at 30 Hz, backend `lerobot`, checkpoint `checkpoints/act` (weights not vendored, so `checkpoint_present` is false until a checkpoint is placed there). The LeRobot adapter calls `predict_action_chunk` when present and otherwise loops `select_action` for `chunk_horizon` steps, returning the full `[horizon, dof]` chunk.

`dirgha_policy_infer` runs `act` in the sidecar and validates the returned action chunk against
the contract. During an evaluation the trace material opens with `policy_sha256=<hash>`, so
`repro_hash` commits to the exact policy code that produced the trace. The sidecar takes
`--policy-module <id-or-path>` for the same purpose on the CLI.

The conformance pack pairs a baseline that must pass with policies that must fail for a named
reason (`--mode policy-conformance`, or `pytest -k policy`):

| policy | task | verdict | failure mode |
|---|---|---|---|
| `hold` | `trivial_v1` | PASS | `NONE` |
| `hold` | `reach_v1` | FAIL | `TARGET_MISSED` |
| `scripted_reacher` | `reach_v1` | PASS | `NONE` |
| `random` | `reach_v1` | FAIL | `TARGET_MISSED` |
| `overspeed` | `reach_v1` | FAIL | `JOINT_VELOCITY_EXCEEDED` |

A contract with `"backend": "lerobot"` loads a checkpoint through LeRobot's own API only when
LeRobot is installed; otherwise it fails with `policy_backend_missing` and reports no action
and no score. LeRobot is not vendored.

## Demo tools

These show the interface for future integrations. They do not call real models, vendors or services, and each response includes `"simulated": true`:

- `physical_ai_vla_infer`: placeholder robot policies, no model is called.
- `hf_lerobot_dataset_sync`: writes a local dataset layout; nothing is uploaded.
- `hardware_cad_pcb_generate`: placeholder CAD and PCB files.
- `hardware_vendor_quote_order`: placeholder quote; no order is placed (`DEMO_QUOTE_ONLY_NOT_ORDERED`).
- `robotics_skill_invoke`: fixed example outputs.

The acceptance scenarios named `NOMINAL_SEED_VARIATION` vary the start-pose seed and are reported as a separate `seed_variation` signal. They never change the gate verdict: only `CRITICAL` and `NON_CRITICAL` scenarios gate. Each scenario records the perturbations the sidecar measured back off the compiled model (`applied_perturbations`), and the run refuses to emit a dossier when a scenario's label, description and applied perturbation disagree.

## Check a ROS 2 export and a policy contract

```bash
dirgha robotics ros2-check --package <dir> [--expect-dof 27] [--json]
dirgha robotics policy-check --policy dex_arm_01_act [--expect-dof 27] [--expect-horizon 100] [--json]
```

`ros2-check` reads `package.xml`, `CMakeLists.txt`, the URDF, the SRDF, the controller YAML and the `joint_limits` YAML. It checks package metadata and the `ament_` build tool dependency, `project()` and `ament_package()`, finite joint limits with `lower < upper` and positive effort and velocity, duplicate joints, links and mimic targets, SRDF references against the URDF, controller joints, and enabled `joint_limits` bounds with no disabled velocity or effort limit. A missing URDF, SRDF, controller YAML or `joint_limits` block is a finding, never a pass.

`policy-check` validates a `dirgha.robot_policy/v1` contract without importing a backend: `dof`, `chunk_horizon` up to 128, observation keys and shapes, action kind/shape/bounds, `control_hz`, `normalisation`, the checkpoint path inside the policy directory, and the SHA-256 of `policy.py` and `policy.json`. `--expect-dof` and `--expect-horizon` report `policy.dof_mismatch` or `policy.horizon_mismatch`; a path outside the workspace is `policy_module_outside_workspace`.

Exit codes for both: 0 every check passed · 1 a check failed · 2 usage or unreadable input.

## Roadmap

- Adapters for real robot policies (LeRobot, openpi) behind the same gate.
- Physical action classes in the Lokahi rules format, so a team's written limits apply to robots the same way they apply to code.
