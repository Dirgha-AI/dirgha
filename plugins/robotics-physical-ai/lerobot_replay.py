#!/usr/bin/env python3
"""Deterministic replay of a LeRobot v2.x episode against its BLAKE3 trace.

`dirgha robot replay` shells out to this module. It does three things and
reports each one separately, so a caller can tell a broken dataset from a
broken replay:

1. Read one episode from a LeRobot v2.x dataset, using the dataset's own
   `meta/info.json` for the feature schema and the file-path templates.
2. Recompute the episode's BLAKE3 trace over the recorded
   `observation.state` / `action` stream and compare it with the trace stored
   in the dataset.
3. Replay the recorded actions open-loop in MuJoCo through a PD position servo
   and compare the simulated joint stream with the recorded one.

A replay can also be named: `--task <id>` reads `data/robots/tasks/<id>.json`
(see `robot_task.py`), which fixes the dataset, episode, model and the trace the
recording must reproduce. `--model-path <dir>` takes the model from a licensed
bundle under `data/robots/models/` — one whose `LICENSE` and `provenance.json`
are both on record, refused with `model_licence_missing` otherwise.

Trace definition (canonical; also in `docs/robotics.md`):

    frame_bytes(i) = float32le(observation.state[i]) || float32le(action[i])
    trace(i)        = BLAKE3(frame_bytes(0) || ... || frame_bytes(i))
    episode trace   = trace(last frame)

The dataset is expected to store the rolling chain per frame in an
`episode_trace_blake3` column; only the last value is the episode trace, the
earlier ones localise the first frame whose recorded bytes changed. A final
digest in `meta/episodes.jsonl` (`trace_blake3`) is accepted as a fallback.

Exit codes: 0 trace and replay both reproduce the recording · 1 the recording
or the replay does not reproduce (trace mismatch, or the simulated state drifts
past the tolerance) · 2 usage error or malformed dataset · 3 no stored trace to
compare against (indeterminate, an honest answer rather than a pass) · 4 replay
unavailable (missing dependency, MuJoCo, or model — including a model bundle
without a licence or a provenance record).
"""

from __future__ import annotations

import argparse
import importlib
import importlib.util
import json
import math
import struct
import sys
from pathlib import Path

PLUGIN_DIR = Path(__file__).resolve().parent
REPO_ROOT = PLUGIN_DIR.parents[1]
SIDECAR_PATH = PLUGIN_DIR / "mujoco_eval_sidecar.py"

if str(PLUGIN_DIR) not in sys.path:
    sys.path.insert(0, str(PLUGIN_DIR))

import robot_task  # noqa: E402  (path first: this module is also loaded by file path)

DEFAULT_ROBOT = "so101_6dof_arm"
DEFAULT_FPS = 50.0
DEFAULT_KP = 6.0
DEFAULT_KD = 2.2
DEFAULT_CHUNK_SIZE = 1000
STATE_MATCH_TOLERANCE_RAD = 1e-4

EXIT_OK = 0
EXIT_MISMATCH = 1
EXIT_USAGE = 2
EXIT_INDETERMINATE = 3
EXIT_UNAVAILABLE = 4

REASON_EXIT_CODES = {
    "dataset_not_found": EXIT_USAGE,
    "dataset_info_invalid": EXIT_USAGE,
    "dataset_version_unsupported": EXIT_USAGE,
    "episode_not_found": EXIT_USAGE,
    "episode_parquet_invalid": EXIT_USAGE,
    "episode_schema_invalid": EXIT_USAGE,
    "episode_too_short": EXIT_USAGE,
    "model_dimension_mismatch": EXIT_USAGE,
    "task_not_found": EXIT_USAGE,
    "task_spec_invalid": EXIT_USAGE,
    "no_stored_trace": EXIT_INDETERMINATE,
    "numpy_unavailable": EXIT_UNAVAILABLE,
    "pyarrow_unavailable": EXIT_UNAVAILABLE,
    "blake3_unavailable": EXIT_UNAVAILABLE,
    "mujoco_unavailable": EXIT_UNAVAILABLE,
    "model_invalid": EXIT_UNAVAILABLE,
    "model_not_found": EXIT_UNAVAILABLE,
    "model_licence_missing": EXIT_UNAVAILABLE,
    "model_provenance_missing": EXIT_UNAVAILABLE,
    "model_provenance_invalid": EXIT_UNAVAILABLE,
    "model_bundle_incomplete": EXIT_UNAVAILABLE,
    "replay_diverged": EXIT_UNAVAILABLE,
}

