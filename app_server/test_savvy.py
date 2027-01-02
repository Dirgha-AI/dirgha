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
        config_path=tmp_path / "no-config.json",
    )
    assert detected == {
        "installed": True,
        "command": str(binary),
        "source": "path",
    }


def test_windows_path_scan_looks_for_exe(tmp_path):
    binary = make_executable(tmp_path / "bin" / "savvy.exe")
    detected = savvy.detect_savvy(
        env={"PATH": str(tmp_path / "bin")},
        platform="win32",
        config_path=tmp_path / "no-config.json",
    )
    assert detected == {
        "installed": True,
        "command": str(binary),
        "source": "path",
    }


def test_missing_path_reports_not_installed(tmp_path):
    detected = savvy.detect_savvy(
        env={"PATH": str(tmp_path / "nowhere")},
        platform="linux",
        config_path=tmp_path / "no-config.json",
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


# -- savvy.bin recorded in config -------------------------------------------


def test_detect_uses_recorded_savvy_bin_when_path_is_empty(tmp_path):
    binary = make_executable(tmp_path / "venv" / "bin" / "savvy")
    config = tmp_path / "config.json"
    config.write_text(json.dumps({"savvy": {"bin": str(binary)}}), encoding="utf-8")
    detected = savvy.detect_savvy(
        env={"PATH": str(tmp_path / "empty")}, platform="linux", config_path=config
    )
    assert detected == {"installed": True, "command": str(binary), "source": "config"}


def test_detect_falls_through_when_recorded_savvy_bin_is_stale(tmp_path):
    binary = make_executable(tmp_path / "bin" / "savvy")
    config = tmp_path / "config.json"
    config.write_text(
        json.dumps({"savvy": {"bin": str(tmp_path / "gone" / "savvy")}}),
        encoding="utf-8",
    )
    detected = savvy.detect_savvy(
        env={"PATH": str(tmp_path / "bin")}, platform="linux", config_path=config
    )
    assert detected == {"installed": True, "command": str(binary), "source": "path"}


def test_detect_keeps_savvy_bin_env_authoritative_over_config(tmp_path):
    recorded = make_executable(tmp_path / "recorded-savvy")
    override = make_executable(tmp_path / "override-savvy")
    config = tmp_path / "config.json"
    config.write_text(json.dumps({"savvy": {"bin": str(recorded)}}), encoding="utf-8")
    detected = savvy.detect_savvy(
        env={"SAVVY_BIN": str(override), "PATH": ""},
        platform="linux",
        config_path=config,
    )
    assert detected == {"installed": True, "command": str(override), "source": "env"}


# -- one-step setup bridge --------------------------------------------------


def test_resolve_dirgha_cli_prefers_explicit_path(tmp_path):
    cli = make_executable(tmp_path / "dirgha")
    resolved = savvy.resolve_dirgha_cli(
        env={"DIRGHA_CLI_PATH": str(cli)},
        frozen=False,
        which=lambda name: None,
        repo_root=tmp_path,
    )
    assert resolved == [str(cli)]


def test_resolve_dirgha_cli_runs_explicit_mjs_through_node(tmp_path):
    script = tmp_path / "bin" / "dirgha.mjs"
    script.parent.mkdir(parents=True)
    script.write_text("", encoding="utf-8")
    resolved = savvy.resolve_dirgha_cli(
        env={"DIRGHA_CLI_PATH": str(script)},
        frozen=False,
        which=lambda name: "/usr/bin/node" if name == "node" else None,
        repo_root=tmp_path,
    )
    assert resolved == ["/usr/bin/node", str(script)]


def test_resolve_dirgha_cli_finds_bundled_copy_beside_frozen_sidecar(tmp_path):
    sidecar = tmp_path / "app-server" / "dirgha-app-server"
    sidecar.parent.mkdir(parents=True)
    sidecar.write_text("", encoding="utf-8")
    bundled = make_executable(sidecar.parent / ("dirgha.exe" if os.name == "nt" else "dirgha"))
    resolved = savvy.resolve_dirgha_cli(
        env={},
        frozen=True,
        executable=sidecar,
        which=lambda name: None,
        repo_root=tmp_path,
    )
    assert resolved == [str(bundled)]


def test_resolve_dirgha_cli_falls_back_to_repo_checkout_via_node(tmp_path):
    script = tmp_path / "bin" / "dirgha.mjs"
    script.parent.mkdir(parents=True)
    script.write_text("", encoding="utf-8")
    resolved = savvy.resolve_dirgha_cli(
        env={},
        frozen=False,
        which=lambda name: "/usr/bin/node" if name == "node" else None,
        repo_root=tmp_path,
    )
    assert resolved == ["/usr/bin/node", str(script)]


def test_resolve_dirgha_cli_returns_none_when_nothing_exists(tmp_path):
    assert (
        savvy.resolve_dirgha_cli(
            env={}, frozen=False, which=lambda name: None, repo_root=tmp_path
        )
        is None
    )


def _completed(stdout: str, stderr: str = "", code: int = 0):
    import subprocess

    return subprocess.CompletedProcess(
        args=["dirgha"], returncode=code, stdout=stdout, stderr=stderr
    )


def _report(ok: bool = True) -> dict:
    return {
        "ok": ok,
        "dryRun": False,
        "model": "ui-tars-1.5-7b",
        "baseUrl": "http://127.0.0.1:8000/v1",
        "engine": {
            "installed": True,
            "command": "/usr/local/bin/savvy",
            "source": "path",
            "installedNow": False,
        },
        "enabled": True,
        "steps": [
            {"id": "engine", "status": "pass", "detail": "found", "hint": None},
            {"id": "model", "status": "pass", "detail": "profile", "hint": None},
            {"id": "enable", "status": "pass", "detail": "enabled", "hint": None},
            {"id": "smoke", "status": "pass", "detail": "ok", "hint": None},
        ],
        "nextSteps": ["Check the engine: dirgha computer status --json"],
    }


def test_run_savvy_setup_builds_argv_and_unwraps_envelope():
    calls: list[tuple[list[str], float]] = []

    def runner(argv, timeout):
        calls.append((argv, timeout))
        return _completed("log line\n" + json.dumps({"ok": True, "data": _report()}) + "\n")

    result = savvy.run_savvy_setup(
        {
            "model": "qwen3-vl-4b",
            "baseUrl": "http://127.0.0.1:9000/v1",
            "apiKeyEnv": "SAVVY_API_KEY",
            "dryRun": True,
        },
        cli=["/usr/bin/dirgha"],
        runner=runner,
    )
    assert result["ok"] is True
    assert result["steps"][0]["id"] == "engine"
    argv, timeout = calls[0]
    assert argv == [
        "/usr/bin/dirgha",
        "computer",
        "setup",
        "--json",
        "--model",
        "qwen3-vl-4b",
        "--base-url",
        "http://127.0.0.1:9000/v1",
        "--api-key-env",
        "SAVVY_API_KEY",
        "--dry-run",
    ]
    assert timeout == savvy.SAVVY_SETUP_TIMEOUT_SECONDS


def test_run_savvy_setup_returns_incomplete_report_without_raising():
    report = _report(ok=False)
    report["steps"][0] = {
        "id": "engine",
        "status": "fail",
        "detail": "pip install dirgha-savvy failed",
        "hint": "install Python 3.11+",
    }
    result = savvy.run_savvy_setup(
        {},
        cli=["dirgha"],
        runner=lambda argv, timeout: _completed(json.dumps({"ok": True, "data": report}), code=1),
    )
    assert result["ok"] is False
    assert result["steps"][0]["status"] == "fail"


def test_run_savvy_setup_raises_typed_error_when_cli_missing(monkeypatch):
    import pytest

    from app_server.errors import RpcError

    monkeypatch.setattr(savvy, "resolve_dirgha_cli", lambda **kwargs: None)
    with pytest.raises(RpcError) as excinfo:
        savvy.run_savvy_setup({}, cli=None, env={})
    assert excinfo.value.data["code"] == "SAVVY_SETUP_UNAVAILABLE"
    assert "dirgha computer setup" in excinfo.value.data["hint"]


def test_run_savvy_setup_raises_on_error_envelope():
    import pytest

    from app_server.errors import RpcError

    envelope = {
        "ok": False,
        "error": {"code": "INVALID_ARGUMENT", "message": "model id must match", "hint": "use --model"},
    }
    with pytest.raises(RpcError) as excinfo:
        savvy.run_savvy_setup(
            {}, cli=["dirgha"], runner=lambda argv, timeout: _completed(json.dumps(envelope))
        )
    assert excinfo.value.data["code"] == "INVALID_ARGUMENT"
    assert excinfo.value.data["hint"] == "use --model"
    assert "model id must match" in str(excinfo.value)


def test_run_savvy_setup_raises_on_garbage_output():
    import pytest

    from app_server.errors import RpcError

    with pytest.raises(RpcError) as excinfo:
        savvy.run_savvy_setup(
            {},
            cli=["dirgha"],
            runner=lambda argv, timeout: _completed("not json at all", stderr="boom"),
        )
    assert excinfo.value.data["code"] == "SAVVY_SETUP_FAILED"


def test_run_savvy_setup_raises_on_timeout():
    import subprocess

    import pytest

    from app_server.errors import RpcError

    def runner(argv, timeout):
        raise subprocess.TimeoutExpired(argv, timeout)

    with pytest.raises(RpcError) as excinfo:
        savvy.run_savvy_setup({}, cli=["dirgha"], runner=runner)
    assert excinfo.value.data["code"] == "SAVVY_SETUP_TIMEOUT"


def test_run_savvy_setup_validates_params():
    import pytest

    from app_server.errors import RpcError

    for params in (
        {"model": "../evil"},
        {"model": ""},
        {"baseUrl": "ftp://127.0.0.1:8000/v1"},
        {"baseUrl": "http://user:pass@127.0.0.1:8000/v1"},
        {"baseUrl": 42},
        {"apiKeyEnv": "not a var"},
        {"apiKeyEnv": 5},
        {"dryRun": "yes"},
    ):
        with pytest.raises(RpcError) as excinfo:
            savvy.run_savvy_setup(params, cli=["dirgha"], runner=lambda argv, timeout: _completed(""))
        assert excinfo.value.code == -32602, params


def test_server_dispatches_savvy_setup(store, home, monkeypatch):
    captured: list[dict] = []

    def fake_run(params, **kwargs):
        captured.append(dict(params))
        return _report()

    monkeypatch.setattr(savvy, "run_savvy_setup", fake_run)
    server = AppServer(store, io.StringIO(), enable_upstream=False)
    response = server.handle_request(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "savvy/setup",
            "params": {"model": "qwen3-vl-4b"},
        }
    )
    assert "result" in response
    assert response["result"]["ok"] is True
    assert captured == [{"model": "qwen3-vl-4b"}]


def test_savvy_setup_has_a_slow_method_budget():
    import importlib.util

    timeouts_path = (
        Path(__file__).resolve().parent
        / "_upstream"
        / "app_server"
        / "protocol"
        / "timeouts.py"
    )
    spec = importlib.util.spec_from_file_location("_savvy_timeouts", timeouts_path)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    assert "savvy/setup" in module.SLOW_METHOD_TIMEOUTS
    assert module.request_timeout("savvy/setup") >= savvy.SAVVY_SETUP_TIMEOUT_SECONDS
    assert (
        module.timeout_capabilities()["methodSeconds"]["savvy/setup"]
        == module.SLOW_METHOD_TIMEOUTS["savvy/setup"]
    )
