"""Tests for the robot policy contract and the conformance pack.

A policy is a Python module inside the workspace with an `act(observation)`
function and a `policy.json` contract next to it. The conformance pack pairs a
baseline that must pass (`scripted_reacher`) with policies that must fail for a
named reason (`hold`, `random`, `overspeed`), so a verdict that cannot fail is
caught here rather than in a report.
"""

import hashlib
import importlib.util
import json
import shutil
import sys
from pathlib import Path

import pytest

pytest.importorskip("mujoco", reason="MuJoCo is required to roll a policy out")

PLUGIN_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = PLUGIN_DIR.parents[1]
POLICIES_DIR = REPO_ROOT / "data" / "robots" / "policies"

SPEC = importlib.util.spec_from_file_location("mujoco_eval_sidecar", PLUGIN_DIR / "mujoco_eval_sidecar.py")
assert SPEC is not None and SPEC.loader is not None
sidecar = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sidecar)

EXPECTED_CONFORMANCE = {
    ("hold", "trivial_v1"): ("PASS", "NONE"),
    ("hold", "reach_v1"): ("FAIL", "TARGET_MISSED"),
    ("scripted_reacher", "reach_v1"): ("PASS", "NONE"),
    ("random", "reach_v1"): ("FAIL", "TARGET_MISSED"),
    ("overspeed", "reach_v1"): ("FAIL", "JOINT_VELOCITY_EXCEEDED"),
}


