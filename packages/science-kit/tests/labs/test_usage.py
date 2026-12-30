"""Usage unification: API / OpenCode / flat shapes, repairOf, bad inputs."""

from __future__ import annotations

import pytest

from dirgha_science.labs.usage import normalize_usage, usage_within_budget

ZERO = {
    "prompt_tokens": 0,
    "completion_tokens": 0,
    "reasoning_tokens": 0,
    "cached_tokens": 0,
    "total_tokens": 0,
}


def _usage(
    *,
    prompt: int = 0,
    completion: int = 0,
    reasoning: int = 0,
    cached: int = 0,
    total: int | None = None,
) -> dict[str, int]:
    return {
        "prompt_tokens": prompt,
        "completion_tokens": completion,
        "reasoning_tokens": reasoning,
        "cached_tokens": cached,
        "total_tokens": prompt + completion if total is None else total,
    }


# --- API shape -------------------------------------------------------


def test_api_shape_full() -> None:
    raw = {
        "prompt_tokens": 100,
        "completion_tokens": 40,
        "reasoning_tokens": 12,
        "cached_tokens": 30,
        "total_tokens": 140,
    }
    assert normalize_usage(raw) == _usage(
        prompt=100, completion=40, reasoning=12, cached=30, total=140
    )


def test_api_shape_partial_total_computed() -> None:
    raw = {"prompt_tokens": 100, "completion_tokens": 40}
    assert normalize_usage(raw) == _usage(prompt=100, completion=40)


def test_api_shape_explicit_total_preserved_even_if_inconsistent() -> None:
    raw = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 999}
    assert normalize_usage(raw) == _usage(prompt=10, completion=5, total=999)


def test_api_shape_explicit_zero_total_preserved() -> None:
    # Present (even 0) is not absent: no prompt+completion recomputation.
    raw = {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 0}
    assert normalize_usage(raw) == _usage(prompt=10, completion=5, total=0)


def test_api_details_populate_cached_and_reasoning() -> None:
    raw = {
        "prompt_tokens": 100,
        "completion_tokens": 40,
        "prompt_tokens_details": {"cached_tokens": 30},
        "completion_tokens_details": {"reasoning_tokens": 12},
    }
    assert normalize_usage(raw) == _usage(
        prompt=100, completion=40, reasoning=12, cached=30
    )


# --- OpenCode shape ----------------------------------------------------


def test_opencode_tokens_shape_cache_write_ignored() -> None:
    # cached follows cache.read only (as in m6_token_usage); total is
    # input+output: reasoning/cached are not added a second time.
    raw = {
        "tokens": {
            "input": 200,
            "output": 50,
            "reasoning": 7,
            "cache": {"read": 90, "write": 999},
        }
    }
    assert normalize_usage(raw) == _usage(
        prompt=200, completion=50, reasoning=7, cached=90
    )


def test_opencode_tokens_total_preserved_when_present() -> None:
    raw = {"tokens": {"input": 10, "output": 5, "total": 1234}}
    assert normalize_usage(raw) == _usage(prompt=10, completion=5, total=1234)


def test_opencode_partial_tokens_default_to_zero() -> None:
    raw = {"tokens": {"input": 42}}
    assert normalize_usage(raw) == _usage(prompt=42)


# --- Flat aliases --------------------------------------------------------


def test_flat_input_output_aliases() -> None:
    assert normalize_usage({"input": 11, "output": 4}) == _usage(
        prompt=11, completion=4
    )


def test_flat_reasoning_and_cache_aliases() -> None:
    raw = {"input": 11, "output": 4, "reasoning": 2, "cache": {"read": 3}}
    assert normalize_usage(raw) == _usage(
        prompt=11, completion=4, reasoning=2, cached=3
    )


def test_non_mapping_tokens_container_is_absent_not_masking_flat() -> None:
    raw = {"tokens": None, "input": 7, "output": 3}
    assert normalize_usage(raw) == _usage(prompt=7, completion=3)


# --- Precedence ----------------------------------------------------------


