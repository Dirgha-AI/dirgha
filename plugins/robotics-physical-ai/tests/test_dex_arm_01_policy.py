"""Tests for the DEX ARM 01 ACT contract and the LeRobot chunk adapter.
The sidecar imports mujoco at module load; this suite stubs it when absent so
the contract and adapter checks run on machines without MuJoCo installed.
"""
import importlib.util
import json
import sys
import types
from pathlib import Path
import numpy as np
import pytest
PLUGIN_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = PLUGIN_DIR.parents[1]
if "mujoco" not in sys.modules:
    try:
        import mujoco  # noqa: F401
    except ImportError:
        sys.modules["mujoco"] = types.ModuleType("mujoco")
SPEC = importlib.util.spec_from_file_location("mujoco_eval_sidecar_dex", PLUGIN_DIR / "mujoco_eval_sidecar.py")
assert SPEC is not None and SPEC.loader is not None
sidecar = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sidecar)
OBSERVATION = {"observation.state": [0.0] * 27, "observation.environment_state": [0.0] * 7}
def write_policy(root: Path, policy_id: str, contract: dict) -> Path:
    directory = root / "data" / "robots" / "policies" / policy_id
    (directory / "checkpoints" / "act").mkdir(parents=True, exist_ok=True)
    (directory / "policy.py").write_text('"""test policy"""\n', encoding="utf-8")
    (directory / "policy.json").write_text(json.dumps(contract), encoding="utf-8")
    return directory
def dex_contract(**overrides):
    contract = json.loads((REPO_ROOT / "data" / "robots" / "policies" / "dex_arm_01_act" / "policy.json").read_text(encoding="utf-8"))
    contract.update(overrides)
    return contract
def test_bundled_dex_arm_01_act_contract_loads_without_a_checkpoint():
    report = sidecar.load_policy_contract("dex_arm_01_act", REPO_ROOT)
    contract = report["contract"]
    assert report["ok"] is True and report["checkpoint_present"] is False
    assert (contract["dof"], contract["chunk_horizon"], contract["backend"]) == (27, 100, "lerobot")
    assert contract["action"]["shape"] == [27] and report["max_chunk_horizon"] == 128
    assert len(report["policy_sha256"]) == 64 and len(report["contract_sha256"]) == 64
def test_chunk_horizon_accepts_128_and_refuses_129(tmp_path):
    write_policy(tmp_path, "at_128", dex_contract(id="at_128", chunk_horizon=128))
    report = sidecar.load_policy_contract("at_128", tmp_path)
    assert report["contract"]["chunk_horizon"] == 128 and report["checkpoint_present"] is True
    write_policy(tmp_path, "at_129", dex_contract(id="at_129", chunk_horizon=129))
    with pytest.raises(sidecar.PolicyError) as caught:
        sidecar.load_policy_contract("at_129", tmp_path)
    assert caught.value.reason == "policy_contract_invalid"
@pytest.fixture
def fake_lerobot(monkeypatch):
    def install(factory):
        names = ["lerobot", "lerobot.configs", "lerobot.configs.policies", "lerobot.policies", "lerobot.policies.factory"]
        modules = {name: types.ModuleType(name) for name in names}
        class PreTrainedConfig:
            from_pretrained = classmethod(lambda cls, path: {"path": path})
        modules["lerobot.configs.policies"].PreTrainedConfig = PreTrainedConfig
        modules["lerobot.policies.factory"].make_policy = lambda config, ds_meta=None: factory()
        for name, module in modules.items():
            monkeypatch.setitem(sys.modules, name, module)
    return install
def test_lerobot_backend_returns_the_full_100_step_chunk(tmp_path, fake_lerobot):
    class ChunkPolicy:
        def predict_action_chunk(self, batch):
            return np.zeros((1, 100, 27), dtype=np.float32)
    fake_lerobot(ChunkPolicy)
    directory = write_policy(tmp_path, "dex_arm_01_act", dex_contract(id="dex_arm_01_act"))
    contract = sidecar.read_policy_contract(directory / "policy.json")
    act = sidecar._load_lerobot_backend(directory, contract)
    assert act(OBSERVATION).shape == (100, 27)
    result = sidecar.policy_act({"contract": contract, "_act": act}, OBSERVATION)
    assert (result["horizon"], result["dof"]) == (100, 27)
def test_lerobot_backend_falls_back_to_select_action_loop(tmp_path, fake_lerobot):
    class QueuePolicy:
        def select_action(self, batch):
            return np.arange(27, dtype=np.float32)
    fake_lerobot(QueuePolicy)
    directory = write_policy(tmp_path, "dex_queue", dex_contract(id="dex_queue"))
    chunk = sidecar._load_lerobot_backend(directory, sidecar.read_policy_contract(directory / "policy.json"))(OBSERVATION)
    assert chunk.shape == (100, 27) and chunk[0][0] == 0.0 and chunk[99][26] == 26.0
def test_lerobot_backend_refuses_a_short_chunk(tmp_path, fake_lerobot):
    class ShortPolicy:
        def predict_action_chunk(self, batch):
            return np.zeros((1, 10, 27), dtype=np.float32)
    fake_lerobot(ShortPolicy)
    directory = write_policy(tmp_path, "dex_short", dex_contract(id="dex_short"))
    act = sidecar._load_lerobot_backend(directory, sidecar.read_policy_contract(directory / "policy.json"))
    with pytest.raises(sidecar.PolicyError) as caught:
        act(OBSERVATION)
    assert caught.value.reason == "policy_action_invalid"