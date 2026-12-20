"""State-detecting single-hunk patching for the desktop review surface.

``git/diff`` describes the working tree (``HEAD`` -> disk), so a hunk may
already be on disk or may still be a proposal. ``apply_hunk`` inspects the
current file content, locates the hunk by its old or new side, and rewrites
only that line range. It is deliberately pure: the RPC handler owns I/O and
revision/trust checks.
"""

from __future__ import annotations

from typing import Any


def split_lines(text: str) -> list[str]:
    """Split text exactly like the upstream git diff parser."""
    return text.removesuffix("\n").split("\n") if text else []


def hunk_sides(hunk: dict[str, Any]) -> tuple[list[str], list[str]]:
    """Return the hunk's old and new line blocks, ignoring meta lines."""
    old_lines: list[str] = []
    new_lines: list[str] = []
    for line in hunk.get("lines", ()):
        kind = line.get("kind")
        text = str(line.get("text", ""))
        if kind == "context":
            old_lines.append(text)
            new_lines.append(text)
        elif kind == "deletion":
            old_lines.append(text)
        elif kind == "addition":
            new_lines.append(text)
        elif kind == "meta":
            continue
        else:
            raise ValueError(f"unknown diff line kind: {kind!r}")
    return old_lines, new_lines


def _matches(lines: list[str], start: int, block: list[str]) -> bool:
    if start < 0 or start + len(block) > len(lines):
        return False
    return lines[start : start + len(block)] == block


def _has_no_newline_marker(hunk: dict[str, Any]) -> bool:
    return any(
        line.get("kind") == "meta"
        and "No newline at end of file" in str(line.get("text", ""))
        for line in hunk.get("lines", ())
    )


def apply_hunk(
    content: str, hunk: dict[str, Any], action: str
) -> tuple[str, bool]:
    """Apply or revert one hunk against ``content``.

    Returns ``(new_content, changed)``. ``accept`` ensures the hunk's new
    lines are present; ``reject`` ensures its old lines are present. When the
    file already matches the requested side, the content is returned
    unchanged with ``changed=False``. Raises ``ValueError`` when the hunk no
    longer matches the file.
    """
    if action not in {"accept", "reject"}:
        raise ValueError("action must be accept or reject")
    old_lines, new_lines = hunk_sides(hunk)
    lines = split_lines(content)
    old_start = max(int(hunk.get("oldStart", 0)) - 1, 0)
    new_start = max(int(hunk.get("newStart", 0)) - 1, 0)

    if _matches(lines, new_start, new_lines):
        start, block = new_start, new_lines
    elif _matches(lines, old_start, old_lines):
        start, block = old_start, old_lines
    else:
        raise ValueError("hunk no longer matches the file")

    target = new_lines if action == "accept" else old_lines
    if block == target:
        return content, False

    result = lines[:start] + target + lines[start + len(block) :]
    if not result:
        return "", True
    if content:
        trailing_newline = content.endswith("\n")
    else:
        # An empty file has no convention of its own; the absence of a
        # "No newline at end of file" marker means the target side is newline
        # terminated.
        trailing_newline = not _has_no_newline_marker(hunk)
    new_content = "\n".join(result) + ("\n" if trailing_newline else "")
    return new_content, new_content != content
