"""Tests for task specs, `--model-path` and the licence-checked model import.

The registry in `data/robots/` is what makes a replay a named job. These tests
pin three things: the shipped specs are valid and match the trace the dataset
records, a replay named by a task reproduces the same golden trace as the
untasked replay, and a model bundle without its licence or provenance is refused
with a named reason instead of being replayed.
"""

import importlib.util
import json
import shutil
from pathlib import Path

import pytest

PLUGIN_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = PLUGIN_DIR.parents[1]
DATASET = REPO_ROOT / "data" / "lerobot" / "dirgha-ai_so101-ribbon-cable-recoveries"
TASKS_DIR = REPO_ROOT / "data" / "robots" / "tasks"
MODELS_DIR = REPO_ROOT / "data" / "robots" / "models"
GOLDEN_TASK = "ribbon_cable_recovery"
BUNDLE = MODELS_DIR / "so101_rig_v1"


def load_module(name: str):
    spec = importlib.util.spec_from_file_location(name, PLUGIN_DIR / f"{name}.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


robot_task = load_module("robot_task")
replay = load_module("lerobot_replay")


def parse(captured: str) -> dict:
    return json.loads(captured)


def copy_bundle(tmp_path: Path) -> Path:
    target = tmp_path / "so101_rig_v1"
    shutil.copytree(BUNDLE, target)
    return target


def test_shipped_task_specs_are_valid():
    ids = robot_task.task_ids(TASKS_DIR)
    assert GOLDEN_TASK in ids

    for task_id in ids:
        spec = robot_task.load_task(task_id, TASKS_DIR, REPO_ROOT)
        assert spec["dataset_path"].is_dir()
        assert spec["robot"] == "so101_6dof_arm"
        assert len(spec["expected_trace_hash"]) == 64


def test_default_task_pins_the_trace_the_dataset_records():
    spec = robot_task.load_task(GOLDEN_TASK, TASKS_DIR, REPO_ROOT)
    episodes = [
        json.loads(line)
        for line in (DATASET / "meta" / "episodes.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    recorded = next(entry for entry in episodes if entry["episode_index"] == spec["episode"])

    assert spec["expected_trace_hash"] == recorded["trace_blake3"]
    assert spec["expected_trace_frames"] == recorded["length"]


def test_bundle_model_is_the_builtin_morphology():
    sidecar_text = (PLUGIN_DIR / "mujoco_eval_sidecar.py").read_text(encoding="utf-8")
    bundle_xml = (BUNDLE / "model.xml").read_text(encoding="utf-8").strip()

    assert bundle_xml in sidecar_text


def test_unknown_task_is_a_named_refusal(capsys):
    code = replay.main(["--task", "no_such_task", "--json"])

    payload = parse(capsys.readouterr().out)
    assert code == 2
    assert payload["reason"] == "task_not_found"
    assert GOLDEN_TASK in payload["detail"]


def test_invalid_task_spec_is_a_named_refusal(tmp_path, capsys):
    spec = json.loads((TASKS_DIR / f"{GOLDEN_TASK}.json").read_text(encoding="utf-8"))
    spec["episode"] = -1
    (tmp_path / f"{GOLDEN_TASK}.json").write_text(json.dumps(spec), encoding="utf-8")

    code = replay.main(["--task", GOLDEN_TASK, "--tasks-dir", str(tmp_path), "--json"])

    payload = parse(capsys.readouterr().out)
    assert code == 2
    assert payload["reason"] == "task_spec_invalid"
    assert "episode" in payload["detail"]


def test_task_and_dataset_together_are_refused():
    with pytest.raises(SystemExit):
        replay.main(["--task", GOLDEN_TASK, "--dataset", str(DATASET), "--json"])


def test_bundle_without_licence_is_refused(tmp_path):
    bundle = copy_bundle(tmp_path)
    (bundle / "LICENSE").unlink()

    with pytest.raises(robot_task.SpecError) as refusal:
        robot_task.load_model_bundle(bundle)

    assert refusal.value.reason == "model_licence_missing"
    assert "LICENSE" in refusal.value.detail


def test_bundle_without_provenance_is_refused(tmp_path):
    bundle = copy_bundle(tmp_path)
    (bundle / "provenance.json").unlink()

    with pytest.raises(robot_task.SpecError) as refusal:
        robot_task.load_model_bundle(bundle)

    assert refusal.value.reason == "model_provenance_missing"


def test_bundle_with_an_edited_model_is_refused(tmp_path):
    bundle = copy_bundle(tmp_path)
    model = (bundle / "model.xml").read_text(encoding="utf-8")
    (bundle / "model.xml").write_text(model.replace('mass="0.8"', 'mass="0.9"', 1), encoding="utf-8")

    with pytest.raises(robot_task.SpecError) as refusal:
        robot_task.load_model_bundle(bundle)

    assert refusal.value.reason == "model_provenance_invalid"
    assert "sha256" in refusal.value.detail


def test_unlicensed_bundle_is_refused_by_the_replay_cli_before_physics(tmp_path, capsys):
    pytest.importorskip("numpy", reason="the replay refuses a model bundle before it loads MuJoCo")
    bundle = copy_bundle(tmp_path)
    (bundle / "LICENSE").unlink()

    code = replay.main(["--dataset", str(DATASET), "--episode", "0", "--model-path", str(bundle), "--json"])

    payload = parse(capsys.readouterr().out)
    assert code == 4
    assert payload["reason"] == "model_licence_missing"
    assert payload["trace_match"] is None


def test_named_task_replays_the_golden_trace(capsys):
    pytest.importorskip("mujoco", reason="MuJoCo is required to replay an episode")
    pytest.importorskip("blake3", reason="blake3 is required to recompute the trace")
    pytest.importorskip("pyarrow", reason="pyarrow is required to read LeRobot parquet")

    code = replay.main(["--task", GOLDEN_TASK, "--tasks-dir", str(TASKS_DIR), "--json"])

    payload = parse(capsys.readouterr().out)
    assert code == 0
    assert payload["ok"] is True
    assert payload["trace_match"] is True
    assert payload["task"]["id"] == GOLDEN_TASK
    assert payload["task"]["trace_matches_expected"] is True
    assert payload["task"]["frames_match_expected"] is True
    assert payload["model_bundle"] is None


def test_task_with_a_model_bundle_replays_the_same_trace(capsys):
    pytest.importorskip("mujoco", reason="MuJoCo is required to replay an episode")
    pytest.importorskip("blake3", reason="blake3 is required to recompute the trace")
    pytest.importorskip("pyarrow", reason="pyarrow is required to read LeRobot parquet")

    builtin = replay.replay_dataset(DATASET, 0, task=robot_task.load_task(GOLDEN_TASK, TASKS_DIR, REPO_ROOT))
    code = replay.main(["--task", f"{GOLDEN_TASK}_model_bundle", "--tasks-dir", str(TASKS_DIR), "--json"])
    bundled = parse(capsys.readouterr().out)

    assert code == 0
    assert bundled["trace"]["recorded_hash"] == builtin["trace"]["recorded_hash"]
    assert bundled["trace_match"] is True
    assert bundled["model_bundle"]["licence"] == "Apache-2.0"
    assert bundled["model_bundle"]["name"] == "so101_rig_v1"
    assert bundled["replay"]["state_match"] is True


def test_explicit_model_path_overrides_the_task_bundle(tmp_path, capsys):
    pytest.importorskip("numpy", reason="the licence gate runs before MuJoCo is loaded")
    bundle = copy_bundle(tmp_path)
    (bundle / "provenance.json").unlink()

    code = replay.main(
        ["--task", GOLDEN_TASK, "--model-path", str(bundle), "--tasks-dir", str(TASKS_DIR), "--json"]
    )

    payload = parse(capsys.readouterr().out)
    assert code == 4
    assert payload["reason"] == "model_provenance_missing"
