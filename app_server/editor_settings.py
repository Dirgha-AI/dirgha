"""Dependency-free schema validation for the desktop `editor` settings root.

The runtime's ``settings/update`` handler persists this root in the user
config. Keeping the schema here (rather than only in a Pydantic model) gives a
small, import-light validator with exact unknown-key messages and fail-closed
range checks; the upstream settings model mirrors the same fields and defaults.
"""

from __future__ import annotations

from copy import deepcopy
from typing import Any

EDITOR_FIELDS = frozenset({"inlineCompletions", "nextEdit"})
INLINE_COMPLETION_FIELDS = frozenset(
    {"enabled", "debounceMs", "latencyBudgetMs", "maxTokens"}
)
NEXT_EDIT_FIELDS = frozenset({"enabled", "latencyBudgetMs"})

DEFAULT_EDITOR_SETTINGS: dict[str, Any] = {
    "inlineCompletions": {
        "enabled": False,
        "debounceMs": 120,
        "latencyBudgetMs": 800,
        "maxTokens": 64,
    },
    "nextEdit": {
        "enabled": False,
        "latencyBudgetMs": 800,
    },
}


class EditorSettingsError(ValueError):
    """Raised when an editor settings patch violates the schema."""


def default_editor_settings() -> dict[str, Any]:
    return deepcopy(DEFAULT_EDITOR_SETTINGS)


def _require_object(value: Any, name: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise EditorSettingsError(f"{name} must be an object")
    return value


def _require_keys(value: dict[str, Any], allowed: frozenset[str], name: str) -> None:
    unknown = set(value) - allowed
    if unknown:
        raise EditorSettingsError(
            f"unsupported {name} field(s): {', '.join(sorted(unknown))}"
        )


def _require_bool(value: Any, name: str) -> bool:
    if not isinstance(value, bool):
        raise EditorSettingsError(f"{name} must be a boolean")
    return value


def _require_int(value: Any, name: str, low: int, high: int) -> int:
    if isinstance(value, bool) or not isinstance(value, int):
        raise EditorSettingsError(f"{name} must be an integer")
    if value < low or value > high:
        raise EditorSettingsError(f"{name} must be between {low} and {high}")
    return value


def validate_editor_patch(value: Any) -> dict[str, Any]:
    """Validate an `editor` settings patch and return normalised values.

    Unknown roots, sub-roots and fields are rejected with a clear message;
    missing fields are omitted so a partial patch merges with defaults.
    """
    editor = _require_object(value, "editor")
    _require_keys(editor, EDITOR_FIELDS, "editor")
    normalized: dict[str, Any] = {}
    if "inlineCompletions" in editor:
        inline = _require_object(
            editor["inlineCompletions"], "editor.inlineCompletions"
        )
        _require_keys(
            inline, INLINE_COMPLETION_FIELDS, "editor.inlineCompletions"
        )
        clean: dict[str, Any] = {}
        if "enabled" in inline:
            clean["enabled"] = _require_bool(
                inline["enabled"], "editor.inlineCompletions.enabled"
            )
        if "debounceMs" in inline:
            clean["debounceMs"] = _require_int(
                inline["debounceMs"],
                "editor.inlineCompletions.debounceMs",
                0,
                2000,
            )
        if "latencyBudgetMs" in inline:
            clean["latencyBudgetMs"] = _require_int(
                inline["latencyBudgetMs"],
                "editor.inlineCompletions.latencyBudgetMs",
                100,
                5000,
            )
        if "maxTokens" in inline:
            clean["maxTokens"] = _require_int(
                inline["maxTokens"],
                "editor.inlineCompletions.maxTokens",
                1,
                512,
            )
        normalized["inlineCompletions"] = clean
    if "nextEdit" in editor:
        next_edit = _require_object(editor["nextEdit"], "editor.nextEdit")
        _require_keys(next_edit, NEXT_EDIT_FIELDS, "editor.nextEdit")
        clean_next: dict[str, Any] = {}
        if "enabled" in next_edit:
            clean_next["enabled"] = _require_bool(
                next_edit["enabled"], "editor.nextEdit.enabled"
            )
        if "latencyBudgetMs" in next_edit:
            clean_next["latencyBudgetMs"] = _require_int(
                next_edit["latencyBudgetMs"],
                "editor.nextEdit.latencyBudgetMs",
                100,
                5000,
            )
        normalized["nextEdit"] = clean_next
    return normalized


def merge_editor_settings(
    current: Any, patch: Any
) -> dict[str, Any]:
    """Merge one validated editor patch over current settings with defaults."""
    merged = default_editor_settings()
    if isinstance(current, dict):
        try:
            current_valid = validate_editor_patch(current)
        except EditorSettingsError:
            current_valid = {}
        for section, values in current_valid.items():
            merged[section].update(values)
    for section, values in validate_editor_patch(patch).items():
        merged[section].update(values)
    return merged
