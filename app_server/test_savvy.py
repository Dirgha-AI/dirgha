"""Tests for the local Savvy preference bridge (desktop RPC)."""

from __future__ import annotations

import io
import json
import os
from pathlib import Path

import pytest

from app_server import AppServer, ArtifactStore
from app_server import savvy


@pytest.fixture()
def store(tmp_path):
    return ArtifactStore(tmp_path / "artifacts")


@pytest.fixture()
def home(tmp_path, monkeypatch):
    home_dir = tmp_path / "home"
    home_dir.mkdir()
    monkeypatch.setenv("HOME", str(home_dir))
    # Windows resolves ~ from USERPROFILE, not HOME (Path.home()).
    monkeypatch.setenv("USERPROFILE", str(home_dir))
    monkeypatch.delenv("SAVVY_BIN", raising=False)
    monkeypatch.setenv("PATH", str(tmp_path / "empty-bin"))
    return home_dir


def make_executable(path: Path) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    path.chmod(0o755)
    return path


# -- detection (never executes anything) ------------------------------------


def test_savvy_bin_override_is_authoritative(tmp_path):
    binary = make_executable(tmp_path / "bin" / "savvy")
    detected = savvy.detect_savvy(
        env={"SAVVY_BIN": str(binary), "PATH": ""}, platform="linux"
    )
    assert detected == {
        "installed": True,
        "command": str(binary),
        "source": "env",
    }


def test_broken_savvy_bin_does_not_fall_back_to_path(tmp_path):
    make_executable(tmp_path / "bin" / "savvy")
    detected = savvy.detect_savvy(
        env={"SAVVY_BIN": str(tmp_path / "missing"), "PATH": str(tmp_path / "bin")},
        platform="linux",
    )
    assert detected == {"installed": False, "command": None, "source": None}


def test_path_scan_finds_savvy_without_running_it(tmp_path):
    empty = tmp_path / "empty"
    empty.mkdir()
    binary = make_executable(tmp_path / "bin" / "savvy")
    detected = savvy.detect_savvy(
        env={"PATH": os.pathsep.join([str(empty), str(tmp_path / "bin")])},
        platform="linux",
    )
    assert detected == {
        "installed": True,
        "command": str(binary),
        "source": "path",
    }


def test_windows_path_scan_looks_for_exe(tmp_path):
    binary = make_executable(tmp_path / "bin" / "savvy.exe")
    detected = savvy.detect_savvy(
        env={"PATH": str(tmp_path / "bin")}, platform="win32"
    )
    assert detected == {
        "installed": True,
        "command": str(binary),
        "source": "path",
    }


def test_missing_path_reports_not_installed(tmp_path):
    detected = savvy.detect_savvy(
        env={"PATH": str(tmp_path / "nowhere")}, platform="linux"
    )
    assert detected == {"installed": False, "command": None, "source": None}


# -- reading the opt-in flag ------------------------------------------------


@pytest.mark.parametrize(
    "body",
    [
        None,
        {},
        {"model": "x"},
        {"savvy": {}},
        {"savvy": {"enabled": False}},
        {"savvy": {"enabled": "true"}},
        {"savvy": {"enabled": 1}},
        {"savvy": []},
        {"savvy": None},
        [],
    ],
)
def test_read_defaults_to_false(tmp_path, body):
    path = tmp_path / "config.json"
    if body is not None:
        path.write_text(json.dumps(body), encoding="utf-8")
    assert savvy.read_savvy_enabled(path) is False


def test_read_malformed_is_false(tmp_path):
    path = tmp_path / "config.json"
    path.write_text("{not json", encoding="utf-8")
    assert savvy.read_savvy_enabled(path) is False


def test_read_true_only_for_exact_true(tmp_path):
    path = tmp_path / "config.json"
    path.write_text(json.dumps({"savvy": {"enabled": True}}), encoding="utf-8")
    assert savvy.read_savvy_enabled(path) is True


# -- writing the opt-in flag ------------------------------------------------


