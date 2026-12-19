"""Unit tests for the pure single-hunk patcher."""

from __future__ import annotations

import pytest

from app_server.git_hunk import apply_hunk, hunk_sides, split_lines


def line(kind: str, text: str) -> dict:
    return {"kind": kind, "text": text, "oldLine": None, "newLine": None}


def hunk(
    old_start: int,
    old_lines: int,
    new_start: int,
    new_lines: int,
    lines: list[dict],
    heading: str = "",
) -> dict:
    return {
        "oldStart": old_start,
        "oldLines": old_lines,
        "newStart": new_start,
        "newLines": new_lines,
        "heading": heading,
        "lines": lines,
    }


OLD = "".join(f"line {index}\n" for index in range(1, 11))
HUNK_0 = hunk(
    1,
    3,
    1,
    3,
    [
        line("context", "line 1"),
        line("deletion", "line 2"),
        line("addition", "LINE 2"),
        line("context", "line 3"),
    ],
)
HUNK_1 = hunk(
    7,
    3,
    7,
    3,
    [
        line("context", "line 7"),
        line("deletion", "line 8"),
        line("addition", "LINE 8"),
        line("context", "line 9"),
    ],
)
NEW_BOTH = OLD.replace("line 2\n", "LINE 2\n").replace("line 8\n", "LINE 8\n")
NEW_0 = OLD.replace("line 2\n", "LINE 2\n")


def test_forward_accept_changes_only_the_selected_hunk():
    updated, changed = apply_hunk(OLD, HUNK_0, "accept")
    assert changed is True
    assert updated == NEW_0
    assert "line 8" in updated


def test_reverse_reject_changes_only_the_selected_hunk():
    updated, changed = apply_hunk(NEW_BOTH, HUNK_0, "reject")
    assert changed is True
    assert updated == OLD.replace("line 8\n", "LINE 8\n")
    assert "LINE 8" in updated


def test_no_op_accept_on_new_side_and_reject_on_old_side():
    assert apply_hunk(NEW_BOTH, HUNK_0, "accept") == (NEW_BOTH, False)
    assert apply_hunk(OLD, HUNK_0, "reject") == (OLD, False)


def test_accept_then_reject_restores_exact_bytes():
    accepted, _ = apply_hunk(OLD, HUNK_1, "accept")
    reverted, changed = apply_hunk(accepted, HUNK_1, "reject")
    assert changed is True
    assert reverted == OLD


def test_crlf_and_no_final_newline_are_preserved():
    crlf_old = "a\r\nb\r\nc\r\n"
    crlf_hunk = hunk(
        2,
        1,
        2,
        1,
        [line("deletion", "b\r"), line("addition", "B\r")],
    )
    accepted, changed = apply_hunk(crlf_old, crlf_hunk, "accept")
    assert changed is True
    assert accepted == "a\r\nB\r\nc\r\n"
    reverted, _ = apply_hunk(accepted, crlf_hunk, "reject")
    assert reverted == crlf_old

    bare_old = "a\nb"
    bare_hunk = hunk(
        2,
        1,
        2,
        1,
        [line("deletion", "b"), line("addition", "B")],
    )
    accepted, changed = apply_hunk(bare_old, bare_hunk, "accept")
    assert changed is True
    assert accepted == "a\nB"
    reverted, _ = apply_hunk(accepted, bare_hunk, "reject")
    assert reverted == bare_old


def test_new_file_and_empty_file_round_trip():
    new_file_hunk = hunk(
        0,
        0,
        1,
        2,
        [line("addition", "x"), line("addition", "y")],
        heading="new file",
    )
    accepted, changed = apply_hunk("", new_file_hunk, "accept")
    assert changed is True
    assert accepted == "x\ny\n"
    assert apply_hunk(accepted, new_file_hunk, "accept") == (accepted, False)
    assert apply_hunk("", new_file_hunk, "reject") == ("", False)
    reverted, changed = apply_hunk(accepted, new_file_hunk, "reject")
    assert changed is True
    assert reverted == ""


def test_new_file_without_final_newline_marker():
    new_file_hunk = hunk(
        0,
        0,
        1,
        1,
        [
            line("addition", "x"),
            line("meta", "\\ No newline at end of file"),
        ],
    )
    accepted, changed = apply_hunk("", new_file_hunk, "accept")
    assert changed is True
    assert accepted == "x"


def test_deleting_all_lines_rejects_back_to_empty():
    delete_hunk = hunk(1, 1, 0, 0, [line("deletion", "a")])
    assert apply_hunk("", delete_hunk, "accept") == ("", False)
    restored, changed = apply_hunk("", delete_hunk, "reject")
    assert changed is True
    assert restored == "a\n"


def test_stale_content_raises():
    with pytest.raises(ValueError, match="hunk no longer matches the file"):
        apply_hunk("changed elsewhere\n", HUNK_0, "accept")


def test_invalid_action_raises():
    with pytest.raises(ValueError, match="action must be"):
        apply_hunk(OLD, HUNK_0, "apply")


def test_meta_lines_are_ignored_and_meta_only_hunk_is_a_no_op():
    old_lines, new_lines = hunk_sides(
        hunk(
            1,
            1,
            1,
            1,
            [
                line("context", "a"),
                line("meta", "\\ No newline at end of file"),
            ],
        )
    )
    assert old_lines == ["a"]
    assert new_lines == ["a"]
    meta_only = hunk(1, 0, 1, 0, [line("meta", "\\ No newline at end of file")])
    assert apply_hunk("a\n", meta_only, "accept") == ("a\n", False)
    assert apply_hunk("a\n", meta_only, "reject") == ("a\n", False)


def test_split_lines_matches_upstream_rule():
    assert split_lines("") == []
    assert split_lines("a\n") == ["a"]
    assert split_lines("a\nb") == ["a", "b"]
    assert split_lines("a\n\n") == ["a", ""]
