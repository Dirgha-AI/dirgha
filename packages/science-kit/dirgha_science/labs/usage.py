"""Token-usage unification helper.

Normalizes the token-usage shapes seen across providers into the canonical
``JobResult.usage`` mapping (``dirgha_science.labs.contracts``): a plain
``dict[str, int]`` with exactly the keys ``prompt_tokens``,
``completion_tokens``, ``reasoning_tokens``, ``cached_tokens`` and
``total_tokens``.

Accepted source shapes, per canonical field, first present candidate wins
(a present ``0`` counts as present; there is no truthiness fallback):

===================  =====================================================
canonical            candidates, in precedence order
===================  =====================================================
prompt_tokens        ``prompt_tokens`` > ``tokens.input`` > ``input``
completion_tokens    ``completion_tokens`` > ``tokens.output`` > ``output``
reasoning_tokens     ``reasoning_tokens``
                     > ``completion_tokens_details.reasoning_tokens``
                     > ``tokens.reasoning`` > ``reasoning``
cached_tokens        ``cached_tokens``
                     > ``prompt_tokens_details.cached_tokens``
                     > ``tokens.cache.read`` > ``cache.read``
total_tokens         ``total_tokens`` > ``tokens.total_tokens``
                     > ``tokens.total`` > prompt_tokens + completion_tokens
===================  =====================================================

Notes on the non-obvious entries:

* ``tokens.cache.write`` has no canonical slot and is ignored, mirroring
  ``m6_token_usage`` in the Sancho eval harness, which reads only
  ``cache.read`` into ``cached_tokens``.
* When no total candidate is present, ``total_tokens`` is
  ``prompt_tokens + completion_tokens`` (reasoning is a subset of
  completion and cached a subset of prompt in the API shape, so neither is
  added again). An explicitly present total -- even ``0`` or one that does
  not equal that sum -- is preserved verbatim.
* ``*_details`` containers, ``tokens`` and ``cache`` are only consulted
  when they are mappings; a missing/``None``/non-mapping container is
  treated as absent, matching the OpenCode transport's ``tokens=None``
  case.

Unwrapping (source selection, before per-field extraction):

* A non-empty mapping ``repairOf`` replaces the outer mapping entirely,
  repeatedly: a repaired run records the first request under ``repairOf``
  (see ``run_via_opencode`` / ``m6_token_usage``), and the first request
  wins over every repair attempt wrapped around it.
* Likewise a non-empty mapping ``usage`` wrapper is descended into, so
  ``{"usage": {...}}`` and ``{"repairOf": {"usage": {...}}}`` both work.
  Empty/non-mapping ``repairOf``/``usage`` values are ignored.
* Cycles in these wrapper chains raise ``ValueError`` instead of looping.

Validation: only the candidate actually selected for each field is
validated. It must be a non-negative ``int`` (``bool`` excluded;
integral values are coerced to plain ``int``); negative or non-int
values raise ``ValueError``, as does a non-mapping ``raw``. Unknown keys
-- including bad values under unknown keys -- are ignored. Missing
shapes yield zeros.
"""

from __future__ import annotations

from collections.abc import Mapping
from numbers import Integral
from typing import Any

__all__ = ["normalize_usage", "usage_within_budget"]

_MISSING: Any = object()


def _get(mapping: Any, key: str) -> Any:
    if not isinstance(mapping, Mapping):
        return _MISSING
    return mapping.get(key, _MISSING)


def _child(mapping: Any, key: str) -> Mapping[str, Any] | None:
    value = _get(mapping, key)
    return value if isinstance(value, Mapping) else None


def _validate_int(value: Any, field: str) -> int:
    if isinstance(value, bool) or not isinstance(value, Integral):
        raise ValueError(f"{field}: expected non-negative int, got {value!r}")
    result = int(value)
    if result < 0:
        raise ValueError(f"{field}: expected non-negative int, got {result}")
    return result