def test_api_wins_over_opencode_and_flat() -> None:
    raw = {
        "prompt_tokens": 1,
        "completion_tokens": 2,
        "reasoning_tokens": 3,
        "cached_tokens": 4,
        "total_tokens": 5,
        "input": 91,
        "output": 92,
        "reasoning": 93,
        "tokens": {
            "input": 81,
            "output": 82,
            "reasoning": 83,
            "cache": {"read": 84},
        },
    }
    assert normalize_usage(raw) == _usage(
        prompt=1, completion=2, reasoning=3, cached=4, total=5
    )


def test_api_partial_falls_back_per_field_to_tokens() -> None:
    raw = {
        "prompt_tokens": 1,
        "tokens": {
            "input": 81,
            "output": 82,
            "reasoning": 83,
            "cache": {"read": 84},
        },
    }
    assert normalize_usage(raw) == _usage(
        prompt=1, completion=82, reasoning=83, cached=84
    )


def test_opencode_wins_over_flat() -> None:
    raw = {
        "input": 91,
        "output": 92,
        "reasoning": 93,
        "tokens": {"input": 81, "output": 82, "reasoning": 83},
    }
    assert normalize_usage(raw) == _usage(prompt=81, completion=82, reasoning=83)


# --- repairOf / usage unwrapping -----------------------------------------


def test_repair_of_first_request_wins_over_outer_tokens() -> None:
    raw = {
        "tokens": {
            "input": 900,
            "output": 800,
            "reasoning": 700,
            "cache": {"read": 600},
        },
        "repairOf": {
            "tokens": {
                "input": 100,
                "output": 40,
                "reasoning": 12,
                "cache": {"read": 30, "write": 999},
            }
        },
    }
    assert normalize_usage(raw) == _usage(
        prompt=100, completion=40, reasoning=12, cached=30
    )


def test_repair_of_wins_over_outer_api_shape() -> None:
    raw = {
        "prompt_tokens": 900,
        "completion_tokens": 800,
        "total_tokens": 1700,
        "repairOf": {"tokens": {"input": 100, "output": 40}},
    }
    assert normalize_usage(raw) == _usage(prompt=100, completion=40)


def test_nested_repair_of_chain_first_request_wins() -> None:
    raw = {
        "tokens": {"input": 300, "output": 300},
        "repairOf": {
            "tokens": {"input": 200, "output": 200},
            "repairOf": {"tokens": {"input": 100, "output": 40}},
        },
    }
    assert normalize_usage(raw) == _usage(prompt=100, completion=40)


def test_empty_repair_of_is_ignored() -> None:
    raw = {"tokens": {"input": 10, "output": 5}, "repairOf": {}}
    assert normalize_usage(raw) == _usage(prompt=10, completion=5)


def test_usage_wrapper_unwrapped() -> None:
    raw = {"usage": {"prompt_tokens": 10, "completion_tokens": 5}}
    assert normalize_usage(raw) == _usage(prompt=10, completion=5)


def test_repair_of_containing_usage_wrapper() -> None:
    raw = {
        "tokens": {"input": 900, "output": 900},
        "repairOf": {"usage": {"prompt_tokens": 10, "completion_tokens": 5}},
    }
    assert normalize_usage(raw) == _usage(prompt=10, completion=5)


# --- Missing / unknown ---------------------------------------------------


@pytest.mark.parametrize(
    "raw",
    [
        {},
        {"model": "some-model", "sessionID": "ses_1"},
        {"tokens": {}},
        {"tokens": None},
        {"tokens": {"cache": None}},
        {"usage": {}},
        {"repairOf": None},
    ],
)
def test_missing_shapes_return_zeros(raw) -> None:
    assert normalize_usage(raw) == ZERO


def test_unknown_keys_ignored_even_with_bad_values() -> None:
    raw = {
        "prompt_tokens": 5,
        "completion_tokens": 1,
        "model": "some-model",
        "cost_usd": -12.5,
        "unknown_tokens": "not-an-int",
        "tokens": {"input": 5, "output": 1, "surprise": -99},
    }
    assert normalize_usage(raw) == _usage(prompt=5, completion=1)


