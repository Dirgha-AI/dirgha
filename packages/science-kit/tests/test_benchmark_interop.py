"""SC5: research-replication task adapter + one-command offline harness."""

from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
import sys
from collections import Counter
from pathlib import Path

import pytest

from dirgha_science.benchmark import (
    SCHEMA,
    STATUSES,
    ReplicationTaskError,
    adapt_replication_task,
    build_report,
    find_false_clean_violations,
    load_replication_task,
    render_report_json,
    render_report_markdown,
    run_corpus_gates,
    score_submission,
    verify_inputs,
)
from dirgha_science.task import check_conformance, load_task

REPO_ROOT = Path(__file__).resolve().parents[1]
CORPUS = REPO_ROOT / "benchmarks" / "replication-corpus"
FIXED_DATE = "2026-12-19"
FIXED_COMMIT = "0" * 40
HARNESS = REPO_ROOT / "tools" / "sc5_harness.py"


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _make_task(
    tmp_path: Path,
    checks: list[dict],
    *,
    baseline_files: dict | None = None,
    broken_files: dict | None = None,
    input_content: bytes = b"pinned\n",
) -> Path:
    root = tmp_path / "fixture-task"
    (root / "inputs").mkdir(parents=True)
    (root / "inputs" / "data.txt").write_bytes(input_content)
    spec = {
        "schema": SCHEMA,
        "task_id": "fixture-task",
        "version": "1.0.0",
        "title": "Fixture task",
        "claim": "Synthetic fixture claim.",
        "inputs": [{"path": "inputs/data.txt", "sha256": _sha(input_content)}],
        "checks": checks,
    }
    (root / "replication_task.json").write_text(
        json.dumps(spec, indent=2) + "\n", encoding="utf-8"
    )
    for sub, files in (
        ("baseline", baseline_files or {}),
        ("broken", broken_files or {}),
    ):
        directory = root / sub
        directory.mkdir()
        for rel, content in files.items():
            target = directory / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            if isinstance(content, (dict, list)):
                target.write_text(json.dumps(content) + "\n", encoding="utf-8")
            else:
                target.write_text(str(content), encoding="utf-8")
    return root


@pytest.fixture(scope="module")
def report() -> dict:
    return build_report(REPO_ROOT, date=FIXED_DATE, commit=FIXED_COMMIT)


def test_corpus_baselines_pass_and_negative_controls_rejected() -> None:
    items = run_corpus_gates(CORPUS, include_adapter=False)
    baselines = [i for i in items if i["kind"] == "corpus_baseline"]
    negatives = [i for i in items if i["kind"] == "corpus_negative_control"]
    assert len(baselines) == 3
    assert len(negatives) == 3
    for item in baselines:
        assert item["status"] == "pass", item
        assert item["executed"] is True
        assert "score=1.000000" in item["detail"]
        assert item["checks"]
        assert all(c["status"] == "pass" and c["executed"] is True for c in item["checks"])
    for item in negatives:
        assert item["status"] == "pass", item
        assert "negative control rejected" in item["detail"]
    for task_dir in sorted(CORPUS.iterdir()):
        if task_dir.is_dir():
            task = load_replication_task(task_dir)
            assert verify_inputs(task) == []


def test_adapter_fixture_round_trip(tmp_path: Path) -> None:
    for task_dir in sorted(CORPUS.iterdir()):
        if not task_dir.is_dir():
            continue
        task = load_replication_task(task_dir)
        dest = adapt_replication_task(task_dir, tmp_path / task.task_id)
        assert (dest / "task.md").is_file()
        assert (dest / "spec.json").is_file()
        assert (dest / "evaluate.py").is_file()
        assert (dest / "program_0").is_dir()
        assert (dest / "broken_program").is_dir()
        assert (dest / "inputs").is_dir()
        loaded = load_task(dest)
        assert loaded.spec.metric == "replication_score"
        assert loaded.spec.task_id == task.task_id
        conf = check_conformance(loaded)
        assert conf.passed, conf.errors
        assert conf.baseline_score == 1.0
        assert conf.broken_score is not None and conf.broken_score < 1.0

        baseline_score = score_submission(task, task.baseline_dir)
        proc = subprocess.run(
            [sys.executable, str(dest / "evaluate.py"), str(dest / "program_0")],
            capture_output=True,
            text=True,
            cwd=str(dest),
            timeout=60,
        )
        assert proc.returncode == 0, proc.stderr
        sealed = json.loads(proc.stdout.strip().splitlines()[-1])
        assert sealed["status"] == "pass"
        assert sealed["score"] == 1.0
        assert sealed["checks"] == baseline_score["checks"]

        again = adapt_replication_task(task_dir, tmp_path / f"{task.task_id}-again")
        first_files = sorted(
            p.relative_to(dest).as_posix() for p in dest.rglob("*") if p.is_file()
        )
        second_files = sorted(
            p.relative_to(again).as_posix() for p in again.rglob("*") if p.is_file()
        )
        assert first_files == second_files
        for rel in first_files:
            assert (dest / rel).read_bytes() == (again / rel).read_bytes()