def _pick(candidates: list[tuple[str, Any]]) -> int | None:
    for field, value in candidates:
        if value is _MISSING:
            continue
        return _validate_int(value, field)
    return None


def _effective_source(raw: Mapping[str, Any]) -> Mapping[str, Any]:
    if not isinstance(raw, Mapping):
        raise ValueError(f"raw: expected mapping, got {type(raw).__name__}")
    source: Mapping[str, Any] = raw
    seen: set[int] = set()
    while True:
        if id(source) in seen:
            raise ValueError("usage: repairOf/usage wrapper cycle")
        seen.add(id(source))
        repair_of = source.get("repairOf", _MISSING)
        if isinstance(repair_of, Mapping) and repair_of:
            source = repair_of
            continue
        usage = source.get("usage", _MISSING)
        if isinstance(usage, Mapping) and usage:
            source = usage
            continue
        return source


def normalize_usage(raw: Mapping[str, Any]) -> dict[str, int]:
    """Return ``raw`` token usage in canonical ``JobResult.usage`` shape.

    See the module docstring for the mapping table, precedence and
    validation rules. Missing shapes yield zeros, with ``total_tokens``
    computed as prompt + completion when no total is present.
    """
    source = _effective_source(raw)
    tokens = _child(source, "tokens")
    cache = _child(tokens, "cache")
    flat_cache = _child(source, "cache")
    prompt_details = _child(source, "prompt_tokens_details")
    completion_details = _child(source, "completion_tokens_details")

    prompt = _pick(
        [
            ("prompt_tokens", _get(source, "prompt_tokens")),
            ("tokens.input", _get(tokens, "input")),
            ("input", _get(source, "input")),
        ]
    )
    completion = _pick(
        [
            ("completion_tokens", _get(source, "completion_tokens")),
            ("tokens.output", _get(tokens, "output")),
            ("output", _get(source, "output")),
        ]
    )
    reasoning = _pick(
        [
            ("reasoning_tokens", _get(source, "reasoning_tokens")),
            (
                "completion_tokens_details.reasoning_tokens",
                _get(completion_details, "reasoning_tokens"),
            ),
            ("tokens.reasoning", _get(tokens, "reasoning")),
            ("reasoning", _get(source, "reasoning")),
        ]
    )
    cached = _pick(
        [
            ("cached_tokens", _get(source, "cached_tokens")),
            (
                "prompt_tokens_details.cached_tokens",
                _get(prompt_details, "cached_tokens"),
            ),
            ("tokens.cache.read", _get(cache, "read")),
            ("cache.read", _get(flat_cache, "read")),
        ]
    )
    total = _pick(
        [
            ("total_tokens", _get(source, "total_tokens")),
            ("tokens.total_tokens", _get(tokens, "total_tokens")),
            ("tokens.total", _get(tokens, "total")),
        ]
    )

    prompt_tokens = 0 if prompt is None else prompt
    completion_tokens = 0 if completion is None else completion
    return {
        "prompt_tokens": prompt_tokens,
        "completion_tokens": completion_tokens,
        "reasoning_tokens": 0 if reasoning is None else reasoning,
        "cached_tokens": 0 if cached is None else cached,
        "total_tokens": (
            prompt_tokens + completion_tokens if total is None else total
        ),
    }


def usage_within_budget(
    usage: Mapping[str, Any], max_total: int | None
) -> bool:
    """Return whether ``usage``'s total tokens fit within ``max_total``.

    ``usage`` is normalized first, so a raw provider shape is accepted and
    a missing total is computed as prompt + completion. ``max_total=None``
    means unlimited and always returns ``True`` (for valid ``usage``);
    a non-int (``bool`` excluded) or negative ``max_total`` raises
    ``ValueError``, as do invalid token values in ``usage``.
    """
    normalized = normalize_usage(usage)
    if max_total is None:
        return True
    budget = _validate_int(max_total, "max_total")
    return normalized["total_tokens"] <= budget
