"""OpenCode transport: exact command, JSONL parsing, fail-closed errors.

All offline: ``subprocess.run`` is monkeypatched and no live model call is
made; the fake run captures argv/kwargs and the compact corpus file while
it still exists inside the transport's temporary directory.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

import dirgha_science.labs.transport_opencode as transport_module
from dirgha_science.labs.transport_opencode import (
    OpencodeTransport,
    TransportError,
    parse_events,
    render_compact,
)


def _write_corpus(tmp_path: Path) -> Path:
    rows = [
        {
            "record_id": "rec-1",
            "paper_id": "PAPER-1",
            "licence": "CC0-1.0",
            "section": "results",
            "text": "Alpha result text.",
        },
        {
            "record_id": "rec-2",
            "paper_id": "PAPER-1",
            "licence": "CC0-1.0",
            "section": "abstract",
            "text": "Beta abstract text.",
        },
    ]
    path = tmp_path / "corpus.jsonl"
    path.write_text(
        "\n".join(json.dumps(row) for row in rows) + "\n", encoding="utf-8"
    )
    return path


def _event(text: str) -> str:
    return json.dumps(
        {
            "type": "message.part.updated",
            "sessionID": "ses_test",
            "part": {"type": "text", "text": text},
        }
    )


def _completed(cmd, stdout: str = "", stderr: str = "", returncode: int = 0):
    return subprocess.CompletedProcess(
        args=cmd, returncode=returncode, stdout=stdout, stderr=stderr
    )


def _which_ok(monkeypatch) -> None:
    monkeypatch.setattr(transport_module.shutil, "which", lambda _: "/fake/opencode")


def _install_fake_run(monkeypatch, *, stdout="", stderr="", returncode=0):
    captured: dict = {}

    def fake_run(cmd, **kwargs):
        captured["cmd"] = list(cmd)
        captured["kwargs"] = kwargs
        file_arg = cmd[cmd.index("--file") + 1]
        captured["compact_path"] = Path(file_arg)
        captured["compact_text"] = Path(file_arg).read_text(encoding="utf-8")
        return _completed(cmd, stdout=stdout, stderr=stderr, returncode=returncode)

    monkeypatch.setattr(transport_module.subprocess, "run", fake_run)
    return captured


def test_parse_events_collects_text_parts_and_skips_noise() -> None:
    stdout = "\n".join(
        [
            "not json at all",
            "",
            "[1, 2, 3]",
            json.dumps("a bare string"),
            json.dumps({"part": {"type": "step-start", "text": "ignored"}}),
            _event("Hel"),
            json.dumps({"sessionID": "ses_test"}),
            json.dumps({"part": None}),
            json.dumps({"part": {"type": "text", "text": 123}}),
            _event("lo"),
            json.dumps({"part": {"type": "step-finish", "tokens": {}}}),
            "{broken json",
        ]
    )
    assert parse_events(stdout) == "Hello"


def test_parse_events_noise_only_returns_empty() -> None:
    assert parse_events("") == ""
    assert parse_events("noise\n{}\n[]") == ""


def test_parse_events_accepts_bytes() -> None:
    payload = (_event("ab") + "\n" + _event("cd")).encode("utf-8")
    assert parse_events(payload) == "abcd"


def test_render_compact_one_section_per_record_with_ids() -> None:
    records = [
        SimpleNamespace(
            paper_id="PAPER-1",
            record_id="rec-1",
            section="results",
            text="Alpha result text.",
        ),
        SimpleNamespace(
            paper_id="PAPER-1",
            record_id="rec-2",
            section="abstract",
            text="Beta abstract text.",
        ),
    ]
    assert render_compact(records) == (
        "### paper_id=PAPER-1 record_id=rec-1 section=results\n"
        "Alpha result text.\n"
        "\n"
        "### paper_id=PAPER-1 record_id=rec-2 section=abstract\n"
        "Beta abstract text.\n"
    )


def test_build_command_exact() -> None:
    cmd = OpencodeTransport().build_command(Path("/tmp/compact.txt"), "the prompt")
    assert cmd == [
        "opencode",
        "run",
        "--archived",
        "--format",
        "json",
        "-m",
        "opencode/subq-savant-1.4-free",
        "--file",
        "/tmp/compact.txt",
        "the prompt",
    ]


def test_call_command_construction_exact_and_compact_file(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.delenv("SPML_TRANSPORT_TIMEOUT", raising=False)
    _which_ok(monkeypatch)
    captured = _install_fake_run(
        monkeypatch, stdout=_event('{"ok": true}') + "\n", stderr=""
    )

    result = OpencodeTransport()("build the map", _write_corpus(tmp_path))

    assert result == '{"ok": true}'
    cmd = captured["cmd"]
    assert cmd[:8] == [
        "opencode",
        "run",
        "--archived",
        "--format",
        "json",
        "-m",
        "opencode/subq-savant-1.4-free",
        "--file",
    ]
    assert len(cmd) == 10
    assert cmd[9] == "build the map"
    assert captured["kwargs"] == {
        "capture_output": True,
        "text": True,
        "timeout": 1800,
        "check": False,
    }
    assert captured["compact_text"] == (
        "### paper_id=PAPER-1 record_id=rec-1 section=results\n"
        "Alpha result text.\n"
        "\n"
        "### paper_id=PAPER-1 record_id=rec-2 section=abstract\n"
        "Beta abstract text.\n"
    )
    # Temporary compact file is cleaned up after the call returns.
    assert not captured["compact_path"].exists()


def test_call_joins_multiple_text_parts(tmp_path: Path, monkeypatch) -> None:
    _which_ok(monkeypatch)
    stdout = _event('{"a": ') + "\nnoise\n" + _event("1}") + "\n"
    _install_fake_run(monkeypatch, stdout=stdout)
    assert OpencodeTransport()("p", _write_corpus(tmp_path)) == '{"a": 1}'


def test_timeout_from_env(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("SPML_TRANSPORT_TIMEOUT", "42")
    _which_ok(monkeypatch)
    captured = _install_fake_run(monkeypatch, stdout=_event("ok"))
    assert OpencodeTransport()("p", _write_corpus(tmp_path)) == "ok"
    assert captured["kwargs"]["timeout"] == 42


def test_invalid_timeout_env_raises(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("SPML_TRANSPORT_TIMEOUT", "not-a-number")
    _which_ok(monkeypatch)

    def fail_run(*args, **kwargs):  # pragma: no cover - must not be reached
        raise AssertionError("subprocess.run must not be called")

    monkeypatch.setattr(transport_module.subprocess, "run", fail_run)
    with pytest.raises(TransportError, match="SPML_TRANSPORT_TIMEOUT"):
        OpencodeTransport()("p", _write_corpus(tmp_path))


def test_nonzero_exit_raises_with_stderr_tail(tmp_path: Path, monkeypatch) -> None:
    _which_ok(monkeypatch)
    stderr = "EARLY-MARKER" + "y" * 2000 + "LATE-MARKER"
    # Even usable-looking text is not trusted from a failed run.
    _install_fake_run(
        monkeypatch, stdout=_event("partial"), stderr=stderr, returncode=3
    )
    with pytest.raises(TransportError) as excinfo:
        OpencodeTransport()("p", _write_corpus(tmp_path))
    message = str(excinfo.value)
    assert "exit 3" in message
    assert "LATE-MARKER" in message
    assert "EARLY-MARKER" not in message


def test_no_text_raises(tmp_path: Path, monkeypatch) -> None:
    _which_ok(monkeypatch)
    stdout = json.dumps({"part": {"type": "step-start"}}) + "\nnoise\n"
    _install_fake_run(monkeypatch, stdout=stdout, stderr="", returncode=0)
    with pytest.raises(TransportError, match="no text"):
        OpencodeTransport()("p", _write_corpus(tmp_path))


def test_missing_binary_raises_before_subprocess(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setattr(transport_module.shutil, "which", lambda _: None)
    called = False

    def fake_run(*args, **kwargs):  # pragma: no cover - must not be reached
        nonlocal called
        called = True
        raise AssertionError("subprocess.run must not be called")

    monkeypatch.setattr(transport_module.subprocess, "run", fake_run)
    with pytest.raises(TransportError, match="tool_not_found"):
        # Corpus path deliberately does not exist: the binary check is first.
        OpencodeTransport()("p", tmp_path / "does-not-exist.jsonl")
    assert called is False


def test_timeout_expired_raises_transport_error(tmp_path: Path, monkeypatch) -> None:
    _which_ok(monkeypatch)

    def fake_run(cmd, **kwargs):
        raise subprocess.TimeoutExpired(cmd, kwargs["timeout"])

    monkeypatch.setattr(transport_module.subprocess, "run", fake_run)
    with pytest.raises(TransportError, match="timed out"):
        OpencodeTransport()("p", _write_corpus(tmp_path))