def test_tampered_input_blocks_task_and_adapter_refuses(tmp_path: Path) -> None:
    src = tmp_path / "tampered"
    shutil.copytree(CORPUS / "rep-growth-summary", src)
    task = load_replication_task(src)
    assert verify_inputs(task) == []
    (src / "inputs" / "observations.csv").write_text("tampered\n", encoding="utf-8")
    tampered_sha = _sha(b"tampered\n")
    assert verify_inputs(task) == [
        "input sha256 mismatch: inputs/observations.csv: "
        f"expected {task.inputs[0]['sha256']} got {tampered_sha}"
    ]
    result = score_submission(task, task.baseline_dir)
    assert result["status"] == "blocked"
    assert result["executed"] is False
    assert result["score"] == 0.0
    assert all(c["status"] == "blocked" for c in result["checks"])
    with pytest.raises(ReplicationTaskError):
        adapt_replication_task(src, tmp_path / "adapted")


def test_scoring_blocked_and_not_run_never_pass(tmp_path: Path) -> None:
    checks = [
        {"id": "present", "kind": "file_exists", "path": "result.json", "weight": 1},
        {
            "id": "needs-capability",
            "kind": "file_exists",
            "path": "result.json",
            "requires": "external-model",
            "weight": 1,
        },
        {
            "id": "missing-output",
            "kind": "json_numeric",
            "path": "missing.json",
            "pointer": "x",
            "expected": 1,
            "weight": 1,
        },
        {
            "id": "depends-on-missing",
            "kind": "text_contains",
            "path": "report.md",
            "text": "ok",
            "depends_on": ["missing-output"],
            "weight": 1,
        },
    ]
    root = _make_task(
        tmp_path,
        checks,
        baseline_files={"result.json": {"x": 1}, "report.md": "ok\n"},
    )
    task = load_replication_task(root)
    result = score_submission(task, task.baseline_dir)
    by_id = {c["id"]: c for c in result["checks"]}
    assert by_id["present"]["status"] == "pass"
    assert by_id["needs-capability"]["status"] == "blocked"
    assert by_id["needs-capability"]["reason"] == "requirement unavailable: external-model"
    assert by_id["missing-output"]["status"] == "not_run"
    assert by_id["missing-output"]["reason"] == "missing output artifact: missing.json"
    assert by_id["depends-on-missing"]["status"] == "not_run"
    assert by_id["depends-on-missing"]["reason"] == "dependency missing-output did not pass (not_run)"
    assert result["status"] == "blocked"
    assert result["status"] != "pass"
    assert result["executed"] is False
    assert result["checks_executed"] == 1
    assert result["checks_total"] == 4
    assert result["score"] == pytest.approx(0.25)

    enabled = score_submission(
        task, task.baseline_dir, available_capabilities=("external-model",)
    )
    assert enabled["status"] == "not_run"
    assert enabled["status"] != "pass"
    assert enabled["executed"] is False

    only_not_run_root = _make_task(
        tmp_path / "only-not-run",
        [
            {
                "id": "missing",
                "kind": "json_numeric",
                "path": "missing.json",
                "pointer": "x",
                "expected": 1,
                "weight": 1,
            }
        ],
    )
    only_not_run = load_replication_task(only_not_run_root)
    not_run_result = score_submission(only_not_run, only_not_run.baseline_dir)
    assert not_run_result["status"] == "not_run"
    assert not_run_result["executed"] is False
    assert not_run_result["score"] == 0.0

    no_checks_root = _make_task(tmp_path / "no-checks", [])
    no_checks = load_replication_task(no_checks_root)
    blocked_result = score_submission(no_checks, no_checks.baseline_dir)
    assert blocked_result["status"] == "blocked"
    assert blocked_result["reasons"] == ["no checks defined"]
    assert blocked_result["score"] == 0.0

    missing_submission = score_submission(task, tmp_path / "does-not-exist")
    assert missing_submission["status"] == "not_run"
    assert missing_submission["executed"] is False
    assert missing_submission["score"] == 0.0


def test_false_clean_invariant_detects_unexecuted_passes() -> None:
    valid = {
        "id": "ok",
        "status": "pass",
        "executed": True,
        "checks": [
            {"id": "c1", "status": "pass", "executed": True, "reason": "matched"}
        ],
    }
    assert find_false_clean_violations([valid]) == []

    not_executed = {"id": "fake", "status": "pass", "executed": False}
    violations = find_false_clean_violations([not_executed])
    assert violations == ["fake: pass without executed=true"]

    check_not_run = {
        "id": "fake-checks",
        "status": "pass",
        "executed": True,
        "checks": [{"id": "c1", "status": "not_run", "executed": False}],
    }
    violations = find_false_clean_violations([check_not_run])
    assert "fake-checks: pass but check c1 status=not_run" in violations
    assert "fake-checks: pass but check c1 executed!=true" in violations

    empty_checks = {
        "id": "empty",
        "status": "pass",
        "executed": True,
        "checks": [],
    }
    assert find_false_clean_violations([empty_checks]) == [
        "empty: pass with no checks"
    ]
    assert find_false_clean_violations(
        [{"id": "x", "status": "not_run", "executed": False}]
    ) == []


