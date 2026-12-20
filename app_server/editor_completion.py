"""Opt-in editor ghost-text completion (D7).

The desktop editor sends a bounded window around the cursor and receives a
short continuation from the user's configured Agent model (BYOK or a local
OpenAI-compatible server). The request is synchronous JSON-RPC on the
app-server side; the provider call runs on a private thread with its own event
loop so it is safe inside the sidecar host. Nothing is logged or telemetered.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import time
from pathlib import Path
from typing import Any

from .errors import RpcError

MAX_PREFIX_CHARS = 6_000
MAX_SUFFIX_CHARS = 2_000
MAX_PATH_CHARS = 500
MAX_OUTPUT_CHARS = 4_000
DEFAULT_TIMEOUT_MS = 800
MAX_TIMEOUT_MS = 5_000


def _error(code: str, message: str, *, retryable: bool = False) -> RpcError:
    return RpcError(
        -32603,
        message,
        {
            "code": code,
            "retryable": retryable,
            "correlationId": "editor-complete",
        },
    )


def _string(value: Any, name: str, *, required: bool = True) -> str:
    if value is None:
        if required:
            raise RpcError(-32602, f"editor/complete requires {name}")
        return ""
    if not isinstance(value, str):
        raise RpcError(-32602, f"editor/complete {name} must be a string")
    return value


def _bounded_int(value: Any, name: str, default: int, low: int, high: int) -> int:
    if value is None:
        return default
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise RpcError(-32602, f"editor/complete {name} must be a number")
    if value != int(value):
        raise RpcError(-32602, f"editor/complete {name} must be an integer")
    return max(low, min(high, int(value)))


def _run_with_timeout(coroutine: Any, timeout: float) -> Any:
    def run() -> Any:
        return asyncio.run(asyncio.wait_for(coroutine, timeout=timeout))

    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as executor:
        return executor.submit(run).result()


def _clean_completion(text: str | None) -> str:
    if not text:
        return ""
    cleaned = text.strip("\r\n")
    if cleaned.startswith("```") and cleaned.endswith("```"):
        lines = cleaned.splitlines()
        if len(lines) >= 2:
            cleaned = "\n".join(lines[1:-1])
    return cleaned[:MAX_OUTPUT_CHARS]


def _messages(path: str, language: str, prefix: str, suffix: str) -> list[dict[str, str]]:
    return [
        {
            "role": "system",
            "content": (
                "You are a code editor inline completion engine. Continue the "
                "code at the cursor. Return only the text to insert at the "
                "cursor: no markdown fences, no explanation, no repetition of "
                "existing text. Keep it short and syntactically valid."
            ),
        },
        {
            "role": "user",
            "content": (
                f"File: {path}\nLanguage: {language}\n\n"
                f"<before>\n{prefix}\n</before>\n"
                f"<after>\n{suffix}\n</after>\n\n"
                "Return only the continuation that belongs at the cursor "
                "between <before> and <after>."
            ),
        },
    ]


def complete_editor(params: dict[str, Any]) -> dict[str, Any]:
    """Handle one bounded `editor/complete` RPC request."""

    path = _string(params.get("path"), "path", required=False)[:MAX_PATH_CHARS]
    language = _string(params.get("language"), "language", required=False)[:64]
    prefix = _string(params.get("prefix"), "prefix")[-MAX_PREFIX_CHARS:]
    suffix = _string(params.get("suffix"), "suffix")[:MAX_SUFFIX_CHARS]
    workspace = _string(params.get("workspacePath"), "workspacePath", required=False)
    max_tokens = _bounded_int(params.get("maxTokens"), "maxTokens", 64, 1, 512)
    timeout_ms = _bounded_int(
        params.get("timeoutMs"),
        "timeoutMs",
        DEFAULT_TIMEOUT_MS,
        100,
        MAX_TIMEOUT_MS,
    )

    # Import lazily: local-only app-server tests may run without the optional
    # upstream runtime dependencies.
    from ._upstream.core.config import (
        load_config,
        load_config_for_workspace,
    )
    from ._upstream.core.domain.execution_profile import ExecutionSelection
    from ._upstream.core.providers.credentials import CredentialStore
    from ._upstream.core.providers.profiles import ConnectionResolver

    try:
        if workspace and Path(workspace).is_dir():
            config = load_config_for_workspace(workspace)
        else:
            config = load_config()
    except Exception as exc:  # noqa: BLE001 - sanitized product boundary
        raise _error(
            "EDITOR_COMPLETION_UNAVAILABLE",
            f"Editor completions could not read settings: {exc}",
        ) from exc

    if not config.editor.inline_completions.enabled:
        raise _error(
            "EDITOR_COMPLETIONS_DISABLED",
            "Editor inline completions are disabled in settings.",
        )

    try:
        resolver = ConnectionResolver(config, CredentialStore())
        profile = resolver.execution_profile(
            ExecutionSelection(),
            phase="implementation",
            persist_revision=False,
        )
        provider = resolver.build_provider(profile)
    except Exception as exc:  # noqa: BLE001 - sanitized product boundary
        raise _error(
            "EDITOR_COMPLETION_UNAVAILABLE",
            f"No editor completion model is available: {exc}",
        ) from exc

    started = time.monotonic()

    async def request() -> Any:
        try:
            return await provider.chat(
                messages=_messages(path, language, prefix, suffix),
                model=profile.model_id,
                max_tokens=min(max_tokens, profile.max_output_tokens),
                temperature=0,
                reasoning_effort=None,
            )
        finally:
            await provider.aclose()

    try:
        response = _run_with_timeout(request(), timeout=timeout_ms / 1000)
    except (TimeoutError, asyncio.TimeoutError) as exc:
        raise _error(
            "EDITOR_COMPLETION_TIMEOUT",
            "The editor completion request exceeded its latency budget.",
            retryable=True,
        ) from exc
    except Exception as exc:  # noqa: BLE001 - sanitized product boundary
        raise _error(
            "EDITOR_COMPLETION_FAILED",
            f"Editor completion failed: {type(exc).__name__}",
            retryable=True,
        ) from exc

    if response.finish_reason == "error" or response.error_status_code is not None:
        raise _error(
            "EDITOR_COMPLETION_FAILED",
            "The configured model rejected the editor completion request.",
            retryable=True,
        )

    return {
        "text": _clean_completion(response.content),
        "model": profile.model_id,
        "latencyMs": round((time.monotonic() - started) * 1000),
    }
