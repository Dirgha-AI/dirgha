import contextlib
import copy
import io
import json
from pathlib import Path

import pytest

from dirgha_science.cli import main
from dirgha_science.workflow_interop import (
    ContainerDigestMismatchError,
    DigestRecheckError,
    EnvelopeSchemaError,
    EnvironmentFingerprintMismatchError,
    GitCommitMismatchError,
    InputHashMismatchError,
    LABEL_RECORDED,
    LABEL_REEXECUTED,
    LABEL_REPRODUCED,
    LabelHonestyError,
    OutputHashMismatchError,
    SCHEMA,
    UnsupportedFormatError,
    build_envelope,
    compare_reproduction,
    compute_env_fingerprint,
    envelope_digest,
    envelope_json,
    export_workflow_metadata,
    import_workflow_metadata,
    label_for_reexecution,
    recheck_digests,
    record_reexecution,
    sha256_file,
    validate_envelope,
    with_label,
)

ROOT = Path(__file__).resolve().parents[1]
FIXTURES = {
    "nextflow": ROOT / "tests" / "fixtures" / "sc4" / "nextflow" / "nextflow.config",
    "snakemake": ROOT / "tests" / "fixtures" / "sc4" / "snakemake" / "Snakefile",
    "dvc": ROOT / "tests" / "fixtures" / "sc4" / "dvc" / "dvc.yaml",
    "mlflow": ROOT / "tests" / "fixtures" / "sc4" / "mlflow" / "run.json",
}
OUT_NAMES = {
    "nextflow": "nextflow.config",
    "snakemake": "Snakefile",
    "dvc": "dvc.yaml",
    "mlflow": "run.json",
}


def _out_path(fmt: str, directory: Path) -> Path:
    return directory / fmt / OUT_NAMES[fmt]


def _fixture(fmt: str) -> dict:
    return import_workflow_metadata(fmt, FIXTURES[fmt])


@pytest.mark.parametrize("fmt", list(FIXTURES))
def test_fixture_import_fields(fmt):
    env = _fixture(fmt)
    assert env["schema"] == SCHEMA
    assert env["format"] == fmt
    assert env["label"] == LABEL_RECORDED
    assert env["reexecution"] is None
    assert len(env["git"]["commit"]) >= 7
    assert env["container"]["image"]
    assert env["container"]["digest"].startswith("sha256:")
    assert env["environment"]["python_version"]
    assert env["environment"]["node_version"]
    assert len(env["environment"]["lockfile"]["sha256"]) == 64
    assert env["environment"]["fingerprint"].startswith("sha256:")
    assert env["inputs"] and env["outputs"]
    for item in env["inputs"] + env["outputs"]:
        assert len(item["sha256"]) == 64
    validate_envelope(env)


@pytest.mark.parametrize("fmt", list(FIXTURES))
def test_round_trip_import_export_import_stable(fmt, tmp_path):
    env1 = _fixture(fmt)
    out1 = export_workflow_metadata(env1, fmt, _out_path(fmt, tmp_path / "a"))
    env2 = import_workflow_metadata(fmt, out1)
    assert env2 == env1
    assert envelope_json(env2) == envelope_json(env1)
    assert envelope_digest(env2) == envelope_digest(env1)
    assert env2["label"] == LABEL_RECORDED

    out2 = export_workflow_metadata(env2, fmt, _out_path(fmt, tmp_path / "b"))
    assert Path(out1).read_bytes() == Path(out2).read_bytes()
    if fmt == "dvc":
        assert (Path(out1).parent / "dvc.lock").read_bytes() == (
            Path(out2).parent / "dvc.lock").read_bytes()


@pytest.mark.parametrize("fmt", list(FIXTURES))
def test_reexecuted_envelope_round_trips(fmt, tmp_path):
    env = _fixture(fmt)
    reproduced = record_reexecution(env, env)
    assert reproduced["label"] == LABEL_REPRODUCED
    out = export_workflow_metadata(reproduced, fmt, _out_path(fmt, tmp_path))
    back = import_workflow_metadata(fmt, out)
    assert back == reproduced
    assert back["label"] == LABEL_REPRODUCED
    assert back["reexecution"]["executed"] is True
    assert back["reexecution"]["matched"] is True


def test_recorded_export_never_claims_reproduced(tmp_path):
    for fmt in FIXTURES:
        env = _fixture(fmt)
        out = export_workflow_metadata(env, fmt, _out_path(fmt, tmp_path))
        text = Path(out).read_text(encoding="utf-8")
        assert "recorded" in text
        assert LABEL_REPRODUCED not in text
        if fmt == "dvc":
            lock_text = (Path(out).parent / "dvc.lock").read_text(encoding="utf-8")
            assert LABEL_REPRODUCED not in lock_text


def test_git_commit_mismatch_fails():
    base = _fixture("nextflow")
    observed = copy.deepcopy(base)
    observed["git"]["commit"] = "0" * 40
    with pytest.raises(GitCommitMismatchError) as exc:
        compare_reproduction(base, observed)
    assert exc.value.field == "git.commit"
    assert exc.value.recorded == base["git"]["commit"]
    assert exc.value.observed == "0" * 40


