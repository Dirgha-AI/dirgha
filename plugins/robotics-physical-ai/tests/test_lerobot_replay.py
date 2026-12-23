"""Tests for `dirgha robot replay` (the `lerobot_replay.py` module it shells out to).

The dataset in `data/lerobot/dirgha-ai_so101-ribbon-cable-recoveries` is the
synthetic smoke fixture produced by
`plugins/robotics-physical-ai/scripts/make_lerobot_episode.py`. Replaying it
must reproduce the recorded trace, and a single flipped bit in the recorded
state stream must turn `trace_match` false — a reported mismatch, not a crash.
"""

import importlib.util
import json
import shutil
import struct
from pathlib import Path

import pytest

pytest.importorskip("mujoco", reason="MuJoCo is required to replay an episode")
pytest.importorskip("blake3", reason="blake3 is required to recompute the trace")
pytest.importorskip("pyarrow", reason="pyarrow is required to read LeRobot parquet")

PLUGIN_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = PLUGIN_DIR.parents[1]
DATASET = REPO_ROOT / "data" / "lerobot" / "dirgha-ai_so101-ribbon-cable-recoveries"

SPEC = importlib.util.spec_from_file_location("lerobot_replay", PLUGIN_DIR / "lerobot_replay.py")
assert SPEC is not None and SPEC.loader is not None
replay = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(replay)


def copy_dataset(tmp_path: Path) -> Path:
    target = tmp_path / "dataset"
    shutil.copytree(DATASET, target)
    return target


def run_main(argv) -> int:
    return replay.main(argv)


def parse_stdout(captured: str) -> dict:
    return json.loads(captured)


def test_episode_zero_trace_matches(capsys):
    report = replay.replay_dataset(DATASET, 0)

    assert report["trace_match"] is True
    assert report["trace"]["recorded_hash"] == report["trace"]["stored_hash"]
    assert report["trace"]["stored_source"] == "parquet_column:episode_trace_blake3"
    assert report["trace"]["first_mismatch_frame"] is None
    assert report["frames"] >= 2
    assert report["replay"]["engine"] == "mujoco"
    assert report["replay"]["model"] == "so101_6dof_arm"

    code = run_main(["--dataset", str(DATASET), "--episode", "0", "--json"])
    payload = parse_stdout(capsys.readouterr().out)

    assert code == 0
    assert payload["ok"] is True
    assert payload["trace_match"] is True
    assert payload["trace"]["recorded_hash"] == report["trace"]["recorded_hash"]


def test_episode_zero_replay_reproduces_recorded_states():
    report = replay.replay_dataset(DATASET, 0)
    hardware = report["replay"]

    assert hardware["frames_replayed"] == report["frames"] - 1
    assert hardware["deterministic"] is True
    assert hardware["state_match"] is True
    assert hardware["max_abs_state_error"] <= hardware["tolerance_rad"]
    assert hardware["state_stream_hash"] == hardware["recorded_state_stream_hash"]


def test_tampered_state_frame_reports_mismatch(tmp_path, capsys):
    numpy = pytest.importorskip("numpy")
    pyarrow = pytest.importorskip("pyarrow")
    parquet = pytest.importorskip("pyarrow.parquet")

    dataset = copy_dataset(tmp_path)
    parquet_path = dataset / "data" / "chunk-000" / "episode_000000.parquet"
    table = parquet.read_table(str(parquet_path))

    states = numpy.asarray(table.column("observation.state").to_pylist(), dtype=numpy.float32)
    flat = states.reshape(-1)
    bits = flat.view(numpy.uint32).copy()
    tampered_index = 7
    bits[tampered_index] ^= numpy.uint32(1)
    tampered = bits.view(numpy.float32).reshape(states.shape)

    field = table.schema.field("observation.state")
    column = pyarrow.FixedSizeListArray.from_arrays(
        pyarrow.array(tampered.reshape(-1), type=pyarrow.float32()), tampered.shape[1]
    )
    table = table.set_column(table.column_names.index("observation.state"), field, column)
    parquet.write_table(table, str(parquet_path))

    report = replay.replay_dataset(dataset, 0)

    assert report["trace_match"] is False
    assert report["trace"]["recorded_hash"] != report["trace"]["stored_hash"]
    assert report["trace"]["first_mismatch_frame"] is not None
    assert report["trace"]["first_mismatch_frame"] <= tampered_index

    code = run_main(["--dataset", str(dataset), "--episode", "0", "--json"])
    payload = parse_stdout(capsys.readouterr().out)

    assert code == 1
    assert payload["ok"] is True
    assert payload["trace_match"] is False


def test_no_stored_trace_is_indeterminate(tmp_path, capsys):
    parquet = pytest.importorskip("pyarrow.parquet")

    dataset = copy_dataset(tmp_path)
    parquet_path = dataset / "data" / "chunk-000" / "episode_000000.parquet"
    table = parquet.read_table(str(parquet_path))
    table = table.drop_columns(["episode_trace_blake3"])
    parquet.write_table(table, str(parquet_path))
    (dataset / "meta" / "episodes.jsonl").unlink()

    code = run_main(["--dataset", str(dataset), "--episode", "0", "--json"])
    payload = parse_stdout(capsys.readouterr().out)

    assert code == 3
    assert payload["ok"] is False
    assert payload["reason"] == "no_stored_trace"
    assert payload["trace_match"] is None


def test_truncated_parquet_is_a_named_failure(tmp_path, capsys):
    dataset = copy_dataset(tmp_path)
    parquet_path = dataset / "data" / "chunk-000" / "episode_000000.parquet"
    parquet_path.write_bytes(parquet_path.read_bytes()[:80])

    code = run_main(["--dataset", str(dataset), "--episode", "0", "--json"])
    payload = parse_stdout(capsys.readouterr().out)

    assert code == 2
    assert payload["reason"] == "episode_parquet_invalid"
    assert "episode_000000.parquet" in payload["detail"]


def test_missing_dataset_is_a_named_failure(tmp_path, capsys):
    code = run_main(["--dataset", str(tmp_path / "absent"), "--episode", "0", "--json"])
    payload = parse_stdout(capsys.readouterr().out)

    assert code == 2
    assert payload["reason"] == "dataset_not_found"


def test_episode_out_of_range_is_a_named_failure(capsys):
    code = run_main(["--dataset", str(DATASET), "--episode", "7", "--json"])
    payload = parse_stdout(capsys.readouterr().out)

    assert code == 2
    assert payload["reason"] == "episode_not_found"


def test_unknown_model_fails_instead_of_skipping_the_replay(capsys):
    code = run_main(["--dataset", str(DATASET), "--episode", "0", "--robot", "no_such_rig", "--json"])
    payload = parse_stdout(capsys.readouterr().out)

    assert code == 4
    assert payload["reason"] == "model_invalid"
    assert payload["trace_match"] is None


def test_frame_encoding_matches_the_documented_layout():
    state = [0.25, -0.5, 1.0]
    action = [0.125, 0.0, -1.0]
    encoded = replay.frame_bytes(state, action)

    assert encoded == struct.pack("<6f", 0.25, -0.5, 1.0, 0.125, 0.0, -1.0)
    assert replay.TRACE_ENCODING.startswith("frame = float32le(observation.state || action)")

    blake3 = pytest.importorskip("blake3")
    numpy = pytest.importorskip("numpy")
    expected = blake3.blake3(encoded).hexdigest()
    chain = replay.trace_chain(
        [numpy.asarray(state, dtype=numpy.float32)], [numpy.asarray(action, dtype=numpy.float32)]
    )
    assert chain == [expected]