TRACE_COLUMNS = ("episode_trace_blake3", "trace_blake3")
TRACE_ENCODING = (
    "frame = float32le(observation.state || action); rolling digest over frames 0..i"
)


class ReplayError(Exception):
    """A named failure: `reason` is a stable machine token, `detail` is for humans."""

    def __init__(self, reason: str, detail: str = "") -> None:
        super().__init__(detail or reason)
        self.reason = reason
        self.detail = detail or reason

    @property
    def exit_code(self) -> int:
        return REASON_EXIT_CODES.get(self.reason, EXIT_USAGE)


def _require(module_name: str, reason: str, hint: str):
    try:
        return importlib.import_module(module_name)
    except Exception as exc:  # ImportError, or OSError from a missing shared object
        raise ReplayError(reason, f"{hint} ({exc})") from exc


def load_dataset_info(dataset_dir: Path) -> dict:
    """Read `meta/info.json` and check it is a LeRobot v2.x dataset with state/action."""
    if not dataset_dir.is_dir():
        raise ReplayError("dataset_not_found", f"dataset directory not found: {dataset_dir}")
    info_path = dataset_dir / "meta" / "info.json"
    try:
        info = json.loads(info_path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise ReplayError("dataset_not_found", f"missing {info_path}") from exc
    except (OSError, ValueError) as exc:
        raise ReplayError("dataset_info_invalid", f"{info_path}: {exc}") from exc
    if not isinstance(info, dict):
        raise ReplayError("dataset_info_invalid", f"{info_path}: expected a JSON object")
    version = str(info.get("codebase_version", ""))
    if not version.startswith("v2."):
        raise ReplayError(
            "dataset_version_unsupported",
            f"codebase_version={version!r}; only LeRobot v2.x layouts are supported",
        )
    features = info.get("features")
    if not isinstance(features, dict):
        raise ReplayError("dataset_info_invalid", "meta/info.json has no features object")
    for key in ("observation.state", "action"):
        feature = features.get(key)
        if not isinstance(feature, dict) or not isinstance(feature.get("shape"), list):
            raise ReplayError(
                "episode_schema_invalid",
                f"features[{key!r}] must declare a shape in meta/info.json",
            )
    return info


def resolve_episode_path(dataset_dir: Path, info: dict, episode_index: int) -> Path:
    """Resolve the episode's parquet file from the dataset's own `data_path` template."""
    total = info.get("total_episodes")
    if isinstance(total, int) and episode_index >= total:
        raise ReplayError(
            "episode_not_found",
            f"episode {episode_index} is out of range; total_episodes={total}",
        )
    template = info.get("data_path")
    if not isinstance(template, str) or "{" not in template:
        raise ReplayError("dataset_info_invalid", "meta/info.json has no data_path template")
    chunk_size = info.get("chunks_size", DEFAULT_CHUNK_SIZE)
    if not isinstance(chunk_size, int) or chunk_size < 1:
        chunk_size = DEFAULT_CHUNK_SIZE
    try:
        relative = template.format(
            episode_chunk=episode_index // chunk_size,
            episode_index=episode_index,
            episode=episode_index,
        )
    except (KeyError, IndexError, ValueError) as exc:
        raise ReplayError("dataset_info_invalid", f"data_path template {template!r}: {exc}") from exc
    path = dataset_dir / relative
    if not path.is_file():
        raise ReplayError("episode_not_found", f"no episode file at {relative}")
    return path


def _column_matrix(table, name: str, features: dict, np, pyarrow):
    if name not in table.column_names:
        raise ReplayError("episode_schema_invalid", f"episode parquet has no {name!r} column")
    try:
        matrix = np.asarray(table.column(name).to_pylist(), dtype=np.float32)
    except (TypeError, ValueError) as exc:
        raise ReplayError("episode_schema_invalid", f"column {name!r} is not numeric ({exc})") from exc
    declared = features.get(name, {}).get("shape")
    expected = declared[0] if isinstance(declared, list) and declared else None
    if matrix.ndim != 2 or (isinstance(expected, int) and matrix.shape[1] != expected):
        raise ReplayError(
            "episode_schema_invalid",
            f"column {name!r} has shape {matrix.shape}; meta/info.json declares {declared}",
        )
    return matrix


def _normalise_trace(value: str) -> str:
    return value.strip().lower().removeprefix("blake3:").strip()


def _stored_trace(table, dataset_dir: Path, episode_index: int):
    """Return `(chain_or_None, source)` for the trace the dataset claims to have."""
    for column in TRACE_COLUMNS:
        if column in table.column_names:
            values = [
                _normalise_trace(value)
                for value in table.column(column).to_pylist()
                if isinstance(value, str) and value.strip()
            ]
            if values:
                return values, f"parquet_column:{column}"
    episodes_path = dataset_dir / "meta" / "episodes.jsonl"
    if episodes_path.is_file():
        try:
            lines = episodes_path.read_text(encoding="utf-8").splitlines()
        except OSError:
            lines = []
        for line in lines:
            line = line.strip()
            if not line:
                continue
            try:
                record = json.loads(line)
            except ValueError:
                continue
            if not isinstance(record, dict) or record.get("episode_index") != episode_index:
                continue
            for key in TRACE_COLUMNS:
                value = record.get(key)
                if isinstance(value, str) and value.strip():
                    return [_normalise_trace(value)], f"meta/episodes.jsonl:{key}"
    return None, None


class Episode:
    """One recorded episode: the state/action stream plus its stored trace."""

    def __init__(self, dataset_dir, info, path, states, actions, stored, source):
        self.dataset_dir = dataset_dir
        self.info = info
        self.path = path
        self.states = states
        self.actions = actions
        self.stored_trace = stored
        self.trace_source = source
        fps = info.get("fps", DEFAULT_FPS)
        self.fps = float(fps) if isinstance(fps, (int, float)) and fps > 0 else DEFAULT_FPS
        self.episode_index = None

    @property
    def frames(self) -> int:
        return int(self.states.shape[0])


def read_episode(dataset_dir: Path, episode_index: int) -> Episode:
    np = _require("numpy", "numpy_unavailable", "pip install numpy")
    info = load_dataset_info(dataset_dir)
    path = resolve_episode_path(dataset_dir, info, episode_index)
    pyarrow = _require("pyarrow", "pyarrow_unavailable", "pip install pyarrow")
    parquet = _require("pyarrow.parquet", "pyarrow_unavailable", "pip install pyarrow")
    try:
        table = parquet.read_table(str(path))
    except Exception as exc:
        raise ReplayError(
            "episode_parquet_invalid", f"{path.name} is not a readable parquet file ({exc})"
        ) from exc
    features = info["features"]
    states = _column_matrix(table, "observation.state", features, np, pyarrow)
    actions = _column_matrix(table, "action", features, np, pyarrow)
    if states.shape != actions.shape:
        raise ReplayError(
            "episode_schema_invalid",
            f"observation.state {states.shape} and action {actions.shape} disagree",
        )
    if states.shape[0] < 2:
        raise ReplayError(
            "episode_too_short", f"only {states.shape[0]} frame(s); replay needs at least 2"
        )
    if not np.all(np.isfinite(states)) or not np.all(np.isfinite(actions)):
        raise ReplayError("episode_schema_invalid", "observation.state/action hold non-finite values")
    stored, source = _stored_trace(table, dataset_dir, episode_index)
    episode = Episode(dataset_dir, info, path, states, actions, stored, source)
    episode.episode_index = episode_index
    return episode


def frame_bytes(state, action) -> bytes:
    """The canonical trace encoding for one frame: float32le(state) || float32le(action)."""
    values = [float(value) for value in state] + [float(value) for value in action]
    return struct.pack(f"<{len(values)}f", *values)


def trace_chain(states, actions) -> list:
    """Rolling BLAKE3 digest after each recorded frame; the last entry is the episode trace."""
    blake3 = _require("blake3", "blake3_unavailable", "pip install blake3")
    hasher = blake3.blake3()
    chain = []
    for state, action in zip(states, actions):
        hasher.update(frame_bytes(state, action))
        chain.append(hasher.copy().hexdigest())
    return chain


def _stream_hash(rows) -> str:
    blake3 = _require("blake3", "blake3_unavailable", "pip install blake3")
    hasher = blake3.blake3()
    for row in rows:
        hasher.update(frame_bytes(row, ()))
    return hasher.hexdigest()


def _load_sidecar():
    if not SIDECAR_PATH.is_file():
        raise ReplayError("model_invalid", f"MuJoCo sidecar not found: {SIDECAR_PATH}")
    spec = importlib.util.spec_from_file_location("dirgha_mujoco_eval_sidecar", SIDECAR_PATH)
    if spec is None or spec.loader is None:
        raise ReplayError("model_invalid", f"cannot load MuJoCo sidecar: {SIDECAR_PATH}")
    module = importlib.util.module_from_spec(spec)
    try:
        spec.loader.exec_module(module)
    except Exception as exc:
        raise ReplayError("mujoco_unavailable", f"{SIDECAR_PATH.name}: {exc}") from exc
    return module


def load_model(robot: str, mjcf_path: str = ""):
    mujoco = _require("mujoco", "mujoco_unavailable", "pip install mujoco")
    sidecar = _load_sidecar()
    try:
        model, resolved = sidecar.load_mujoco_model(robot or DEFAULT_ROBOT, mjcf_path or "")
    except Exception as exc:
        raise ReplayError("model_invalid", f"robot model {robot!r}: {exc}") from exc
    return mujoco, model, resolved


def rollout(model, states, actions, substeps: int, kp: float, kd: float):
    """Drive the recorded actions open-loop and return the simulated joint stream.

    Frame 0 is seeded from the recorded state (with zero velocity); every later
    frame is the simulation state after applying the previous frame's action for
    `substeps` physics steps with a PD position servo.
    """
    np = _require("numpy", "numpy_unavailable", "pip install numpy")
    mujoco = _require("mujoco", "mujoco_unavailable", "pip install mujoco")
    data = mujoco.MjData(model)
    mujoco.mj_resetData(model, data)
    data.qpos[:] = states[0]
    data.qvel[:] = 0.0
    mujoco.mj_forward(model, data)

    simulated = np.empty_like(states)
    simulated[0] = np.float32(data.qpos[:])
    low = np.asarray(model.actuator_ctrlrange[:, 0], dtype=np.float64)
    high = np.asarray(model.actuator_ctrlrange[:, 1], dtype=np.float64)
    for index in range(1, states.shape[0]):
        target = actions[index - 1].astype(np.float64)
        for _ in range(substeps):
            error = target - data.qpos[: model.nq]
            control = np.clip(kp * error - kd * data.qvel[: model.nv], low, high)
            data.ctrl[:] = control
            mujoco.mj_step(model, data)
        if not np.all(np.isfinite(data.qpos)) or not np.all(np.isfinite(data.qvel)):
            raise ReplayError("replay_diverged", f"non-finite simulation state at frame {index}")
        simulated[index] = np.float32(data.qpos[:])
    return simulated


def resolve_model_bundle(model_path: str, cwd: Path | None = None) -> dict:
    """Load a licensed model bundle, translating a refusal into a replay reason."""
    path = Path(model_path).expanduser()
    if not path.is_absolute() and cwd is not None:
        path = cwd / path
    try:
        return robot_task.load_model_bundle(path.resolve())
    except robot_task.SpecError as error:
        raise ReplayError(error.reason, error.detail) from error


def replay_dataset(
    dataset_dir: Path,
    episode_index: int = 0,
    robot: str = DEFAULT_ROBOT,
    mjcf_path: str = "",
    kp: float = DEFAULT_KP,
    kd: float = DEFAULT_KD,
    model_path: str = "",
    task: dict | None = None,
) -> dict:
    """Recompute the recorded trace, replay the episode in MuJoCo, and report both."""
    np = _require("numpy", "numpy_unavailable", "pip install numpy")
    bundle = resolve_model_bundle(model_path) if model_path else None
    if bundle is not None and not mjcf_path:
        mjcf_path = bundle["model_xml"]
    episode = read_episode(dataset_dir, episode_index)
    states, actions = episode.states, episode.actions

    recorded_chain = trace_chain(states, actions)
    recorded_hash = recorded_chain[-1]
    stored = episode.stored_trace
    if not stored:
        raise ReplayError(
            "no_stored_trace",
            f"no episode_trace_blake3 column and no meta/episodes.jsonl trace for episode "
            f"{episode_index}; recomputed hash is {recorded_hash}",
        )
    stored_hash = stored[-1]
    trace_match = stored_hash == recorded_hash
    first_mismatch = None
    for index, (expected, actual) in enumerate(zip(stored, recorded_chain)):
        if expected != actual:
            first_mismatch = index
            break
    if first_mismatch is None and len(stored) > len(recorded_chain):
        first_mismatch = len(recorded_chain)

    mujoco, model, resolved = load_model(robot, mjcf_path)
    if model.nq != states.shape[1] or model.nv != model.nq or model.nu != actions.shape[1]:
        raise ReplayError(
            "model_dimension_mismatch",
            f"{resolved} has nq={model.nq} nv={model.nv} nu={model.nu}; the episode records "
            f"{states.shape[1]} state and {actions.shape[1]} action values per frame",
        )
    timestep = float(model.opt.timestep)
    substeps = max(1, int(round(1.0 / (episode.fps * timestep))))
    simulated = rollout(model, states, actions, substeps, kp, kd)
    repeated = rollout(model, states, actions, substeps, kp, kd)
    deterministic = bool(np.array_equal(simulated, repeated))

    error = np.abs(simulated[1:].astype(np.float64) - states[1:].astype(np.float64))
    max_error = float(error.max()) if error.size else 0.0
    state_match = bool(max_error <= STATE_MATCH_TOLERANCE_RAD)

    task_block = None
    if task is not None:
        task_block = robot_task.describe_task(task)
        task_block["trace_matches_expected"] = recorded_hash == task["expected_trace_hash"]
        task_block["frames_match_expected"] = episode.frames == task["expected_trace_frames"]

    report = {
        "ok": True,
        "verb": "robot replay",
        "dataset": str(dataset_dir),
        "episode": episode_index,
        "frames": episode.frames,
        "fps": episode.fps,
        "task": task_block,
        "model_bundle": robot_task.describe_bundle(bundle) if bundle is not None else None,
        "trace": {
            "algorithm": "blake3",
            "encoding": TRACE_ENCODING,
            "recorded_hash": recorded_hash,
            "stored_hash": stored_hash,
            "stored_source": episode.trace_source,
            "first_mismatch_frame": first_mismatch,
        },
        "replay": {
            "engine": "mujoco",
            "version": str(mujoco.__version__),
            "model": resolved,
            "timestep": timestep,
            "substeps_per_frame": substeps,
            "servo": {"kp": kp, "kd": kd},
            "frames_replayed": episode.frames - 1,
            "unreplayed_action_frames": 1,
            "state_stream_hash": _stream_hash(simulated[1:]),
            "recorded_state_stream_hash": _stream_hash(states[1:]),
            "max_abs_state_error": max_error,
            "state_match": state_match,
            "tolerance_rad": STATE_MATCH_TOLERANCE_RAD,
            "deterministic": deterministic,
        },
        "trace_match": bool(trace_match),
    }
    return report


def report_exit_code(report: dict) -> int:
    replay = report["replay"]
    task = report.get("task") or {}
    task_reproduced = (
        task.get("trace_matches_expected") is not False
        and task.get("frames_match_expected") is not False
    )
    verified = (
        report["trace_match"] is True
        and replay["state_match"] is True
        and replay["deterministic"] is True
        and task_reproduced
    )
    return EXIT_OK if verified else EXIT_MISMATCH


def failure_payload(error: ReplayError, dataset: str, episode: int) -> dict:
    return {
        "ok": False,
        "verb": "robot replay",
        "dataset": dataset,
        "episode": episode,
        "reason": error.reason,
        "detail": error.detail,
        "trace_match": None,
    }


def main(argv=None) -> int:
    parser = argparse.ArgumentParser(
        prog="lerobot_replay",
        description="Recompute a LeRobot v2.x episode's BLAKE3 trace and replay it in MuJoCo.",
    )
    parser.add_argument("--dataset", default="", help="LeRobot v2.x dataset directory")
    parser.add_argument("--task", default="", help="named task id from data/robots/tasks")
    parser.add_argument("--tasks-dir", default="", help="directory of task specs")
    parser.add_argument("--repo-root", default="", help="repository root that task paths resolve against")
    parser.add_argument("--episode", type=int, default=None, help="episode index (task default, else 0)")
    parser.add_argument("--robot", default="", help="MuJoCo builtin model id")
    parser.add_argument("--mjcf-path", default="", help="MJCF file to load instead of a builtin")
    parser.add_argument("--model-path", default="", help="licensed model bundle directory")
    parser.add_argument("--kp", type=float, default=DEFAULT_KP, help="replay servo P gain")
    parser.add_argument("--kd", type=float, default=DEFAULT_KD, help="replay servo D gain")
    parser.add_argument("--json", action="store_true", help="accepted for symmetry; output is JSON")
    args = parser.parse_args(argv)
    if not args.dataset and not args.task:
        parser.error("--dataset <path> or --task <id> is required")
    if args.dataset and args.task:
        parser.error("--dataset and --task are mutually exclusive")
    if args.model_path and args.mjcf_path:
        parser.error("--model-path and --mjcf-path are mutually exclusive")
    if args.episode is not None and args.episode < 0:
        parser.error("--episode must be zero or greater")
    if not math.isfinite(args.kp) or not math.isfinite(args.kd) or args.kp <= 0 or args.kd < 0:
        parser.error("--kp/--kd must be finite, with kp > 0 and kd >= 0")

    repo_root = Path(args.repo_root).expanduser().resolve() if args.repo_root else REPO_ROOT
    tasks_dir = Path(args.tasks_dir).expanduser().resolve() if args.tasks_dir else repo_root / "data" / "robots" / "tasks"
    task = None
    dataset_dir = Path(args.dataset).expanduser() if args.dataset else None
    episode = args.episode if args.episode is not None else 0
    model_path = args.model_path
    try:
        if args.task:
            task = robot_task.load_task(args.task, tasks_dir, repo_root)
            dataset_dir = task["dataset_path"]
            if args.episode is None:
                episode = task["episode"]
            if not model_path and not args.mjcf_path and task["model_path"]:
                model_path = str((repo_root / task["model_path"]).resolve())
        robot = args.robot or (task["robot"] if task else DEFAULT_ROBOT)
        report = replay_dataset(
            dataset_dir,
            episode_index=episode,
            robot=robot,
            mjcf_path=args.mjcf_path,
            kp=args.kp,
            kd=args.kd,
            model_path=model_path,
            task=task,
        )
    except robot_task.SpecError as spec_error:
        error = ReplayError(spec_error.reason, spec_error.detail)
        print(json.dumps(failure_payload(error, str(dataset_dir or args.dataset or args.task), episode)))
        return error.exit_code
    except ReplayError as error:
        print(json.dumps(failure_payload(error, str(dataset_dir or args.dataset or args.task), episode)))
        return error.exit_code
    print(json.dumps(report))
    return report_exit_code(report)


if __name__ == "__main__":
    sys.exit(main())