def test_container_digest_mismatch_fails():
    base = _fixture("nextflow")
    observed = copy.deepcopy(base)
    observed["container"]["digest"] = "sha256:" + "e" * 64
    with pytest.raises(ContainerDigestMismatchError) as exc:
        compare_reproduction(base, observed)
    assert exc.value.field == "container.digest"


def test_environment_fingerprint_mismatch_fails():
    base = _fixture("nextflow")
    observed = copy.deepcopy(base)
    observed["environment"]["python_version"] = "3.13.0"
    observed["environment"]["fingerprint"] = compute_env_fingerprint(
        "3.13.0",
        observed["environment"]["node_version"],
        observed["environment"]["lockfile"]["path"],
        observed["environment"]["lockfile"]["sha256"],
    )
    with pytest.raises(EnvironmentFingerprintMismatchError) as exc:
        compare_reproduction(base, observed)
    assert exc.value.field == "environment.fingerprint"


def test_input_hash_mismatch_fails():
    base = _fixture("nextflow")
    observed = copy.deepcopy(base)
    path = observed["inputs"][0]["path"]
    observed["inputs"][0]["sha256"] = "1" * 64
    with pytest.raises(InputHashMismatchError) as exc:
        compare_reproduction(base, observed)
    assert exc.value.field == f"inputs.{path}"


def test_output_hash_mismatch_fails():
    base = _fixture("nextflow")
    observed = copy.deepcopy(base)
    path = observed["outputs"][0]["path"]
    observed["outputs"][0]["sha256"] = "2" * 64
    with pytest.raises(OutputHashMismatchError) as exc:
        compare_reproduction(base, observed)
    assert exc.value.field == f"outputs.{path}"


def test_fingerprint_must_match_pinned_env_fields():
    base = _fixture("nextflow")
    forged = copy.deepcopy(base)
    forged["environment"]["python_version"] = "3.99.0"
    with pytest.raises(EnvelopeSchemaError):
        validate_envelope(forged)


def _artifact_env(tmp_path: Path) -> tuple[dict, Path]:
    root = tmp_path / "artifacts"
    (root / "inputs").mkdir(parents=True)
    (root / "outputs").mkdir(parents=True)
    (root / "inputs" / "in.txt").write_text("input bytes\n", encoding="utf-8")
    (root / "outputs" / "out.txt").write_text("output bytes\n", encoding="utf-8")
    (root / "uv.lock").write_text("lock bytes\n", encoding="utf-8")
    env = build_envelope(
        format="nextflow",
        workflow={"name": "digest-check", "version": "1.0.0", "steps": ["run"]},
        git_commit="1234567890abcdef1234567890abcdef12345678",
        container_image="example.invalid/digest-check",
        container_digest="sha256:" + "a" * 64,
        python_version="3.11.9",
        node_version="20.11.1",
        lockfile_path="uv.lock",
        lockfile_sha256=sha256_file(root / "uv.lock"),
        inputs=[{"path": "inputs/in.txt", "sha256": sha256_file(root / "inputs" / "in.txt")}],
        outputs=[{"path": "outputs/out.txt", "sha256": sha256_file(root / "outputs" / "out.txt")}],
        parameters={"seed": 1},
    )
    return env, root


def test_optional_digest_recheck_passes_and_fails(tmp_path):
    env, root = _artifact_env(tmp_path)
    report = recheck_digests(env, root)
    assert report["ok"] is True
    assert report["checked"] == 2

    compared = compare_reproduction(env, env, recheck_digests=True, root=root)
    assert compared["ok"] is True
    assert compared["digest_rechecked"] is True
    assert "digests.rechecked" in compared["checks"]

    reproduced = record_reexecution(env, env, recheck_digests=True, root=root)
    assert reproduced["label"] == LABEL_REPRODUCED
    assert reproduced["reexecution"]["digest_rechecked"] is True
    assert "digests.rechecked" in reproduced["reexecution"]["checks"]

    # Tamper output bytes -> digest recheck fails with named error.
    (root / "outputs" / "out.txt").write_text("tampered\n", encoding="utf-8")
    with pytest.raises(DigestRecheckError) as exc:
        recheck_digests(env, root)
    assert exc.value.field == "outputs/out.txt"
    with pytest.raises(DigestRecheckError):
        compare_reproduction(env, env, recheck_digests=True, root=root)
    with pytest.raises(DigestRecheckError):
        record_reexecution(env, env, recheck_digests=True, root=root)

    # Missing artifact also fails closed.
    (root / "inputs" / "in.txt").unlink()
    with pytest.raises(DigestRecheckError) as exc:
        recheck_digests(env, root)
    assert exc.value.field == "inputs/in.txt"


def test_digest_recheck_requires_root():
    env = _fixture("nextflow")
    with pytest.raises(EnvelopeSchemaError):
        compare_reproduction(env, env, recheck_digests=True)


