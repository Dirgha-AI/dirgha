"""Keybinding overrides persist in the user config through settings/update."""

import json

import pytest

pytest.importorskip("mcp")
pytest.importorskip("pydantic")

from app_server._upstream.core.application.config_store import ConfigStore
from app_server._upstream.core.application.errors import InvalidArgumentError
from app_server._upstream.core.application.settings_service import SettingsService


def test_keybindings_round_trip_and_replace_semantics(tmp_path):
    path = tmp_path / "deepcode_config.json"
    service = SettingsService(store=ConfigStore(path))
    assert service.read()["keybindings"] == {}

    updated = service.update(
        {"keybindings": {"palette.open": "Mod+Shift+P"}}, scope="user"
    )
    assert updated["keybindings"] == {"palette.open": "Mod+Shift+P"}
    assert json.loads(path.read_text(encoding="utf-8"))["keybindings"] == {
        "palette.open": "Mod+Shift+P"
    }

    # Reload from disk through a fresh service.
    reread = SettingsService(store=ConfigStore(path)).read()
    assert reread["keybindings"] == {"palette.open": "Mod+Shift+P"}

    # The map is replaced, so removing an override actually drops the key.
    cleared = service.update({"keybindings": {}}, scope="user")
    assert cleared["keybindings"] == {}
    assert json.loads(path.read_text(encoding="utf-8"))["keybindings"] == {}


def test_keybindings_validation_and_user_scope(tmp_path):
    service = SettingsService(store=ConfigStore(tmp_path / "deepcode_config.json"))
    with pytest.raises(InvalidArgumentError):
        service.update({"keybindings": {"palette.open": 1}})
    with pytest.raises(InvalidArgumentError):
        service.update({"keybindings": {"": "Mod+K"}})
    with pytest.raises(InvalidArgumentError):
        service.update(
            {"keybindings": {"palette.open": "Mod+K"}}, scope="project"
        )