def test_report_counts_statuses_and_false_clean(report: dict) -> None:
    assert set(report) == {
        "schema",
        "date",
        "date_source",
        "commit",
        "commit_date",
        "summary",
        "false_clean",
        "claims",
        "items",
    }
    assert report["schema"] == "dirgha.sc5-report.v1"
    assert report["date"] == FIXED_DATE
    assert report["date_source"] == "override"
    assert report["commit"] == FIXED_COMMIT
    statuses = Counter(item["status"] for item in report["items"])
    assert set(statuses) <= set(STATUSES)
    summary = report["summary"]
    assert set(summary) == {"passed", "failed", "blocked", "not_run", "total"}
    assert summary["passed"] == statuses.get("pass", 0)
    assert summary["failed"] == statuses.get("fail", 0)
    assert summary["blocked"] == statuses.get("blocked", 0)
    assert summary["not_run"] == statuses.get("not_run", 0)
    assert summary["total"] == len(report["items"])
    assert (
        summary["passed"] + summary["failed"] + summary["blocked"] + summary["not_run"]
        == summary["total"]
    )
    assert summary["blocked"] > 0
    assert summary["not_run"] > 0
    assert summary["failed"] == 0
    assert report["false_clean"]["asserted"] is True
    assert report["false_clean"]["passed"] is True
    assert report["false_clean"]["violations"] == 0
    assert report["false_clean"]["details"] == []
    assert find_false_clean_violations(report["items"]) == []
    for item in report["items"]:
        assert set(item) >= {"id", "kind", "status", "executed", "detail"}
        if item["status"] == "pass":
            assert item["executed"] is True, item
    assert report["claims"]["comparative_claim"] is False
    assert report["claims"]["ranking_claim"] is False
    by_id = {item["id"]: item for item in report["items"]}
    assert by_id["parity/30"]["status"] == "pass"
    assert "pinned replication corpus" in by_id["parity/30"]["detail"]
    corpus_baselines = [
        item for item in report["items"] if item["kind"] == "corpus_baseline"
    ]
    assert len(corpus_baselines) == 3
    assert all(item["status"] == "pass" for item in corpus_baselines)


def test_repeated_harness_run_is_byte_identical(tmp_path: Path) -> None:
    outputs = []
    for name in ("run1", "run2"):
        out_dir = tmp_path / name
        proc = subprocess.run(
            [
                sys.executable,
                str(HARNESS),
                "--out",
                str(out_dir),
                "--date",
                FIXED_DATE,
                "--commit",
                FIXED_COMMIT,
            ],
            capture_output=True,
            text=True,
            cwd=str(REPO_ROOT),
            timeout=180,
        )
        assert proc.returncode == 0, proc.stdout + proc.stderr
        outputs.append(
            (
                (out_dir / "sc5-report.json").read_bytes(),
                (out_dir / "sc5-report.md").read_bytes(),
            )
        )
    assert outputs[0][0] == outputs[1][0]
    assert outputs[0][1] == outputs[1][1]
    json_text = outputs[0][0].decode("utf-8")
    md_text = outputs[0][1].decode("utf-8")
    assert str(REPO_ROOT) not in json_text
    assert str(REPO_ROOT) not in md_text
    parsed = json.loads(json_text)
    assert parsed["date"] == FIXED_DATE
    assert parsed["commit"] == FIXED_COMMIT
    assert parsed["false_clean"]["violations"] == 0
    assert parsed["summary"]["blocked"] > 0
    assert parsed["summary"]["not_run"] > 0


def test_report_text_makes_no_comparative_claim(report: dict) -> None:
    json_text = render_report_json(report).lower()
    md_text = render_report_markdown(report).lower()
    forbidden = (
        "outperform",
        "beats ",
        "better than",
        "superior",
        "state-of-the-art",
        "industry-leading",
        "world-class",
    )
    for token in forbidden:
        assert token not in json_text
        assert token not in md_text
    assert "no comparative or ranking claim is made" in md_text
    assert "blocked and `not_run` items" in md_text
    assert report["date"] in md_text
    assert report["commit"] in md_text
    assert f"| {report['summary']['passed']} |" in md_text


def test_missing_corpus_is_reported_blocked(tmp_path: Path) -> None:
    with pytest.raises(FileNotFoundError):
        run_corpus_gates(tmp_path / "absent-corpus")
    empty = tmp_path / "empty-corpus"
    empty.mkdir()
    with pytest.raises(FileNotFoundError):
        run_corpus_gates(empty)