def test_write_preserves_other_keys_and_savvy_siblings(tmp_path):
    path = tmp_path / "config.json"
    path.write_text(
        json.dumps(
            {
                "model": "deepseek/deepseek-v4.1-flash-1214",
                "providers": {"openai": {"apiKey": "sk-test"}},
                "savvy": {"enabled": False, "note": "keep"},
            }
        ),
        encoding="utf-8",
    )
    warning = savvy.write_savvy_enabled(True, path)
    assert warning is None
    written = json.loads(path.read_text(encoding="utf-8"))
    assert written["savvy"] == {"enabled": True, "note": "keep"}
    assert written["model"] == "deepseek/deepseek-v4.1-flash-1214"
    assert written["providers"] == {"openai": {"apiKey": "sk-test"}}
    assert savvy.read_savvy_enabled(path) is True


def test_write_malformed_rewrites_with_warning(tmp_path):
    path = tmp_path / "config.json"
    path.write_text("{broken", encoding="utf-8")
    warning = savvy.write_savvy_enabled(True, path)
    assert warning is not None and "malformed" in warning
    assert json.loads(path.read_text(encoding="utf-8")) == {
        "savvy": {"enabled": True}
    }


def test_write_creates_parent_directory_and_private_file(tmp_path):
    path = tmp_path / "fresh" / ".dirgha" / "config.json"
    assert savvy.write_savvy_enabled(True, path) is None
    assert savvy.read_savvy_enabled(path) is True
    if os.name != "nt":
        assert path.stat().st_mode & 0o777 == 0o600


def test_disable_is_idempotent(tmp_path):
    path = tmp_path / "config.json"
    assert savvy.write_savvy_enabled(False, path) is None
    assert savvy.write_savvy_enabled(False, path) is None
    assert json.loads(path.read_text(encoding="utf-8")) == {
        "savvy": {"enabled": False}
    }


# -- status -----------------------------------------------------------------


def test_status_hint_when_enabled_but_missing(home, tmp_path):
    config = home / ".dirgha" / "config.json"
    savvy.write_savvy_enabled(True, config)
    status = savvy.get_savvy_status(
        config_path=config, env={"PATH": str(tmp_path / "nowhere")}, platform="linux"
    )
    assert status["enabled"] is True
    assert status["installed"] is False
    assert status["hint"] is not None
    assert "pip install dirgha-savvy" in status["hint"]
    assert status["warning"] is None


def test_set_enabled_returns_fresh_status_and_warning(home):
    config = home / ".dirgha" / "config.json"
    config.parent.mkdir(parents=True, exist_ok=True)
    config.write_text("{bad", encoding="utf-8")
    status = savvy.set_savvy_enabled(
        True, config_path=config, env={"PATH": ""}, platform="linux"
    )
    assert status["enabled"] is True
    assert status["warning"] is not None
    assert status["configPath"] == str(config)


# -- RPC dispatch -----------------------------------------------------------


def test_server_dispatches_savvy_status_and_set_enabled(store, home):
    server = AppServer(store, io.StringIO(), enable_upstream=False)

    read = server.handle_request(
        {"jsonrpc": "2.0", "id": 1, "method": "savvy/status", "params": {}}
    )
    assert "result" in read
    assert read["result"]["enabled"] is False
    assert read["result"]["configPath"] == str(home / ".dirgha" / "config.json")

    written = server.handle_request(
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "savvy/set-enabled",
            "params": {"enabled": True},
        }
    )
    assert written["result"]["enabled"] is True
    assert savvy.read_savvy_enabled(home / ".dirgha" / "config.json") is True

    read_again = server.handle_request(
        {"jsonrpc": "2.0", "id": 3, "method": "savvy/status", "params": {}}
    )
    assert read_again["result"]["enabled"] is True


def test_server_rejects_non_boolean_enabled(store, home):
    server = AppServer(store, io.StringIO(), enable_upstream=False)
    response = server.handle_request(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "savvy/set-enabled",
            "params": {"enabled": "yes"},
        }
    )
    assert response["error"]["code"] == -32602
    assert "boolean" in response["error"]["message"]
    assert not (home / ".dirgha" / "config.json").exists()
