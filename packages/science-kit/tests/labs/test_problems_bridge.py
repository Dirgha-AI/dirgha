"""Tests for the hypotheses -> Science problems bridge (exact mapping,
roundtrip, dedupe across list/callable/file adapters)."""
from __future__ import annotations

import pytest

from dirgha_science.labs.hypotheses import Hypothesis, HypothesisQueue
from dirgha_science.labs.problems_bridge import (
    DOMAIN,
    DIRECTION,
    METRIC,
    BridgeError,
    hypotheses_to_problems,
    hypothesis_to_problem,
    problem_to_hypothesis,
    register_hypotheses,
    register_hypotheses_to_file,
)
from dirgha_science.problems import ProblemRecord, load_registry, save_registry


def sample(status="open"):
    return Hypothesis(
        id="h1",
        text="alpha inhibits beta",
        source_run_id="run-1",
        novelty_score=0.75,
        support_refs=["ev-1", "ev-2"],
        status=status,
    )


# --- forward mapping: exact fields -------------------------------------------


def test_mapping_fields_exact():
    record = hypothesis_to_problem(sample())
    assert record.id == "hyp-h1"
    assert record.title == "alpha inhibits beta"
    assert record.domain == DOMAIN == "labs-hypothesis"
    assert record.task_dir == "labs/runs/run-1"
    assert record.metric == METRIC == "novelty_score"
    assert record.direction == DIRECTION == "maximize"
    assert record.status == "seeded"  # hypothesis "open"
    assert record.source == "local"
    assert record.reward == "novelty_score=0.75"
    assert record.evidence_ref == '["ev-1", "ev-2"]'
    assert record.signature is None
    assert record.scheme is None


def test_record_shape_matches_problem_registry_exactly():
    payload = hypothesis_to_problem(sample()).to_dict()
    assert set(payload) == set(ProblemRecord.__dataclass_fields__)
    assert ProblemRecord.from_dict(payload).to_dict() == payload


def test_forward_accepts_dict_and_rejects_bad_types():
    assert hypothesis_to_problem(sample().to_dict()).id == "hyp-h1"
    with pytest.raises(ValueError):
        hypothesis_to_problem("not a hypothesis")  # type: ignore[arg-type]
    with pytest.raises(ValueError):
        hypothesis_to_problem(42)  # type: ignore[arg-type]


@pytest.mark.parametrize("hyp_status,problem_status", [
    ("open", "seeded"),
    ("testing", "open"),
    ("confirmed", "solved"),
    ("refuted", "archived"),
])
def test_status_bijection_both_directions(hyp_status, problem_status):
    record = hypothesis_to_problem(sample(status=hyp_status))
    assert record.status == problem_status
    assert problem_to_hypothesis(record).status == hyp_status


# --- roundtrip -----------------------------------------------------------------


def test_roundtrip_sample_hypothesis_is_lossless():
    hyp = sample()
    assert problem_to_hypothesis(hypothesis_to_problem(hyp)) == hyp


def test_roundtrip_via_dict_record():
    hyp = sample()
    restored = problem_to_hypothesis(hypothesis_to_problem(hyp).to_dict())
    assert restored == hyp


def test_roundtrip_preserves_derived_and_explicit_ids():
    derived = Hypothesis(text="Alpha  beta", source_run_id="run-9",
                         novelty_score=0.5, support_refs=[])
    assert problem_to_hypothesis(hypothesis_to_problem(derived)) == derived
    explicit = Hypothesis(id="custom-9", text="x y", source_run_id="run-9")
    back = problem_to_hypothesis(hypothesis_to_problem(explicit))
    assert back == explicit
    assert back.id == "custom-9"


@pytest.mark.parametrize("novelty", [0.0, 1.0, 0.1, 0.00001])
def test_roundtrip_novelty_values_exact(novelty):
    hyp = Hypothesis(text="t u", source_run_id="r", novelty_score=novelty)
    assert problem_to_hypothesis(hypothesis_to_problem(hyp)).novelty_score == novelty


def test_roundtrip_tricky_values():
    hyp = Hypothesis(
        text='Alpha, [beta] "gamma"\nnext line',
        source_run_id="run/x y",
        novelty_score=0.1,
        support_refs=["a,b", "[not json]", 'ünïcödé "q"'],
        status="testing",
    )
    assert problem_to_hypothesis(hypothesis_to_problem(hyp)) == hyp


def test_roundtrip_through_real_file_registry(tmp_path):
    hyp = sample(status="testing")
    dest = tmp_path / "problems.json"
    save_registry([hypothesis_to_problem(hyp)], dest)
    (loaded,) = load_registry(dest)
    assert problem_to_hypothesis(loaded) == hyp


# --- inverse on foreign records (documented lossy behaviour) -------------------


def foreign_record(**overrides):
    fields = dict(
        id="circpack-mini", title="Pack 4 circles", domain="geometry-optimization",
        task_dir="examples/circpack-mini", metric="packing_score",
        direction="maximize", status="solved", source="local", reward=None,
        evidence_ref="conformance baseline 0.7854", signature=None, scheme=None,
    )
    fields.update(overrides)
    return ProblemRecord(**fields)


def test_inverse_foreign_record_best_effort():
    hyp = problem_to_hypothesis(foreign_record())
    assert hyp.id == "circpack-mini"  # no hyp- prefix: kept verbatim
    assert hyp.text == "Pack 4 circles"
    assert hyp.source_run_id == "examples/circpack-mini"  # whole task_dir
    assert hyp.novelty_score == 0.0  # reward None: documented default
    assert hyp.support_refs == ["conformance baseline 0.7854"]  # single ref wraps
    assert hyp.status == "confirmed"  # problem "solved"


