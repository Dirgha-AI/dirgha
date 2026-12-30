"""Codegen lab: generated candidates scored by the sealed evaluator.

Against ``examples/medical-evidence`` (direction=maximize, conformance
baseline 1.0, broken control 0.0).

Placement note: the baseline ``program_0/main.py`` resolves the corpus as
``Path(__file__).parent.parent / "corpus.jsonl"``, so a verbatim copy of it
only scores 1.0 when its program dir is a direct child of the task root
(like ``program_0/`` itself). Tests therefore place candidates in a
temporary direct child of the task dir (cleaned up afterwards), or pass
the task dir itself as ``run_generation``'s ``work_dir``.
"""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

import pytest

from dirgha_science.labs.codegen import (
    CodegenRefused,
    generate_candidate,
    run_generation,
    score_candidate,
)
from dirgha_science.task import check_conformance, load_task

REPO_ROOT = Path(__file__).resolve().parents[2]
TASK_DIR = REPO_ROOT / "examples" / "medical-evidence"
BASELINE_SRC = (TASK_DIR / "program_0" / "main.py").read_text(encoding="utf-8")
BROKEN_SRC = (TASK_DIR / "broken_program" / "main.py").read_text(encoding="utf-8")


def _direct_child_of_task() -> tempfile.TemporaryDirectory:
    """Temp program dir directly under the task root (see module docstring)."""
    return tempfile.TemporaryDirectory(dir=TASK_DIR, prefix=".codegen-test-")


def test_baseline_candidate_scores_like_conformance_baseline() -> None:
    baseline = check_conformance(load_task(TASK_DIR)).baseline_score
    assert baseline == pytest.approx(1.0)
    with _direct_child_of_task() as td:
        dest = Path(td)
        written = generate_candidate(TASK_DIR, BASELINE_SRC, dest)
        assert written == dest / "main.py"
        assert written.read_text(encoding="utf-8") == BASELINE_SRC
        # Generation writes main.py only; nothing else is copied.
        assert [p.name for p in dest.iterdir()] == ["main.py"]
        score = score_candidate(TASK_DIR, written)
    assert score == pytest.approx(1.0)
    assert score == pytest.approx(baseline)


def test_broken_candidate_scores_below_baseline(tmp_path) -> None:
    with _direct_child_of_task() as td:
        dest = Path(td)
        generate_candidate(TASK_DIR, BROKEN_SRC, dest)
        # score_candidate also accepts the program dir itself.
        score = score_candidate(TASK_DIR, dest)
    assert score == pytest.approx(0.0)
    assert score < 1.0


@pytest.mark.parametrize(
    "source",
    [
        "import os\nprint(os.getcwd())\n",
        "import subprocess\nprint(subprocess.run(['true']))\n",
        "import socket\nprint(socket.gethostname())\n",
        "data = open('secret.txt').read()\nprint(data)\n",
    ],
)
def test_denylisted_source_is_refused_and_writes_nothing(source, tmp_path) -> None:
    dest = tmp_path / "candidate"
    with pytest.raises(CodegenRefused):
        generate_candidate(TASK_DIR, source, dest)
    assert not (dest / "main.py").exists()


def test_run_generation_refuses_denylisted_batch_without_partial_writes(tmp_path) -> None:
    work = tmp_path / "work"
    with pytest.raises(CodegenRefused):
        run_generation(
            TASK_DIR,
            {"good": "print('ok')\n", "bad": "import os\n"},
            work,
        )
    assert not (work / "good" / "main.py").exists()


def test_dest_outside_work_dir_is_refused(tmp_path) -> None:
    work = tmp_path / "work"
    outside = tmp_path / "outside"
    with pytest.raises(CodegenRefused):
        generate_candidate(TASK_DIR, "print('ok')\n", outside, work_dir=work)
    assert not (outside / "main.py").exists()


@pytest.mark.parametrize("name", ["../escape", "..", "/absolute-escape", ""])
def test_run_generation_refuses_names_escaping_work_dir(name, tmp_path) -> None:
    work = tmp_path / "work"
    with pytest.raises(CodegenRefused):
        run_generation(TASK_DIR, {name: "print('ok')\n"}, work)
    assert not (tmp_path / "escape" / "main.py").exists()
    assert not (tmp_path / "absolute-escape" / "main.py").exists()


def test_run_generation_sorts_by_score_desc_then_name() -> None:
    # work_dir is the task root so each candidate dir is a direct child of
    # it, matching program_0/'s corpus lookup (see module docstring).
    sources = {
        "zz-broken": BROKEN_SRC,
        "aa-baseline": BASELINE_SRC,
        "mm-broken": BROKEN_SRC,
    }
    try:
        results = run_generation(TASK_DIR, sources, TASK_DIR)
        assert [r["name"] for r in results] == [
            "aa-baseline",
            "mm-broken",
            "zz-broken",
        ]
        assert results[0]["score"] == pytest.approx(1.0)
        assert results[1]["score"] == pytest.approx(0.0)
        assert results[2]["score"] == pytest.approx(0.0)
        for name in sources:
            assert (TASK_DIR / name / "main.py").is_file()
    finally:
        for name in sources:
            shutil.rmtree(TASK_DIR / name, ignore_errors=True)


def test_generate_with_missing_task_writes_nothing(tmp_path) -> None:
    dest = tmp_path / "candidate"
    with pytest.raises(FileNotFoundError):
        generate_candidate(tmp_path / "no-such-task", "print('ok')\n", dest)
    assert not (dest / "main.py").exists()