def sha256_file(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write_policy(root: Path, policy_id: str, act_source: str, backend: str = "python") -> Path:
    directory = root / "data" / "robots" / "policies" / policy_id
    directory.mkdir(parents=True, exist_ok=True)
    module = directory / "policy.py"
    module.write_text(act_source, encoding="utf-8")
    contract = {
        "schema": "dirgha.robot_policy/v1",
        "id": policy_id,
        "description": "test policy",
        "backend": backend,
        "observation": {
            "keys": ["qpos", "qvel", "eef_pos", "target_pos", "step", "episode", "seed"],
            "shapes": {
                "qpos": [2], "qvel": [2], "eef_pos": [2], "target_pos": [2],
                "step": [1], "episode": [1], "seed": [1],
            },
        },
        "action": {"kind": "joint_position", "shape": [2], "min": -10.0, "max": 10.0},
        "chunk_horizon": 1,
        "control_hz": 100,
        "normalisation": "none",
        "dof": 2,
    }
    (directory / "policy.json").write_text(json.dumps(contract), encoding="utf-8")
    return module


def test_policy_conformance_pack_matches_expected_table():
    report = sidecar.run_policy_conformance(workspace_root=REPO_ROOT, episodes=3)

    assert report["ok"] is True
    assert report["matches_expected"] is True
    observed = {(row["policy"], row["task"]): (row["verdict"], row["failure_mode"]) for row in report["rows"]}
    assert observed == EXPECTED_CONFORMANCE
    assert {row["policy"] for row in report["rows"]} == {"hold", "scripted_reacher", "random", "overspeed"}
    assert all(row["matches"] for row in report["rows"])


def test_policy_load_returns_contract_from_policy_json():
    policy = sidecar.load_policy("scripted_reacher", workspace_root=REPO_ROOT)
    described = sidecar.describe_policy(policy)
    module = POLICIES_DIR / "scripted_reacher" / "policy.py"

    assert described["policy_session_id"] == "pol_scripted_reacher"
    assert described["policy_sha256"] == sha256_file(module)
    assert described["module"] == "data/robots/policies/scripted_reacher/policy.py"
    contract = described["contract"]
    assert contract["schema"] == sidecar.POLICY_SCHEMA
    assert contract["chunk_horizon"] == 1
    assert contract["control_hz"] == 100
    assert contract["normalisation"] == "none"
    assert contract["action"]["shape"] == [contract["dof"]]
    assert set(contract["observation"]["keys"]) == set(contract["observation"]["shapes"])
    assert "simulated" not in json.dumps(described).lower()


def test_policy_module_outside_workspace_refused(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    outside = write_policy(tmp_path, "outside_policy", "import numpy as np\n\ndef act(observation):\n    return np.zeros((1, 2))\n")

    with pytest.raises(sidecar.PolicyError) as absolute:
        sidecar.load_policy(str(outside), workspace_root=workspace)
    assert absolute.value.reason == "policy_module_outside_workspace"

    with pytest.raises(sidecar.PolicyError) as relative:
        sidecar.load_policy("../outside_policy/policy.py", workspace_root=workspace)
    assert relative.value.reason == "policy_module_outside_workspace"

    with pytest.raises(sidecar.PolicyError) as task:
        sidecar.run_policy_task(str(outside), "reach_v1", workspace_root=workspace)
    assert task.value.reason == "policy_module_outside_workspace"


def test_policy_module_hash_in_repro_hash(tmp_path, monkeypatch, capsys):
    workspace = tmp_path / "workspace"
    policy_dir = workspace / "data" / "robots" / "policies" / "scripted_reacher"
    policy_dir.parent.mkdir(parents=True)
    shutil.copytree(POLICIES_DIR / "scripted_reacher", policy_dir)
    policy_sha256 = sha256_file(policy_dir / "policy.py")
    monkeypatch.chdir(workspace)

    sidecar.run_suite(episodes=1, steps_per_episode=25, replay_html_path=str(workspace / "data" / "replays" / "with_policy.html"), policy_ref="scripted_reacher")
    with_policy = json.loads(capsys.readouterr().out)
    sidecar.run_suite(episodes=1, steps_per_episode=25, replay_html_path=str(workspace / "data" / "replays" / "without_policy.html"))
    without_policy = json.loads(capsys.readouterr().out)

    material = with_policy["trace_material"]
    assert material.startswith(f"policy_sha256={policy_sha256}\n")
    assert with_policy["policy"]["policy_sha256"] == policy_sha256
    assert not without_policy["trace_material"].startswith("policy_sha256=")
    assert material != without_policy["trace_material"]
    assert "policy_sha256=" not in without_policy["trace_material"]

    blake3 = pytest.importorskip("blake3", reason="blake3 is required to recompute the host's repro_hash")
    seed = 1000
    with_repro = blake3.blake3(f"{with_policy['robot_id']}:{seed}:{material}".encode()).hexdigest()
    without_repro = blake3.blake3(f"{without_policy['robot_id']}:{seed}:{without_policy['trace_material']}".encode()).hexdigest()
    assert with_repro != without_repro
    assert policy_sha256 in material


def test_policy_backend_missing_is_not_a_score(tmp_path, monkeypatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    write_policy(workspace, "lerobot_pick", "def act(observation):\n    raise AssertionError('backend must not run')\n", backend="lerobot")
    monkeypatch.setitem(sys.modules, "lerobot", None)

    with pytest.raises(sidecar.PolicyError) as loaded:
        sidecar.load_policy("lerobot_pick", workspace_root=workspace)
    assert loaded.value.reason == "policy_backend_missing"
    assert "score" in loaded.value.detail

    with pytest.raises(sidecar.PolicyError) as rolled:
        sidecar.run_policy_task("lerobot_pick", "reach_v1", workspace_root=workspace)
    assert rolled.value.reason == "policy_backend_missing"


def test_policy_action_is_checked_against_the_contract(tmp_path):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    write_policy(workspace, "wrong_shape", "import numpy as np\n\ndef act(observation):\n    return np.zeros((3, 2))\n")
    policy = sidecar.load_policy("wrong_shape", workspace_root=workspace)
    observation = {"qpos": [0.0, 0.0], "qvel": [0.0, 0.0], "eef_pos": [0.75, 0.0], "target_pos": [0.45, 0.35], "step": 0, "episode": 0, "seed": 1000}

    with pytest.raises(sidecar.PolicyError) as shaped:
        sidecar.policy_act(policy, observation)
    assert shaped.value.reason == "policy_action_invalid"

    with pytest.raises(sidecar.PolicyError) as missing:
        sidecar.policy_act(policy, {"qpos": [0.0, 0.0]})
    assert missing.value.reason == "policy_observation_invalid"