def test_inverse_foreign_reward_text_dropped_but_carrier_parsed():
    assert problem_to_hypothesis(foreign_record(reward="a microgrant")).novelty_score == 0.0
    assert problem_to_hypothesis(
        foreign_record(reward="novelty_score=0.25")).novelty_score == 0.25


def test_inverse_malformed_novelty_carrier_fails_closed():
    with pytest.raises(BridgeError):
        problem_to_hypothesis(foreign_record(reward="novelty_score=abc"))


def test_inverse_unknown_problem_status_fails_closed():
    with pytest.raises(BridgeError):
        problem_to_hypothesis(foreign_record().to_dict() | {"status": "pending"})


def test_inverse_rejects_bad_types():
    with pytest.raises(BridgeError):
        problem_to_hypothesis("circpack-mini")  # type: ignore[arg-type]


# --- bulk conversion + registration dedupe -------------------------------------


def queue_of(*hyps):
    return HypothesisQueue(hypotheses=list(hyps))


def test_hypotheses_to_problems_dedupes_by_id_first_wins():
    a = Hypothesis(id="dup", text="first text", source_run_id="r1")
    b = Hypothesis(id="dup", text="second text", source_run_id="r2")
    records = hypotheses_to_problems([a, b])
    assert [r.id for r in records] == ["hyp-dup"]
    assert records[0].title == "first text"


def test_register_list_adapter_dedupes_against_existing_and_batch():
    existing = hypothesis_to_problem(sample())  # hyp-h1
    registry = [existing]
    dup_batch = Hypothesis(id="h1", text="same id again", source_run_id="run-2")
    new = Hypothesis(id="h2", text="brand new claim", source_run_id="run-1")
    result = register_hypotheses([sample(), dup_batch, new], registry)
    assert [r.id for r in result["added"]] == ["hyp-h2"]
    assert result["skipped_ids"] == ["hyp-h1", "hyp-h1"]  # pre-existing + batch dup
    assert [r.id for r in registry] == ["hyp-h1", "hyp-h2"]
    assert registry[0] is existing  # untouched


def test_register_callable_adapter_and_false_means_skip():
    calls = []

    def add_fn(record):
        calls.append(record.id)
        return record.id != "hyp-h2"  # pretend h2 already registered downstream

    # Plain iterable: HypothesisQueue itself would reject the duplicate id.
    result = register_hypotheses([sample(),
                                  Hypothesis(id="h2", text="t2", source_run_id="r"),
                                  sample()], add_fn)
    assert [r.id for r in result["added"]] == ["hyp-h1"]
    assert result["skipped_ids"] == ["hyp-h2", "hyp-h1"]
    assert calls == ["hyp-h1", "hyp-h2"]  # batch dup never reaches the callable


def test_register_callable_existing_ids_attribute_seeds_dedupe():
    def add_fn(record):
        raise AssertionError("must not be called for seeded ids")

    add_fn.existing_ids = {"hyp-h1"}  # type: ignore[attr-defined]
    result = register_hypotheses([sample()], add_fn)
    assert result == {"added": [], "skipped_ids": ["hyp-h1"]}


def test_register_existing_ids_kwarg_seeds_dedupe():
    added = []
    result = register_hypotheses([sample()], added.append,
                                  existing_ids={"hyp-h1"})
    # list.append returns None (not False): counts as added when called.
    assert result["skipped_ids"] == ["hyp-h1"]
    assert added == []


def test_register_file_adapter_dedupes_on_second_run(tmp_path):
    dest = tmp_path / "problems.json"
    q = queue_of(sample(), Hypothesis(id="h2", text="second claim",
                                      source_run_id="run-1"))
    first = register_hypotheses_to_file(q, dest)
    assert [r.id for r in first["added"]] == ["hyp-h1", "hyp-h2"]
    assert [r.id for r in load_registry(dest)] == ["hyp-h1", "hyp-h2"]

    second = register_hypotheses_to_file(q, dest)
    assert second["added"] == []
    assert second["skipped_ids"] == ["hyp-h1", "hyp-h2"]
    assert [r.id for r in load_registry(dest)] == ["hyp-h1", "hyp-h2"]


def test_register_accepts_queue_single_and_dicts():
    registry: list = []
    by_single = register_hypotheses(sample(), registry)
    assert [r.id for r in by_single["added"]] == ["hyp-h1"]
    by_dict = register_hypotheses(
        [Hypothesis(id="h2", text="t", source_run_id="r").to_dict()], registry)
    assert [r.id for r in by_dict["added"]] == ["hyp-h2"]
    assert len(registry) == 2


def test_register_is_atomic_on_conversion_failure():
    registry: list = []
    with pytest.raises(ValueError):
        register_hypotheses([sample(), {"bogus": 1}], registry)
    assert registry == []  # nothing registered before the failure


def test_register_requires_exactly_one_adapter(tmp_path):
    with pytest.raises(BridgeError):
        register_hypotheses([sample()])  # neither list/callable nor path
    with pytest.raises(BridgeError):
        register_hypotheses([sample()], [], path=tmp_path / "p.json")
    with pytest.raises(BridgeError):
        register_hypotheses([sample()], "not-a-list-or-callable")  # type: ignore[arg-type]


def test_register_empty_queue_is_noop():
    registry: list = []
    assert register_hypotheses([], registry) == {"added": [], "skipped_ids": []}
    assert registry == []


def test_register_counts_add_up_to_input_size():
    hyps = [sample(), sample(),
            Hypothesis(id="h9", text="t9", source_run_id="r")]
    result = register_hypotheses(hyps, [])
    assert len(result["added"]) + len(result["skipped_ids"]) == len(hyps)