def test_label_decision_table_and_honesty():
    assert label_for_reexecution(executed=False, matched=False) == LABEL_RECORDED
    assert label_for_reexecution(executed=True, matched=False) == LABEL_REEXECUTED
    assert label_for_reexecution(executed=True, matched=True) == LABEL_REPRODUCED
    with pytest.raises(LabelHonestyError):
        label_for_reexecution(executed=False, matched=True)

    env = _fixture("mlflow")
    with pytest.raises(LabelHonestyError):
        with_label(env, LABEL_REPRODUCED)
    with pytest.raises(LabelHonestyError):
        with_label(env, LABEL_REEXECUTED)

    forged = copy.deepcopy(env)
    forged["label"] = LABEL_REPRODUCED
    with pytest.raises(LabelHonestyError):
        validate_envelope(forged)

    forged_partial = copy.deepcopy(env)
    forged_partial["label"] = LABEL_REPRODUCED
    forged_partial["reexecution"] = {
        "executed": True,
        "matched": True,
        "checks": ["git.commit"],
        "digest_rechecked": False,
    }
    with pytest.raises(LabelHonestyError):
        validate_envelope(forged_partial)

    # "re-executed" is honest when a run happened but fields did not match.
    partial = with_label(
        env,
        LABEL_REEXECUTED,
        reexecution={
            "executed": True,
            "matched": False,
            "checks": ["git.commit"],
            "digest_rechecked": False,
        },
    )
    assert partial["label"] == LABEL_REEXECUTED
    validate_envelope(partial)


def test_reproduced_requires_matching_observed_envelope():
    base = _fixture("dvc")
    observed = copy.deepcopy(base)
    observed["git"]["commit"] = "f" * 40
    with pytest.raises(GitCommitMismatchError):
        record_reexecution(base, observed)
    assert base["label"] == LABEL_RECORDED
    assert base["reexecution"] is None

    reproduced = record_reexecution(base, base)
    assert reproduced["label"] == LABEL_REPRODUCED
    assert reproduced["reexecution"]["checks"] == sorted(
        ["container.digest", "environment.fingerprint", "git.commit", "inputs", "outputs"])


def test_import_rejects_forged_reproduced_metadata(tmp_path):
    env = _fixture("nextflow")
    forged = copy.deepcopy(env)
    forged["label"] = LABEL_REPRODUCED
    out = tmp_path / "forged.config"
    out.write_text(
        "// dirgha-metadata: " + json.dumps(forged, sort_keys=True, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )
    with pytest.raises(LabelHonestyError):
        import_workflow_metadata("nextflow", out)


def test_plain_nextflow_config_without_comment_parses(tmp_path):
    text = FIXTURES["nextflow"].read_text(encoding="utf-8")
    stripped = "\n".join(line for line in text.splitlines()
                         if "dirgha-metadata:" not in line) + "\n"
    path = tmp_path / "nextflow.config"
    path.write_text(stripped, encoding="utf-8")
    env = import_workflow_metadata("nextflow", path)
    assert env == _fixture("nextflow")


def test_missing_metadata_comment_fails_closed(tmp_path):
    path = tmp_path / "Snakefile"
    path.write_text("rule all:\n    input: []\n", encoding="utf-8")
    with pytest.raises(EnvelopeSchemaError):
        import_workflow_metadata("snakemake", path)
    dvc_path = tmp_path / "dvc.yaml"
    dvc_path.write_text("stages: {}\n", encoding="utf-8")
    with pytest.raises(EnvelopeSchemaError):
        import_workflow_metadata("dvc", dvc_path)


def test_unsupported_format_fails():
    with pytest.raises(UnsupportedFormatError):
        import_workflow_metadata("unknown", FIXTURES["nextflow"])
    with pytest.raises(UnsupportedFormatError):
        export_workflow_metadata(_fixture("nextflow"), "unknown", "/tmp/x")


def test_cli_workflow_import_export_compare(tmp_path):
    env_path = tmp_path / "envelope.json"
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = main(["workflow", "import", "dvc", str(FIXTURES["dvc"]), "--out", str(env_path)])
    assert rc == 0
    env = json.loads(env_path.read_text(encoding="utf-8"))
    assert env["label"] == LABEL_RECORDED

    exported = tmp_path / "export" / "dvc.yaml"
    with contextlib.redirect_stdout(io.StringIO()):
        rc = main(["workflow", "export", str(env_path), "dvc", str(exported)])
    assert rc == 0
    assert (exported.parent / "dvc.lock").is_file()

    observed = copy.deepcopy(env)
    observed["git"]["commit"] = "0" * 40
    observed_path = tmp_path / "observed.json"
    observed_path.write_text(json.dumps(observed), encoding="utf-8")

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = main(["workflow", "compare", str(env_path), str(observed_path)])
    assert rc == 1
    payload = json.loads(buf.getvalue())
    assert payload["error"] == "GitCommitMismatchError"

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        rc = main(["workflow", "compare", str(env_path), str(env_path)])
    assert rc == 0
    assert json.loads(buf.getvalue())["matched"] is True
