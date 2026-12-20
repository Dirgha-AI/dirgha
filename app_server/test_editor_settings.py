"""Tests for the desktop `editor` settings root schema and persistence."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from app_server.editor_settings import (
    DEFAULT_EDITOR_SETTINGS,
    EditorSettingsError,
    default_editor_settings,
    merge_editor_settings,
    validate_editor_patch,
)


def test_defaults_are_off_for_both_editor_modes():
    defaults = default_editor_settings()
    assert defaults == DEFAULT_EDITOR_SETTINGS
    assert defaults["inlineCompletions"]["enabled"] is False
    assert defaults["nextEdit"]["enabled"] is False
    defaults["inlineCompletions"]["enabled"] = True
    assert default_editor_settings()["inlineCompletions"]["enabled"] is False


def test_accepts_inline_and_next_edit_patches_with_defaults():
    assert validate_editor_patch({"inlineCompletions": {"enabled": True}}) == {
        "inlineCompletions": {"enabled": True}
    }
    assert validate_editor_patch({"nextEdit": {"enabled": True}}) == {
        "nextEdit": {"enabled": True}
    }
    merged = merge_editor_settings(
        DEFAULT_EDITOR_SETTINGS,
        {"inlineCompletions": {"enabled": True, "maxTokens": 128}},
    )
    assert merged["inlineCompletions"] == {
        "enabled": True,
        "debounceMs": 120,
        "latencyBudgetMs": 800,
        "maxTokens": 128,
    }
    assert merged["nextEdit"] == {"enabled": False, "latencyBudgetMs": 800}


@pytest.mark.parametrize(
    "patch, message",
    [
        ({"unknown": True}, "unsupported editor field"),
        ({"inlineCompletions": {"mystery": 1}}, "unsupported editor.inlineCompletions field"),
        ({"nextEdit": {"mystery": 1}}, "unsupported editor.nextEdit field"),
        ({"inlineCompletions": {"enabled": "yes"}}, "must be a boolean"),
        ({"inlineCompletions": {"debounceMs": 5000}}, "between 0 and 2000"),
        ({"inlineCompletions": {"latencyBudgetMs": 50}}, "between 100 and 5000"),
        ({"inlineCompletions": {"maxTokens": 0}}, "between 1 and 512"),
        ({"nextEdit": {"latencyBudgetMs": 99}}, "between 100 and 5000"),
        ({"nextEdit": None}, "must be an object"),
    ],
)
def test_unknown_keys_and_bad_values_rejected(patch, message):
    with pytest.raises(EditorSettingsError, match=message):
        validate_editor_patch(patch)


def test_upstream_settings_round_trip_and_reject_unknown(tmp_path):
    pytest.importorskip("mcp")
    from app_server._upstream.core.application.config_store import ConfigStore
    from app_server._upstream.core.application.errors import InvalidArgumentError
    from app_server._upstream.core.application.settings_service import SettingsService

    config_path = tmp_path / "deepcode_config.json"
    service = SettingsService(store=ConfigStore(config_path))
    settings = service.read()
    assert settings["editor"]["inlineCompletions"]["enabled"] is False
    assert settings["editor"]["nextEdit"]["enabled"] is False

    updated = service.update(
        {
            "editor": {
                "inlineCompletions": {
                    "enabled": True,
                    "debounceMs": 50,
                    "latencyBudgetMs": 400,
                    "maxTokens": 32,
                },
                "nextEdit": {"enabled": True, "latencyBudgetMs": 600},
            }
        },
        scope="user",
    )
    assert updated["editor"]["inlineCompletions"]["enabled"] is True
    assert updated["editor"]["inlineCompletions"]["maxTokens"] == 32
    assert updated["editor"]["nextEdit"]["enabled"] is True

    stored = json.loads(config_path.read_text(encoding="utf-8"))
    assert stored["editor"]["inlineCompletions"]["enabled"] is True
    assert stored["editor"]["nextEdit"]["enabled"] is True

    reread = SettingsService(store=ConfigStore(config_path)).read()
    assert reread["editor"]["nextEdit"]["enabled"] is True

    with pytest.raises(InvalidArgumentError, match="unsupported editor field"):
        service.update({"editor": {"bogus": True}}, scope="user")
    with pytest.raises(InvalidArgumentError, match="unsupported editor.inlineCompletions field"):
        service.update(
            {"editor": {"inlineCompletions": {"bogus": True}}}, scope="user"
        )
    with pytest.raises(InvalidArgumentError):
        service.update(
            {"editor": {"inlineCompletions": {"maxTokens": 999}}}, scope="user"
        )
