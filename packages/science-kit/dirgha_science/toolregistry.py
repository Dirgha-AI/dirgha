"""Tool registry for the agent loop: named handlers, gated and recorded.

A thin registry an agent loop can call tools through without ever crashing
on a bad call. ``ToolRegistry.call`` is total: unknown tools, schema
violations, budget denials, and handler exceptions all come back as a
``ToolResult(ok=False, error=...)`` — like ``loop.py`` records a
``scan_blocked`` step and continues instead of aborting the run. Every call,
successful or not, is appended to ``registry.history`` with the sha256 of
the canonical-JSON args (same canonicalisation as ``task.canonical_json``),
so the loop's record is verifiable without storing raw arguments.

Budget pattern (mirrors ``loop.py``): the optional ``budget`` callback is
consulted before the handler runs — if it returns False the call is refused
with ``budget_exceeded`` and the handler never executes. A budget callback
that raises fails closed (also ``budget_exceeded``): a broken gate must not
let work through.

Handlers take a single ``args`` dict (cf. ``labs/skills.py`` dispatch).
Schema is a minimal JSON-schema-ish dict; only ``required`` is enforced:
every listed field must be present in ``args`` (a field present with value
None counts as present).
"""
from __future__ import annotations

import hashlib
import inspect
import json
from dataclasses import dataclass, field
from typing import Any, Callable

from .task import canonical_json, sha256_bytes

__all__ = ["ToolSpec", "ToolResult", "ToolRegistry"]


@dataclass
class ToolSpec:
    name: str
    description: str
    schema: dict
    handler: Callable[..., Any]

    def __post_init__(self) -> None:
        if not isinstance(self.name, str) or not self.name:
            raise ValueError("tool name must be a non-empty string")
        if self.schema is None:
            self.schema = {}
        if not isinstance(self.schema, dict):
            raise TypeError("tool schema must be a dict")
        required = self.schema.get("required", [])
        if not isinstance(required, (list, tuple)):
            raise ValueError("tool schema 'required' must be a list of field names")
        if not callable(self.handler):
            raise TypeError(f"tool handler must be callable: {self.name!r}")


@dataclass
class ToolResult:
    ok: bool
    output: Any = None
    error: str | None = None
    recorded: dict = field(default_factory=dict)

    def to_dict(self) -> dict:
        return {"ok": self.ok, "output": self.output, "error": self.error,
                "recorded": self.recorded}


def _args_hash(args) -> str:
    """sha256 of canonical JSON args; falls back for non-JSON values."""
    try:
        return sha256_bytes(canonical_json(args))
    except (TypeError, ValueError):
        pass
    try:
        dumped = json.dumps(args, sort_keys=True, default=repr, ensure_ascii=True)
        return hashlib.sha256(dumped.encode("utf-8")).hexdigest()
    except (TypeError, ValueError):
        return hashlib.sha256(repr(args).encode("utf-8")).hexdigest()


def _budget_allows(budget, name, args) -> bool:
    """Consult the budget callback. Accepts 0, 1 (name), or 2 (name, args)
    positional parameters — the common shapes for a gate callable."""
    try:
        params = [p for p in inspect.signature(budget).parameters.values()
                  if p.kind in (inspect.Parameter.POSITIONAL_ONLY,
                                inspect.Parameter.POSITIONAL_OR_KEYWORD,
                                inspect.Parameter.VAR_POSITIONAL)]
    except (TypeError, ValueError):
        return bool(budget())
    if len(params) >= 2 or any(p.kind == inspect.Parameter.VAR_POSITIONAL for p in params):
        return bool(budget(name, args))
    if len(params) == 1:
        return bool(budget(name))
    return bool(budget())


class ToolRegistry:
    def __init__(self) -> None:
        self._tools: dict[str, ToolSpec] = {}
        self.history: list[dict] = []

    def register(self, spec: ToolSpec) -> ToolSpec:
        if not isinstance(spec, ToolSpec):
            raise TypeError(f"register expects a ToolSpec, got {type(spec).__name__}")
        if spec.name in self._tools:
            raise ValueError(f"tool already registered: {spec.name!r}")
        self._tools[spec.name] = spec
        return spec

    def get(self, name: str) -> ToolSpec | None:
        return self._tools.get(name) if isinstance(name, str) else None

    def names(self) -> list[str]:
        return sorted(self._tools)

    def __contains__(self, name: object) -> bool:
        return isinstance(name, str) and name in self._tools

    def call(self, name, args=None, budget=None) -> ToolResult:
        """Call a tool. Never raises for a bad call: every outcome is a
        ToolResult and every call is appended to ``self.history``."""
        if args is None:
            args = {}
        args_hash = _args_hash(args)
        spec = self.get(name)
        if spec is None:
            return self._finish(name, args_hash, ok=False, error="unknown_tool")
        if budget is not None:
            try:
                allowed = _budget_allows(budget, name, args)
            except Exception as exc:  # fail closed: a broken gate admits nothing
                return self._finish(
                    name, args_hash, ok=False,
                    error=f"budget_exceeded:{type(exc).__name__}: {exc}")
            if not allowed:
                return self._finish(name, args_hash, ok=False, error="budget_exceeded")
        required = spec.schema.get("required") or []
        missing = sorted(f for f in required
                         if not isinstance(args, dict) or f not in args)
        if missing:
            return self._finish(
                name, args_hash, ok=False,
                error="schema_violation:missing required field(s): " + ", ".join(missing))
        try:
            output = spec.handler(args)
        except Exception as exc:
            return self._finish(
                name, args_hash, ok=False,
                error=f"handler_error:{type(exc).__name__}: {exc}")
        return self._finish(name, args_hash, ok=True, output=output)

    def _finish(self, name, args_hash: str, ok: bool,
                output=None, error: str | None = None) -> ToolResult:
        recorded = {"name": name, "args_hash": args_hash, "ok": ok}
        self.history.append(recorded)
        return ToolResult(ok=ok, output=output, error=error,
                          recorded=dict(recorded))
