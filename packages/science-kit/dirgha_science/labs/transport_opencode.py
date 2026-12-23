"""Live OpenCode transport (T12LIVE) for the evidence slice.

Production wire-up for ``evidence.Transport``: renders the corpus compactly,
attaches it to one ``opencode run`` invocation, and returns only the text
parts of the JSONL event stream. The shape mirrors the proven SubQ runner
(``run_via_opencode.run_opencode`` / ``render_compact``) in
``/root/sancho-personal-lab/scripts/run_via_opencode.py`` (read-only here)
and the ``OpencodeProvider`` command in sandbox-runner: fail closed on a
missing binary, a nonzero exit, a timeout, or output with no text parts -
never a silent fallback, never partial text trusted from a failed run.

``contextdesk`` is consumed by path dependency, exactly as in
``evidence.py`` (``_load_contextdesk``), until a versioned package exists.
A minimal JSONL reader is used only when ``contextdesk`` itself cannot be
imported, so the compact rendering (citation ids + text) still works; when
contextdesk is present its strict ``load_corpus`` is authoritative.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Iterable, Mapping

CONTEXTDESK_SRC = Path(__file__).resolve().parent

DEFAULT_MODEL = "opencode/subq-savant-1.4-free"
DEFAULT_TIMEOUT = 1800
TIMEOUT_ENV_VAR = "SPML_TRANSPORT_TIMEOUT"

_STDERR_TAIL = 800

__all__ = [
    "DEFAULT_MODEL",
    "DEFAULT_TIMEOUT",
    "TIMEOUT_ENV_VAR",
    "OpencodeTransport",
    "TransportError",
    "parse_events",
    "render_compact",
    "render_compact_corpus",
]


class TransportError(RuntimeError):
    """The transport could not produce trustworthy text; fail closed."""


def _field(record: Any, name: str) -> str:
    if isinstance(record, Mapping):
        value = record.get(name, "")
    else:
        value = getattr(record, name, "")
    return "" if value is None else str(value)


def render_compact(records: Iterable[Any]) -> str:
    """Minimal prose rendering: one section per record, ids kept verbatim.

    Mirrors ``run_via_opencode.render_compact`` exactly, so the attached
    file carries ``paper_id``/``record_id`` for the citation contract.
    """

    parts: list[str] = []
    for record in records:
        parts.append(
            f"### paper_id={_field(record, 'paper_id')} "
            f"record_id={_field(record, 'record_id')} "
            f"section={_field(record, 'section')}\n"
            f"{_field(record, 'text')}\n"
        )
    return "\n".join(parts)


render_compact_corpus = render_compact


def _as_text(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return value if isinstance(value, str) else str(value)


def parse_events(stdout: str | bytes) -> str:
    """Join ``part.type == "text"`` texts from an OpenCode JSONL stream.

    Pure function: noise lines (non-JSON, non-object, missing/non-object
    ``part``, non-text parts, non-string text) are skipped, as in the
    upstream runner. Returns ``""`` when no text part is present.
    """

    texts: list[str] = []
    for line in _as_text(stdout).splitlines():
        if not line.strip():
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(event, dict):
            continue
        part = event.get("part")
        if not isinstance(part, dict):
            continue
        if part.get("type") == "text" and isinstance(part.get("text"), str):
            texts.append(part["text"])
    return "".join(texts)


def _load_contextdesk_corpus():
    try:
        import contextdesk  # noqa: F401
    except ImportError:
        if str(CONTEXTDESK_SRC) not in sys.path:
            sys.path.insert(0, str(CONTEXTDESK_SRC))
        import contextdesk  # noqa: F401
    from contextdesk.citations import load_corpus

    return load_corpus


def _load_records_fallback(corpus_path: str | Path):
    """Minimal JSONL reader, used only if contextdesk is unavailable."""

    records = []
    with Path(corpus_path).open(encoding="utf-8") as handle:
        for line_number, line in enumerate(handle, start=1):
            if not line.strip():
                continue
            raw = json.loads(line)
            if not isinstance(raw, dict):
                raise ValueError(f"corpus line {line_number}: not a JSON object")
            missing = [
                key
                for key in ("paper_id", "record_id", "text")
                if not isinstance(raw.get(key), str) or not raw.get(key)
            ]
            if missing:
                raise ValueError(
                    f"corpus line {line_number}: missing/non-string fields {missing}"
                )
            records.append(
                SimpleNamespace(
                    record_id=raw["record_id"],
                    paper_id=raw["paper_id"],
                    licence=str(raw.get("licence") or ""),
                    section=str(raw.get("section") or ""),
                    text=raw["text"],
                )
            )
    if not records:
        raise ValueError(f"corpus {corpus_path} is empty")
    return records


def _load_records(corpus_path: str | Path):
    try:
        load_corpus = _load_contextdesk_corpus()
    except ImportError:
        return _load_records_fallback(corpus_path)
    return load_corpus(corpus_path)


def _tail(text: str) -> str:
    return text[-_STDERR_TAIL:]


class OpencodeTransport:
    """``evidence.Transport`` backed by the OpenCode CLI (free-tier only)."""

    def __init__(
        self,
        model: str = DEFAULT_MODEL,
        *,
        binary: str = "opencode",
        timeout: int | None = None,
    ) -> None:
        self.model = model
        self.binary = binary
        self.timeout = timeout

    def build_command(self, compact_path: str | Path, prompt: str) -> list[str]:
        return [
            self.binary,
            "run",
            "--archived",
            "--format",
            "json",
            "-m",
            self.model,
            "--file",
            str(compact_path),
            prompt,
        ]

    def _effective_timeout(self) -> int:
        if self.timeout is not None:
            timeout = int(self.timeout)
        else:
            raw = os.environ.get(TIMEOUT_ENV_VAR)
            if raw is None or not raw.strip():
                return DEFAULT_TIMEOUT
            try:
                timeout = int(raw)
            except ValueError as exc:
                raise TransportError(
                    f"invalid {TIMEOUT_ENV_VAR}={raw!r}: expected integer seconds"
                ) from exc
        if timeout <= 0:
            raise TransportError(
                f"invalid timeout {timeout}: expected positive integer seconds"
            )
        return timeout

    def __call__(self, prompt: str, corpus_path: str | Path) -> str:
        if shutil.which(self.binary) is None:
            raise TransportError(f"tool_not_found: {self.binary!r} is not on PATH")
        timeout = self._effective_timeout()
        rendered = render_compact(_load_records(corpus_path))
        with tempfile.TemporaryDirectory(prefix="spml-transport-") as tmp:
            compact_path = Path(tmp) / "compact-corpus.txt"
            compact_path.write_text(rendered, encoding="utf-8")
            command = self.build_command(compact_path, prompt)
            try:
                proc = subprocess.run(
                    command,
                    capture_output=True,
                    text=True,
                    timeout=timeout,
                    check=False,
                )
            except subprocess.TimeoutExpired as exc:
                detail = _tail(
                    _as_text(getattr(exc, "stderr", None))
                    or _as_text(getattr(exc, "stdout", None))
                )
                suffix = f": {detail}" if detail else ""
                raise TransportError(
                    f"opencode run timed out after {timeout}s{suffix}"
                ) from exc
            except FileNotFoundError as exc:
                raise TransportError(
                    f"tool_not_found: {self.binary!r} is not on PATH: {exc}"
                ) from exc
            except OSError as exc:
                raise TransportError(f"opencode run could not start: {exc}") from exc

        returncode = getattr(proc, "returncode", 1)
        stdout_text = _as_text(getattr(proc, "stdout", ""))
        stderr_text = _as_text(getattr(proc, "stderr", ""))
        if returncode != 0:
            detail = _tail(stderr_text) or _tail(stdout_text)
            raise TransportError(f"opencode run failed (exit {returncode}): {detail}")
        text = parse_events(stdout_text)
        if not text:
            detail = _tail(stderr_text) or _tail(stdout_text)
            suffix = f": {detail}" if detail else ""
            raise TransportError(
                f"opencode run failed (exit {returncode}): no text parts in output{suffix}"
            )
        return text
