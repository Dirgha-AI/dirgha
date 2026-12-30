"""Parity dry-run harness: one offline report over the PARITY-PLAN matrix."""

from __future__ import annotations

import json
from collections import Counter
from pathlib import Path

import pytest

from dirgha_science.labs.parity import run_parity_dryrun

REPO_ROOT = Path(__file__).resolve().parents[2]
FIXED_STAMP = "2026-12-15T00:00:00Z"

# Rows the harness executes offline (see labs/parity.py _EXECUTED).
KEY_PASS_ROWS = {1, 2, 8, 9, 13, 14, 15, 16, 22, 23, 26, 29, 30}
BLOCKED_ROWS = {12, 20, 21, 27, 28, 31}


@pytest.fixture(scope="module")
def report() -> dict:
    return run_parity_dryrun(REPO_ROOT, generated_at=FIXED_STAMP)


def _by_id(report: dict) -> dict[int, dict]:
    return {row["id"]: row for row in report["rows"]}


def test_generated_at_uses_injected_clock(report) -> None:
    assert report["generated_at"] == FIXED_STAMP


def test_row_ids_cover_matrix(report) -> None:
    ids = [row["id"] for row in report["rows"]]
    assert len(ids) >= 25  # spec floor; harness covers the full matrix
    assert ids == list(range(1, 32))


def test_summary_counts_are_consistent(report) -> None:
    summary = report["summary"]
    statuses = Counter(row["status"] for row in report["rows"])
    assert set(statuses) <= {"pass", "fail", "blocked", "not_run"}
    assert summary["total"] == len(report["rows"]) == 31
    assert summary["pass"] == statuses.get("pass", 0)
    assert summary["fail"] == statuses.get("fail", 0)
    assert summary["blocked"] == statuses.get("blocked", 0)
    assert summary["not_run"] == statuses.get("not_run", 0)
    assert (
        summary["pass"] + summary["fail"]
        + summary["blocked"] + summary["not_run"]
        == summary["total"]
    )


def test_output_shape_is_exact_and_json_serialisable(report) -> None:
    assert set(report) == {"generated_at", "rows", "summary"}
    assert set(report["summary"]) == {"pass", "fail", "blocked", "not_run", "total"}
    for row in report["rows"]:
        assert set(row) == {"id", "capability", "status", "detail"}
        assert isinstance(row["capability"], str) and row["capability"]
        assert isinstance(row["detail"], str) and row["detail"]
    json.dumps(report)  # must not raise


def test_key_rows_pass(report) -> None:
    rows = _by_id(report)
    for row_id in sorted(KEY_PASS_ROWS):
        assert rows[row_id]["status"] == "pass", rows[row_id]


def test_key_row_details_carry_the_measured_values(report) -> None:
    rows = _by_id(report)
    assert rows[1]["detail"].startswith("circpack-mini: passed=True")
    assert "kept=8/8" in rows[13]["detail"]
    assert "median_survival=9.0" in rows[23]["detail"]
    assert "mean=7.000000" in rows[22]["detail"]
    assert "score=1.000000" in rows[16]["detail"]
    assert "0 violations" in rows[26]["detail"]
    assert "unsigned_dev_not_trusted" in rows[29]["detail"]
    assert "placement_prohibited" in rows[8]["detail"]
    assert "pinned replication corpus" in rows[30]["detail"]
    assert "baseline_pass=3/3" in rows[30]["detail"]


def test_blocked_rows_carry_reasons(report) -> None:
    rows = _by_id(report)
    for row_id in sorted(BLOCKED_ROWS):
        assert rows[row_id]["status"] == "blocked", rows[row_id]
        assert rows[row_id]["detail"].startswith("blocked:")
    assert "credentials" in rows[27]["detail"]
    assert "MONAI" in rows[20]["detail"]
    assert "rejected by decision" in rows[31]["detail"]


def test_deterministic_modulo_timestamp(report) -> None:
    again = run_parity_dryrun(REPO_ROOT, generated_at=FIXED_STAMP)
    assert again == report


def test_wrong_root_reports_rows_instead_of_crashing(tmp_path) -> None:
    result = run_parity_dryrun(tmp_path, generated_at=FIXED_STAMP)
    assert [row["id"] for row in result["rows"]] == list(range(1, 32))
    assert result["summary"]["total"] == 31
    json.dumps(result)


def test_default_timestamp_is_iso_utc(tmp_path) -> None:
    result = run_parity_dryrun(tmp_path)
    stamp = result["generated_at"]
    assert stamp.endswith("Z") and "T" in stamp