def test_result_has_exactly_canonical_keys_with_plain_ints() -> None:
    result = normalize_usage({"input": 3, "output": 2})
    assert list(result) == [
        "prompt_tokens",
        "completion_tokens",
        "reasoning_tokens",
        "cached_tokens",
        "total_tokens",
    ]
    assert all(type(value) is int for value in result.values())


def test_zero_values_are_accepted() -> None:
    raw = {
        "prompt_tokens": 0,
        "completion_tokens": 0,
        "reasoning_tokens": 0,
        "cached_tokens": 0,
    }
    assert normalize_usage(raw) == ZERO


# --- Bad inputs ------------------------------------------------------------


@pytest.mark.parametrize(
    "field",
    [
        "prompt_tokens",
        "completion_tokens",
        "reasoning_tokens",
        "cached_tokens",
        "total_tokens",
    ],
)
def test_negative_canonical_values_raise(field) -> None:
    with pytest.raises(ValueError):
        normalize_usage({field: -1})


@pytest.mark.parametrize("value", [1.5, 10.0, "10", None, True, False, [1], {"n": 1}])
def test_non_int_canonical_values_raise(value) -> None:
    with pytest.raises(ValueError):
        normalize_usage({"prompt_tokens": value})


@pytest.mark.parametrize(
    "raw",
    [
        {"tokens": {"input": -1}},
        {"tokens": {"output": "5"}},
        {"tokens": {"reasoning": 1.5}},
        {"tokens": {"cache": {"read": -3}}},
        {"tokens": {"total": None}},
        {"input": -2},
        {"output": 2.0},
        {"prompt_tokens_details": {"cached_tokens": "x"}},
        {"completion_tokens_details": {"reasoning_tokens": None}},
    ],
)
def test_bad_nested_or_flat_values_raise(raw) -> None:
    with pytest.raises(ValueError):
        normalize_usage(raw)


@pytest.mark.parametrize("raw", [None, [], "prompt_tokens", 42, 3.5])
def test_non_mapping_raw_raises(raw) -> None:
    with pytest.raises(ValueError):
        normalize_usage(raw)


def test_wrapper_cycle_raises() -> None:
    raw: dict = {}
    raw["repairOf"] = raw
    with pytest.raises(ValueError):
        normalize_usage(raw)


# --- usage_within_budget ---------------------------------------------------


def test_within_budget_under_and_at_limit() -> None:
    usage = _usage(prompt=60, completion=40)  # total 100
    assert usage_within_budget(usage, 101) is True
    assert usage_within_budget(usage, 100) is True


def test_over_budget() -> None:
    usage = _usage(prompt=60, completion=41)  # total 101
    assert usage_within_budget(usage, 100) is False


def test_budget_uses_computed_total_when_total_absent() -> None:
    assert usage_within_budget({"prompt_tokens": 60, "completion_tokens": 40}, 99) is False
    assert usage_within_budget({"prompt_tokens": 60, "completion_tokens": 40}, 100) is True


def test_budget_accepts_raw_opencode_shape() -> None:
    raw = {"tokens": {"input": 10, "output": 5}}
    assert usage_within_budget(raw, 15) is True
    assert usage_within_budget(raw, 14) is False


def test_budget_none_is_unlimited() -> None:
    assert usage_within_budget(_usage(prompt=10**9), None) is True
    assert usage_within_budget({}, None) is True


def test_budget_zero() -> None:
    assert usage_within_budget({}, 0) is True
    assert usage_within_budget({"prompt_tokens": 1}, 0) is False


@pytest.mark.parametrize("bad_max", [-1, 1.5, 10.0, "100", True])
def test_budget_bad_max_raises(bad_max) -> None:
    with pytest.raises(ValueError):
        usage_within_budget({}, bad_max)


def test_budget_bad_usage_raises() -> None:
    with pytest.raises(ValueError):
        usage_within_budget({"total_tokens": -1}, 100)
    with pytest.raises(ValueError):
        usage_within_budget(None, 100)  # type: ignore[arg-type]
